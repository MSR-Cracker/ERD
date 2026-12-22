import { applySchemaPatch } from '../src/model/patch';
import type { SchemaModel, SchemaPatch } from '../src/model/types';
import type { AIProgress } from '../src/ai/types';
import { MAX_MODEL_CONTEXT_CHARS } from './prompt';
import { GEMINI_PATCH_RESPONSE_SCHEMA, parseGeminiJsonText, repairAndNormalizePatch } from './responseSchema';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const PRIMARY_TIMEOUT_MS = 20_000;
const FALLBACK_TIMEOUT_MS = 15_000;
const FAST_FALLBACK_MODEL = 'gemini-3.5-flash';
const MAX_PROVIDER_ERROR_CHARS = 2_000;
// Dec 2026: gemini-2.5-flash/pro are deprecated and silently rerouted to
// 3.x models that reject/ignore legacy parameters; gemini-2.0-flash and
// gemini-1.5-flash are shut down. Pin current models explicitly.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';


// Configured/stored legacy names are migrated instead of being sent upstream,
// where they would 404 (new keys) or reroute to a model with different rules.
const LEGACY_MODEL_MIGRATIONS: Record<string, string> = {
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
  'gemini-2.5-pro': 'gemini-3.5-flash-lite',
  'gemini-2.0-flash': 'gemini-3.5-flash-lite',
  'gemini-1.5-flash': 'gemini-3.5-flash-lite',
  'gemini-1.5-pro': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-3.8-flash': 'gemini-3.5-flash-lite',
};

export function normalizeGeminiModel(model: string): string {
  return LEGACY_MODEL_MIGRATIONS[model.trim().toLowerCase()] ?? model.trim();
}

/** 3.x models use thinkingLevel and ignore/reject legacy sampling knobs. */
function generationConfigFor(model: string, extra: Record<string, unknown>, maxOutputTokens = 4096): Record<string, unknown> {
  const is3x = /^gemini-3\./.test(model);
  // Structured JSON stages do not need deep reasoning: 'medium' (the 3.8
  // default) was the main latency driver in live tests (25s timeouts x3).
  // 3.8-flash rejects 'minimal', so it gets 'low'; flash-lite supports
  // 'minimal' (near-off thinking) and is the fast fallback.
  const thinkingLevel = model.includes('flash-lite') ? 'minimal' : 'low';
  return {
    maxOutputTokens,
    ...(is3x ? { thinkingConfig: { thinkingLevel } } : { temperature: 0.1 }),
    ...extra,
  };
}

/** One primary attempt + one fast fallback attempt. No full retry loops:
 *  three 25s attempts made users wait ~76s before an AI_TIMEOUT. */
function attemptPlan(model: string): Array<{ model: string; timeoutMs: number; isFallback: boolean }> {
  const plan = [{ model, timeoutMs: PRIMARY_TIMEOUT_MS, isFallback: false }];
  if (model !== FAST_FALLBACK_MODEL) plan.push({ model: FAST_FALLBACK_MODEL, timeoutMs: FALLBACK_TIMEOUT_MS, isFallback: true });
  return plan;
}

function logProviderFailure(model: string, status: number, payload: unknown): void {
  // Safe diagnostics: status + provider message only, never keys or prompts.
  const detail = errorText(payload).replace(/AIza[\w-]{10,}/g, '[redacted]').slice(0, 500);
  console.error(JSON.stringify({ event: 'gemini_provider_error', model, status, detail }));
}

export type { AIProgress };

export interface GeminiEnvironment {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
}

export class AIServiceError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AIServiceError';
  }
}

export function validateGeminiConfiguration(env: GeminiEnvironment): { apiKey: string; model: string } {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new AIServiceError('AI_NOT_CONFIGURED', 503, 'AI is not configured. Set GEMINI_API_KEY as a Cloudflare Secret.');
  if (apiKey.length < 20) throw new AIServiceError('AI_KEY_INVALID', 401, 'The AI key is invalid or still a placeholder. Update GEMINI_API_KEY in Cloudflare.');

  const model = normalizeGeminiModel(env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(model)) throw new AIServiceError('AI_MODEL_INVALID', 503, 'The configured Gemini model name is invalid. Update GEMINI_MODEL in Wrangler.');
  return { apiKey, model };
}

function retryDelay(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay)) return Math.max(0, Math.min(2_000, delay));
  }
  return Math.min(1_500, 250 * 2 ** attempt);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const record = value as { error?: { message?: unknown; status?: unknown; code?: unknown } };
  const raw = record.error?.message;
  return typeof raw === 'string' ? raw.slice(0, MAX_PROVIDER_ERROR_CHARS) : '';
}

function providerError(status: number, payload: unknown): AIServiceError {
  const detail = errorText(payload);
  if (status === 401 || status === 403 || /api key (?:is )?not valid|invalid api key|api_key_invalid/i.test(detail)) {
    return new AIServiceError('AI_KEY_INVALID', 401, 'The AI key is invalid or still a placeholder. Update GEMINI_API_KEY in Cloudflare.');
  }
  if (status === 429) {
    return new AIServiceError('AI_QUOTA', 429, 'Gemini free-tier quota or rate limit reached. Check the live Google AI Studio limits and try again.');
  }
  if (status >= 500) return new AIServiceError('AI_PROVIDER_UNAVAILABLE', 503, 'Gemini is temporarily unavailable. Try again shortly.');
  if (status === 400 && /api key|credential/i.test(detail)) {
    return new AIServiceError('AI_KEY_INVALID', 401, 'The AI key is invalid or still a placeholder. Update GEMINI_API_KEY in Cloudflare.');
  }
  if (status === 404 || /no longer available|not found|not supported/i.test(detail)) {
    return new AIServiceError('AI_MODEL_UNAVAILABLE', 502, 'The configured Gemini model is unavailable or retired. Update GEMINI_MODEL to a current model (for example gemini-3.8-flash). / نموذج Gemini المضبوط غير متاح أو تم إيقافه، حدّث GEMINI_MODEL لنموذج حالي.');
  }
  return new AIServiceError('AI_PROVIDER_REJECTED', 502, 'Gemini rejected the request. Try again, or continue with the local pipeline. / رفض Gemini الطلب، حاول مرة أخرى أو أكمل بالوضع المحلي.');
}

function streamProviderError(error: { message?: string; status?: number; code?: string } | undefined): AIServiceError {
  const status = error?.status ?? 0;
  const detail = `${error?.code ?? ''} ${error?.message ?? ''}`;
  if (status === 401 || status === 403 || /api key (?:is )?not valid|invalid api key|api_key_invalid/i.test(detail)) {
    return new AIServiceError('AI_KEY_INVALID', 401, 'The AI key is invalid or still a placeholder. Update GEMINI_API_KEY in Cloudflare.');
  }
  if (status === 429 || /quota|resource_exhausted|daily quota|rate limit/i.test(detail)) {
    return new AIServiceError('AI_QUOTA', 429, 'Gemini free-tier quota or rate limit reached. Check the live Google AI Studio limits and try again.');
  }
  if (status >= 500) return new AIServiceError('AI_PROVIDER_UNAVAILABLE', 503, 'Gemini is temporarily unavailable. Try again shortly.');
  return new AIServiceError('AI_PROVIDER_STREAM_ERROR', 502, 'Gemini ended the response with an error. No changes were applied.');
}

function makeProviderController(parentSignal: AbortSignal, timeoutMs: number = PRIMARY_TIMEOUT_MS): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', abortFromParent, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Gemini request timed out.', 'TimeoutError')), timeoutMs);
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', abortFromParent);
    },
  };
}

async function readGeminiEventStream(response: Response, signal: AbortSignal, onProgress: (progress: AIProgress) => void | Promise<void>): Promise<string> {
  if (!response.body) throw new AIServiceError('AI_EMPTY_STREAM', 502, 'Gemini returned an empty response stream. No changes were applied.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let generated = '';
  let chunksReceived = 0;
  let sawCompletion = false;

  const processFrame = async (frame: string): Promise<void> => {
    const trimmedFrame = frame.trim();
    if (!trimmedFrame) return;
    const dataLines = trimmedFrame.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    const data = dataLines.length > 0
      ? dataLines.map((line) => line.slice(5).trimStart()).join('\n')
      : trimmedFrame;
    if (!data || data === '[DONE]') return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      throw new AIServiceError('AI_STREAM_INVALID', 502, 'Gemini returned an unreadable streaming event. No changes were applied.');
    }
    if (!event || typeof event !== 'object') return;
    const item = event as {
      event_type?: string;
      error?: { message?: string; status?: number; code?: string };
      delta?: { type?: string; text?: string };
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
    };
    if (item.event_type === 'error' || (item.error && !item.candidates && !item.delta)) throw streamProviderError(item.error);
    if (item.event_type === 'step.delta' && item.delta?.type === 'text' && typeof item.delta.text === 'string') {
      generated += item.delta.text;
      chunksReceived += 1;
      await onProgress({ phase: 'generating', message: 'Gemini is preparing a structured proposal…', chunksReceived });
    }
    if (Array.isArray(item.candidates)) {
      for (const candidate of item.candidates) {
        const partText = candidate.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
        if (partText) {
          generated += partText;
          chunksReceived += 1;
          await onProgress({ phase: 'generating', message: 'Gemini is preparing a structured proposal…', chunksReceived });
        }
        if (candidate.finishReason) sawCompletion = true;
      }
    }
    if (item.event_type === 'interaction.completed') sawCompletion = true;
  };

  try {
    while (true) {
      if (signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator = buffer.search(/\r?\n\r?\n/);
      while (separator >= 0) {
        const frame = buffer.slice(0, separator);
        const separatorLength = buffer.slice(separator).startsWith('\r\n\r\n') ? 4 : 2;
        buffer = buffer.slice(separator + separatorLength);
        await processFrame(frame);
        separator = buffer.search(/\r?\n\r?\n/);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) await processFrame(buffer);
  } catch (error) {
    try { await reader.cancel(); } catch { /* Reader may already be closed. */ }
    if (signal.aborted) throw new AIServiceError('AI_TIMEOUT', 504, 'The Gemini request timed out or was cancelled. Try again.');
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!generated.trim()) throw new AIServiceError('AI_EMPTY_OUTPUT', 502, 'Gemini returned no proposal. No changes were applied.');
  if (!sawCompletion) await onProgress({ phase: 'validating', message: 'Validating the complete response…', chunksReceived });
  return generated;
}

export async function generateValidatedPatch(input: {
  env: GeminiEnvironment;
  currentSchema: SchemaModel;
  systemInstruction: string;
  prompt: string;
  signal: AbortSignal;
  onProgress: (progress: AIProgress) => void | Promise<void>;
}): Promise<SchemaPatch> {
  const { apiKey, model } = validateGeminiConfiguration(input.env);
  const contextLength = JSON.stringify(input.currentSchema).length + input.prompt.length;
  if (contextLength > MAX_MODEL_CONTEXT_CHARS) throw new AIServiceError('AI_CONTEXT_TOO_LARGE', 413, 'The current schema is too large for an AI proposal. Continue with local parsing or reduce the schema context.');

  const plan = attemptPlan(model);
  const MAX_ATTEMPTS = plan.length;
  let lastTransient: AIServiceError | undefined;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
    const { controller, cleanup } = makeProviderController(input.signal, plan[attempt]!.timeoutMs);
    try {
      await input.onProgress({ phase: attempt ? 'retrying' : 'connecting', message: attempt ? 'Trying a faster Gemini model…' : 'Connecting securely to Gemini…' });
      const attemptModel = plan[attempt]!.model;
      const url = `${GEMINI_API_BASE}/${encodeURIComponent(attemptModel)}:streamGenerateContent?alt=sse`;
      const requestBody = JSON.stringify({
        systemInstruction: { parts: [{ text: input.systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
        generationConfig: generationConfigFor(attemptModel, {
          responseMimeType: 'application/json',
          ...(plan[attempt]!.isFallback ? {} : { responseJsonSchema: GEMINI_PATCH_RESPONSE_SCHEMA }),
        }),
      });
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, Accept: 'text/event-stream' },
        body: requestBody,
        signal: controller.signal,
      });

      if (!response.ok) {
        let providerPayload: unknown = null;
        let providerBody = '';
        try {
          providerBody = (await response.text()).slice(0, MAX_PROVIDER_ERROR_CHARS);
          providerPayload = JSON.parse(providerBody);
        } catch {
          providerPayload = null;
        }
        logProviderFailure(model, response.status, providerPayload);
        const failure = providerError(response.status, providerPayload);
        if ((response.status === 400 || response.status === 404 || response.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = failure;
          await sleep(retryDelay(response.headers.get('Retry-After'), attempt), input.signal);
          continue;
        }
        if (response.status === 429) {
          const detail = errorText(providerPayload).toLowerCase();
          const isQuota = /quota|resource_exhausted|daily/.test(detail);
          const retryAfter = response.headers.get('Retry-After');
          if (!isQuota && retryAfter && attempt < MAX_ATTEMPTS - 1) {
            lastTransient = failure;
            await sleep(retryDelay(retryAfter, attempt), input.signal);
            continue;
          }
        }
        throw failure;
      }

      const generatedText = await readGeminiEventStream(response, controller.signal, input.onProgress);
      await input.onProgress({ phase: 'validating', message: 'Checking the proposal against the current schema…' });
      let patch: SchemaPatch;
      try {
        const rawPatch = parseGeminiJsonText(generatedText);
        patch = repairAndNormalizePatch(input.currentSchema, rawPatch);
        applySchemaPatch(input.currentSchema, patch);
      } catch {
        throw new AIServiceError('AI_PATCH_INVALID', 502, 'Gemini returned a proposal that did not pass strict schema validation. No changes were applied. Retry or clarify the request.');
      }
      return patch;
    } catch (error) {
      if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      if (controller.signal.aborted) {
        const timeout = new AIServiceError('AI_TIMEOUT', 504, 'Gemini took too long to respond, even on the faster fallback model. Try again, or continue with the local pipeline. / استغرق Gemini وقتًا طويلًا حتى مع النموذج الأسرع، حاول مرة أخرى أو أكمل بالوضع المحلي.');
        if (attempt < MAX_ATTEMPTS - 1) {
          lastTransient = timeout;
          await sleep(retryDelay(null, attempt), input.signal);
          continue;
        }
        throw timeout;
      }
      if (error instanceof AIServiceError) {
        if (input.signal.aborted || error.code === 'AI_KEY_INVALID' || error.code === 'AI_QUOTA' || error.code === 'AI_EMPTY_OUTPUT' || error.code === 'AI_EMPTY_STREAM' || error.code === 'AI_STREAM_INVALID' || error.code === 'AI_PROVIDER_STREAM_ERROR') throw error;
        if (error.code === 'AI_CANCELLED') throw error;
        if (error.code === 'AI_TIMEOUT' && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = error;
          await sleep(retryDelay(null, attempt), input.signal);
          continue;
        }
        if (error.code === 'AI_PROVIDER_UNAVAILABLE' && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = error;
          await sleep(retryDelay(null, attempt), input.signal);
          continue;
        }
        throw error;
      }
      if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      if (attempt < MAX_ATTEMPTS - 1) {
        lastTransient = new AIServiceError('AI_NETWORK', 503, 'The Gemini network request failed temporarily.');
        await sleep(retryDelay(null, attempt), input.signal);
        continue;
      }
      throw new AIServiceError('AI_NETWORK', 503, 'Gemini could not be reached after bounded retries. Try again shortly.');
    } finally {
      cleanup();
    }
  }
  throw lastTransient ?? new AIServiceError('AI_PROVIDER_UNAVAILABLE', 503, 'Gemini is temporarily unavailable. Try again shortly.');
}

export async function generateReviewExplanation(input: {
  env: GeminiEnvironment;
  prompt: string;
  signal: AbortSignal;
}): Promise<string> {
  const { apiKey, model } = validateGeminiConfiguration(input.env);
  if (input.prompt.length > 4_000) throw new AIServiceError('AI_CONTEXT_TOO_LARGE', 413, 'The review explanation context exceeds 4,000 characters.');
  const systemInstruction = 'Explain one database-design review finding in plain language. Preserve uncertainty, never claim a functional dependency that is not supplied, do not edit or invent schema, and keep the response under 120 words.';
  const plan = attemptPlan(model);
  const MAX_ATTEMPTS = plan.length;
  let lastTransient: AIServiceError | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
    const { controller, cleanup } = makeProviderController(input.signal, plan[attempt]!.timeoutMs);
    try {
      const attemptModel = plan[attempt]!.model;
      const url = `${GEMINI_API_BASE}/${encodeURIComponent(attemptModel)}:streamGenerateContent?alt=sse`;
      const requestBody = JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
        generationConfig: generationConfigFor(attemptModel, {}, 220),
      });
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, Accept: 'text/event-stream' },
        body: requestBody,
        signal: controller.signal,
      });
      if (!response.ok) {
        let payload: unknown = null;
        try { payload = JSON.parse((await response.text()).slice(0, MAX_PROVIDER_ERROR_CHARS)) as unknown; } catch { payload = null; }
        logProviderFailure(model, response.status, payload);
        const failure = providerError(response.status, payload);
        if ((response.status === 400 || response.status === 404 || response.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = failure;
          await sleep(retryDelay(response.headers.get('Retry-After'), attempt), input.signal);
          continue;
        }
        if (response.status === 429 && response.headers.has('Retry-After') && !/quota|resource_exhausted|daily/i.test(errorText(payload)) && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = failure;
          await sleep(retryDelay(response.headers.get('Retry-After'), attempt), input.signal);
          continue;
        }
        throw failure;
      }
      const text = await readGeminiEventStream(response, controller.signal, () => undefined);
      const bounded = text.trim().slice(0, 2_000);
      if (!bounded) throw new AIServiceError('AI_EMPTY_OUTPUT', 502, 'Gemini returned no review explanation.');
      return bounded;
    } catch (error) {
      if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      if (controller.signal.aborted) {
        const timeout = new AIServiceError('AI_TIMEOUT', 504, 'The Gemini review explanation timed out. Try again.');
        if (attempt < MAX_ATTEMPTS - 1) { lastTransient = timeout; await sleep(retryDelay(null, attempt), input.signal); continue; }
        throw timeout;
      }
      if (error instanceof AIServiceError && ['AI_KEY_INVALID', 'AI_QUOTA', 'AI_PROVIDER_REJECTED', 'AI_MODEL_UNAVAILABLE', 'AI_PROVIDER_STREAM_ERROR', 'AI_EMPTY_OUTPUT', 'AI_STREAM_INVALID'].includes(error.code)) throw error;
      if (attempt < MAX_ATTEMPTS - 1) {
        lastTransient = error instanceof AIServiceError ? error : new AIServiceError('AI_NETWORK', 503, 'The Gemini network request failed temporarily.');
        await sleep(retryDelay(null, attempt), input.signal);
        continue;
      }
      throw error instanceof AIServiceError ? error : new AIServiceError('AI_NETWORK', 503, 'Gemini could not be reached after bounded retries. Try again shortly.');
    } finally {
      cleanup();
    }
  }
  throw lastTransient ?? new AIServiceError('AI_PROVIDER_UNAVAILABLE', 503, 'Gemini is temporarily unavailable. Try again shortly.');
}

/**
 * Generic staged-pipeline call (POST /api/ai/stage): prompt in, JSON out.
 * Uses non-streaming generateContent with responseMimeType application/json
 * and, when the caller supplies a JSON schema, responseJsonSchema. If Gemini
 * rejects the schema (400) or the model alias (404), retries once without the
 * schema (JSON mime only) and then across the known fallback models — the
 * same degradation strategy as generateValidatedPatch. The raw model text is
 * returned unparsed; the caller decides how to surface it, and the client
 * Zod-validates it with one correction retry.
 */
export async function generateStageJson(input: {
  env: GeminiEnvironment;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema?: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<string> {
  const { apiKey, model } = validateGeminiConfiguration(input.env);
  if (input.systemPrompt.length + input.userPrompt.length > MAX_MODEL_CONTEXT_CHARS) {
    throw new AIServiceError('AI_CONTEXT_TOO_LARGE', 413, 'The staged AI prompt exceeds the configured context limit. Shorten the description or use the local pipeline.');
  }

  const promptChars = input.systemPrompt.length + input.userPrompt.length;
  const maxOutputTokens = promptChars < 2_500 ? 2_048 : 4_096;
  const buildBody = (candidateModel: string, withSchema: boolean): string => JSON.stringify({
    systemInstruction: { parts: [{ text: input.systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: input.userPrompt }] }],
    generationConfig: generationConfigFor(candidateModel, {
      responseMimeType: 'application/json',
      ...(withSchema && input.jsonSchema ? { responseJsonSchema: input.jsonSchema } : {}),
    }, maxOutputTokens),
  });

  const callModel = async (candidateModel: string, withSchema: boolean, signal: AbortSignal): Promise<Response> => fetch(
    `${GEMINI_API_BASE}/${encodeURIComponent(candidateModel)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, Accept: 'application/json' },
      body: buildBody(candidateModel, withSchema),
      signal,
    },
  );

  const plan = attemptPlan(model);
  const MAX_ATTEMPTS = plan.length;
  let lastTransient: AIServiceError | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
    const { controller, cleanup } = makeProviderController(input.signal, plan[attempt]!.timeoutMs);
    try {
      // Primary carries the JSON schema; the fast fallback drops it
      // (JSON mime only) so a schema rejection also degrades gracefully.
      const response = await callModel(plan[attempt]!.model, !plan[attempt]!.isFallback, controller.signal);
      if (!response.ok) {
        let providerPayload: unknown = null;
        try {
          providerPayload = JSON.parse((await response.text()).slice(0, MAX_PROVIDER_ERROR_CHARS)) as unknown;
        } catch {
          providerPayload = null;
        }
        logProviderFailure(model, response.status, providerPayload);
        const failure = providerError(response.status, providerPayload);
        if ((response.status === 400 || response.status === 404 || response.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = failure;
          await sleep(retryDelay(response.headers.get('Retry-After'), attempt), input.signal);
          continue;
        }
        if (response.status === 429 && response.headers.has('Retry-After') && !/quota|resource_exhausted|daily/i.test(errorText(providerPayload)) && attempt < MAX_ATTEMPTS - 1) {
          lastTransient = failure;
          await sleep(retryDelay(response.headers.get('Retry-After'), attempt), input.signal);
          continue;
        }
        throw failure;
      }
      const payload = await response.json().catch(() => null) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        error?: { message?: string; status?: number; code?: string };
      } | null;
      if (payload?.error) throw streamProviderError(payload.error);
      const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
      if (!text.trim()) throw new AIServiceError('AI_EMPTY_OUTPUT', 502, 'Gemini returned no staged result. No changes were applied.');
      return text;
    } catch (error) {
      if (input.signal.aborted) throw new AIServiceError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      if (controller.signal.aborted) {
        const timeout = new AIServiceError('AI_TIMEOUT', 504, 'Gemini took too long to respond, even on the faster fallback model. Try again, or continue with the local pipeline. / استغرق Gemini وقتًا طويلًا حتى مع النموذج الأسرع، حاول مرة أخرى أو أكمل بالوضع المحلي.');
        if (attempt < MAX_ATTEMPTS - 1) {
          lastTransient = timeout;
          await sleep(retryDelay(null, attempt), input.signal);
          continue;
        }
        throw timeout;
      }
      if (error instanceof AIServiceError) {
        if (['AI_KEY_INVALID', 'AI_QUOTA', 'AI_PROVIDER_REJECTED', 'AI_MODEL_UNAVAILABLE', 'AI_EMPTY_OUTPUT', 'AI_PROVIDER_STREAM_ERROR', 'AI_CANCELLED'].includes(error.code)) throw error;
        if (attempt < MAX_ATTEMPTS - 1) {
          lastTransient = error;
          await sleep(retryDelay(null, attempt), input.signal);
          continue;
        }
        throw error;
      }
      if (attempt < MAX_ATTEMPTS - 1) {
        lastTransient = new AIServiceError('AI_NETWORK', 503, 'The Gemini network request failed temporarily.');
        await sleep(retryDelay(null, attempt), input.signal);
        continue;
      }
      throw new AIServiceError('AI_NETWORK', 503, 'Gemini could not be reached after bounded retries. Try again shortly.');
    } finally {
      cleanup();
    }
  }
  throw lastTransient ?? new AIServiceError('AI_PROVIDER_UNAVAILABLE', 503, 'Gemini is temporarily unavailable. Try again shortly.');
}

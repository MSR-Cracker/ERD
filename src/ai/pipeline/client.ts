import type { z } from 'zod';
import { AIRequestError, getStoredAIConfig, requestEditProposal, type AIClientOptions } from '../client';
import { applySchemaPatch, schemaPatchSchema } from '../../model/patch';
import type { SchemaModel, SchemaPatch } from '../../model/types';
import { eerDesignToSchemaModel, relationalDesignToSchemaModel, schemaModelToEerDesign } from './convert';
import { localChatEdit, runLocalPipeline } from './local';
import {
  buildCorrectionPrompt,
  buildEerPrompt,
  buildRelationalPrompt,
  buildRequirementsPrompt,
  buildReviewCommentaryPrompt,
  type StagePrompt,
} from './prompts';
import { selfReviewSchema, type SelfReviewResult } from './review';
import {
  detectStageLanguage,
  eerDesignSchema,
  relationalDesignSchema,
  reviewCommentarySchema,
  userRequirementsSchema,
  type EerDesign,
  type PipelineRunResult,
  type PipelineStage,
  type RelationalDesign,
  type ReviewCommentary,
  type StageLanguage,
  type UserRequirements,
} from './types';

/**
 * Staged AI client.
 *
 * How it talks to the existing AI Worker (src/ai/client.ts is NOT modified;
 * another change is moving its key storage to sessionStorage):
 *  - Chat edit (stage E) reuses the existing `requestEditProposal`
 *    (POST /api/ai/patch) exactly as the UI does today.
 *  - Stages A–D need generic "prompt in, JSON out", which the Worker does
 *    not expose yet (only /api/parse, /api/ai/patch, /api/ai/explain exist,
 *    all returning SchemaPatch/explanation shapes). They therefore go
 *    through an injectable {@link StageTransport}. The default transport
 *    POSTs to `/api/ai/stage` using the same headers as client.ts
 *    (X-Gemini-Api-Key / X-Gemini-Model from getStoredAIConfig()).
 *
 * ASSUMPTION / TODO for whoever extends the Worker: implement
 *   POST /api/ai/stage
 *   body:    { stage, language, systemPrompt, userPrompt, jsonSchema,
 *              privacyAcknowledged: true }
 *   200:     { result: <parsed JSON object> }  OR  { text: "<JSON string>" }
 *   errors:  { error: "<code>", message: "<text>" } like the other routes,
 *            with the same rate limiting and key handling.
 * Until that route exists, inject a transport (tests do) or use the local
 * pipeline (local.ts), which needs no network at all.
 */

export interface StageTransportRequest {
  stage: PipelineStage;
  language: StageLanguage;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  privacyAcknowledged: true;
  signal?: AbortSignal;
}

/** Returns the model's answer as raw text or an already-parsed object. */
export type StageTransport = (request: StageTransportRequest) => Promise<unknown>;

export class StageValidationError extends Error {
  constructor(
    public readonly stage: PipelineStage,
    public readonly issues: string[],
    message?: string,
  ) {
    super(message ?? `AI answer for stage "${stage}" failed validation after one correction retry: ${issues.join('; ')}`);
    this.name = 'StageValidationError';
  }
}

export interface StageCallOptions {
  privacyAcknowledged: true;
  language?: StageLanguage;
  signal?: AbortSignal;
  onProgress?: (stage: PipelineStage, status: 'started' | 'retrying' | 'done') => void;
}

export interface PipelineClientOptions {
  /** Transport for stages A–D. Defaults to the /api/ai/stage HTTP transport. */
  transport?: StageTransport;
  /** Stage E implementation. Defaults to requestEditProposal from client.ts. */
  editProposal?: (input: { instruction: string; schema: SchemaModel; privacyAcknowledged: true }, options?: AIClientOptions) => Promise<SchemaPatch>;
  /** Passed through to the default transport / edit proposal. When omitted,
   *  the stored config from client.ts (getStoredAIConfig) is used. */
  apiKey?: string;
  model?: string;
  /** Endpoint for the default transport. Defaults to /api/ai/stage. */
  endpoint?: string;
  fetchFn?: typeof fetch;
}

export function createHttpStageTransport(options: PipelineClientOptions = {}): StageTransport {
  const endpoint = options.endpoint ?? '/api/ai/stage';
  const fetchFn = options.fetchFn ?? fetch;
  return async (request) => {
    const stored = getStoredAIConfig();
    const apiKey = options.apiKey ?? stored.apiKey;
    const model = options.model ?? stored.model;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) headers['X-Gemini-Api-Key'] = apiKey;
    if (model) headers['X-Gemini-Model'] = model;

    let response: Response;
    try {
      response = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          stage: request.stage,
          language: request.language,
          systemPrompt: request.systemPrompt,
          userPrompt: request.userPrompt,
          jsonSchema: request.jsonSchema,
          privacyAcknowledged: true,
        }),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch {
      if (request.signal?.aborted) throw new AIRequestError('AI_CANCELLED', 499, 'The AI request was cancelled.');
      throw new AIRequestError('AI_NETWORK', 503, 'ERDForge could not reach its AI Worker. Try again, or use the local pipeline.');
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const record = body && typeof body === 'object' ? body as { error?: unknown; message?: unknown } : {};
      throw new AIRequestError(
        typeof record.error === 'string' ? record.error : 'AI_REQUEST_FAILED',
        response.status,
        typeof record.message === 'string' ? record.message : `AI request failed with status ${response.status}.`,
      );
    }
    if (body && typeof body === 'object') {
      const record = body as { result?: unknown; text?: unknown };
      if ('result' in record) return record.result;
      if (typeof record.text === 'string') return record.text;
    }
    return body;
  };
}

function extractJson(raw: unknown): { value: unknown } | { error: string } {
  if (typeof raw !== 'string') return { value: raw };
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return { value: JSON.parse(stripped) as unknown };
  } catch {
    // Last resort: the outermost {...} span, in case prose slipped through.
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return { value: JSON.parse(stripped.slice(start, end + 1)) as unknown };
      } catch {
        // fall through to the error below
      }
    }
    return { error: 'Answer was not valid JSON.' };
  }
}

export interface PipelineClient {
  analyzeRequirements(description: string, options: StageCallOptions): Promise<UserRequirements>;
  designEer(input: { description?: string; requirements?: UserRequirements }, options: StageCallOptions): Promise<EerDesign>;
  convertToRelational(design: EerDesign, options: StageCallOptions): Promise<RelationalDesign>;
  /** Deterministic self-review; AI commentary only when requested. */
  review(model: SchemaModel, options?: { language?: StageLanguage }): SelfReviewResult;
  reviewCommentary(model: SchemaModel, review: SelfReviewResult, options: StageCallOptions): Promise<ReviewCommentary>;
  /** Stage E. Returns the patch plus the preview model after applying it. */
  chatEdit(instruction: string, schema: SchemaModel, options: StageCallOptions & { tryLocalFirst?: boolean }): Promise<{ patch: SchemaPatch; model: SchemaModel; source: 'ai' | 'local' }>;
  runPipeline(description: string, options: StageCallOptions & { withCommentary?: boolean; fallbackToLocal?: boolean }): Promise<PipelineRunResult>;
}

export function createPipelineClient(options: PipelineClientOptions = {}): PipelineClient {
  const transport = options.transport ?? createHttpStageTransport(options);
  const editProposal = options.editProposal ?? requestEditProposal;

  async function requestStage<T>(prompt: StagePrompt, schema: z.ZodType<T, z.ZodTypeDef, unknown>, callOptions: StageCallOptions): Promise<T> {
    let currentPrompt = prompt;
    let lastIssues: string[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      callOptions.onProgress?.(prompt.stage, attempt === 0 ? 'started' : 'retrying');
      const raw = await transport({
        stage: prompt.stage,
        language: prompt.language,
        systemPrompt: currentPrompt.system,
        userPrompt: currentPrompt.user,
        jsonSchema: prompt.jsonSchema,
        privacyAcknowledged: true,
        ...(callOptions.signal ? { signal: callOptions.signal } : {}),
      });
      const extracted = extractJson(raw);
      if ('error' in extracted) {
        lastIssues = [extracted.error];
      } else {
        const validated = schema.safeParse(extracted.value);
        if (validated.success) {
          callOptions.onProgress?.(prompt.stage, 'done');
          return validated.data;
        }
        lastIssues = validated.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      }
      if (attempt === 0) {
        currentPrompt = buildCorrectionPrompt(prompt, typeof raw === 'string' ? raw : JSON.stringify(raw), lastIssues);
      }
    }
    throw new StageValidationError(prompt.stage, lastIssues);
  }

  const client: PipelineClient = {
    analyzeRequirements(description, callOptions) {
      const language = callOptions.language ?? detectStageLanguage(description);
      return requestStage(buildRequirementsPrompt(description, language), userRequirementsSchema, callOptions);
    },

    designEer(input, callOptions) {
      const language = callOptions.language ?? input.requirements?.language ?? detectStageLanguage(input.description ?? '');
      return requestStage(buildEerPrompt(input, language), eerDesignSchema, callOptions);
    },

    convertToRelational(design, callOptions) {
      const language = callOptions.language ?? design.language;
      return requestStage(buildRelationalPrompt(design, language), relationalDesignSchema, callOptions);
    },

    review(model) {
      return selfReviewSchema(model);
    },

    reviewCommentary(model, review, callOptions) {
      const language = callOptions.language ?? 'en';
      return requestStage(buildReviewCommentaryPrompt(model, review, language), reviewCommentarySchema, callOptions);
    },

    async chatEdit(instruction, schema, callOptions) {
      if (callOptions.tryLocalFirst) {
        const localPatch = localChatEdit(instruction, schema);
        if (localPatch) {
          return { patch: localPatch, model: applySchemaPatch(schema, localPatch), source: 'local' as const };
        }
      }
      callOptions.onProgress?.('chat-edit', 'started');
      const patch = await editProposal(
        { instruction, schema, privacyAcknowledged: true },
        {
          ...(callOptions.signal ? { signal: callOptions.signal } : {}),
          ...(options.apiKey ? { apiKey: options.apiKey } : {}),
          ...(options.model ? { model: options.model } : {}),
        },
      );
      const validated = schemaPatchSchema.safeParse(patch);
      if (!validated.success) {
        throw new StageValidationError('chat-edit', validated.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
      }
      let model: SchemaModel;
      try {
        model = applySchemaPatch(schema, validated.data);
      } catch (error) {
        throw new StageValidationError('chat-edit', [error instanceof Error ? error.message : String(error)],
          'The AI edit proposal does not apply cleanly to the current schema. No changes were applied.');
      }
      callOptions.onProgress?.('chat-edit', 'done');
      return { patch: validated.data, model, source: 'ai' as const };
    },

    async runPipeline(description, callOptions) {
      const language = callOptions.language ?? detectStageLanguage(description);
      try {
        const requirements = await client.analyzeRequirements(description, { ...callOptions, language });
        const eer = await client.designEer({ requirements }, { ...callOptions, language });
        const eerModel = eerDesignToSchemaModel(eer);
        const relational = await client.convertToRelational(eer, { ...callOptions, language });
        const relationalModel = relationalDesignToSchemaModel(relational);
        const review = selfReviewSchema(relationalModel);
        const commentary = callOptions.withCommentary
          ? await client.reviewCommentary(relationalModel, review, { ...callOptions, language })
          : undefined;
        return {
          source: 'ai',
          language,
          requirements,
          eer,
          eerModel,
          relational,
          relationalModel,
          review,
          ...(commentary ? { commentary } : {}),
          diagnostics: [],
        };
      } catch (error) {
        if (!callOptions.fallbackToLocal) throw error;
        const local = runLocalPipeline(description, language);
        return {
          ...local,
          diagnostics: [
            `AI pipeline unavailable (${error instanceof Error ? error.message : String(error)}); local pipeline used instead.`,
            ...local.diagnostics,
          ],
        };
      }
    },
  };
  return client;
}

/** Convenience: EER design for an existing canvas model (no AI needed). */
export function eerFromModel(model: SchemaModel, language: StageLanguage = 'en'): EerDesign {
  return eerDesignSchema.parse(schemaModelToEerDesign(model, language));
}

export { AIRequestError };

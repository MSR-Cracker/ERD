import { handleAIRequest, MAX_AI_BODY_BYTES, type AIWorkerEnvironment } from './ai';
import { DEFAULT_GEMINI_MODEL } from './gemini';
import { corsHeaders, withSecurityHeaders } from './http';
import { generateServerVectorSvg, type DiagramRenderPayload } from '../src/exporters/vectorDiagram';

export interface Env extends AIWorkerEnvironment {
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

const json = (request: Request, body: unknown, status = 200): Response =>
  Response.json(body, {
    status,
    headers: {
      ...corsHeaders(request),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });

class ExportRequestError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ExportRequestError';
  }
}

/** Read a JSON body with the same 512 KiB cap as the AI endpoints. */
async function readBoundedExportJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ExportRequestError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send this request as application/json.');
  }
  const announcedLength = request.headers.get('Content-Length');
  if (announcedLength) {
    const parsedLength = Number(announcedLength);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_AI_BODY_BYTES) {
      throw new ExportRequestError(413, 'BODY_TOO_LARGE', 'The export request body exceeds the 512 KiB limit.');
    }
  }
  if (!request.body) throw new ExportRequestError(400, 'EMPTY_BODY', 'The export request body is empty.');

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_AI_BODY_BYTES) {
        await reader.cancel();
        throw new ExportRequestError(413, 'BODY_TOO_LARGE', 'The export request body exceeds the 512 KiB limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ExportRequestError(400, 'INVALID_ENCODING', 'The request body must be valid UTF-8 JSON.');
  }
  try {
    return JSON.parse(decoded) as unknown;
  } catch {
    throw new ExportRequestError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (url.pathname === '/api/health') {
      if (request.method !== 'GET') return json(request, { error: 'METHOD_NOT_ALLOWED', message: 'Use GET for the health route.' }, 405);
      return json(request, {
        ok: true,
        service: 'erdforge',
        model: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
        configured: Boolean(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length >= 20),
      });
    }
    if (url.pathname === '/api/export') {
      if (request.method !== 'POST') return json(request, { error: 'METHOD_NOT_ALLOWED', message: 'Use POST for export.' }, 405);
      try {
        const payload = (await readBoundedExportJson(request)) as DiagramRenderPayload;
        if (!payload || !payload.schema || !Array.isArray(payload.schema.entities)) {
          return json(request, { error: 'INVALID_PAYLOAD', message: 'Missing schema payload.' }, 400);
        }
        const rendered = generateServerVectorSvg({
          schema: payload.schema,
          positions: payload.positions ?? {},
          dark: Boolean(payload.dark),
        });
        return json(request, { ok: true, ...rendered }, 200);
      } catch (error) {
        if (error instanceof ExportRequestError) {
          return json(request, { error: error.code, message: error.message }, error.status);
        }
        return json(request, { error: 'EXPORT_FAILED', message: 'Server export failed.' }, 500);
      }
    }
    if (url.pathname === '/api/parse' || url.pathname === '/api/ai/patch' || url.pathname === '/api/ai/explain' || url.pathname === '/api/ai/stage') {
      return handleAIRequest(request, env, url.pathname);
    }
    if (url.pathname.startsWith('/api/')) {
      return json(request, { error: 'NOT_FOUND', message: 'API route not found.' }, 404);
    }
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      const response = await env.ASSETS.fetch(request);
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('text/html') && url.origin !== 'https://erdforge.pages.dev') {
        const html = await response.text();
        const rewritten = html.replace(/https:\/\/erdforge\.pages\.dev/g, url.origin);
        return withSecurityHeaders(new Response(rewritten, {
          status: response.status,
          headers: response.headers,
        }));
      }
      return withSecurityHeaders(response);
    }
    return json(request, { ok: true, service: 'erdforge-worker', message: 'ERDForge Worker is running. Static assets binding is not attached.' }, 200);
  },
};

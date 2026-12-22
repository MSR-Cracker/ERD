/**
 * Staged AI pipeline for ERD-Forg — public entry point for UI integration.
 *
 * Stages: A requirements -> B EER design -> C relational conversion ->
 * D deterministic self-review -> E chat edit (SchemaPatch).
 * AI stages validate every answer with Zod and retry once with a correction
 * message; the local pipeline runs the same stages offline with the text
 * parser and rule-based conversion. See client.ts for the Worker contract
 * assumption (/api/ai/stage) and local.ts for the no-key path.
 */
export * from './types';
export * from './convert';
export * from './prompts';
export * from './review';
export * from './local';
export * from './client';

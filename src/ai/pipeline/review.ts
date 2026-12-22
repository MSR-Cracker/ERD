import { buildReviewFixPreview, type ReviewFixPreview } from '../../model/fixes';
import { applyPatchOperations } from '../../model/patch';
import { analyzeSchema, type NormalFormAssessment, type ReviewSeverity } from '../../model/rules';
import type { SchemaModel, SchemaPatch, SchemaPatchOperation } from '../../model/types';

/**
 * Stage D — self-review.
 *
 * Runs the app's existing deterministic review rules (src/model/rules.ts)
 * over a schema and attaches, where the rules support one, a ready-to-apply
 * fix preview (src/model/fixes.ts) expressed as SchemaPatch operations.
 * This stage needs no AI and no network; AI commentary over the same
 * findings is an optional extra (see prompts.ts / client.ts).
 */

export interface SelfReviewNote {
  issueId: string;
  ruleId: string;
  severity: ReviewSeverity;
  confidence: 'high' | 'medium' | 'low';
  title: string;
  explanation: string;
  entityId?: string;
  attributeId?: string;
  relationshipId?: string;
  /** Deterministic fix preview, when the rule engine offers one. */
  suggestedFix?: ReviewFixPreview;
}

export interface SelfReviewResult {
  notes: SelfReviewNote[];
  counts: { error: number; warning: number; info: number; fixable: number };
  normalForms: { first: NormalFormAssessment; second: NormalFormAssessment; third: NormalFormAssessment };
  /** One-line verdict for the UI header. */
  summary: string;
}

export function selfReviewSchema(model: SchemaModel): SelfReviewResult {
  const report = analyzeSchema(model);
  const notes: SelfReviewNote[] = report.issues.map((issue) => {
    const suggestedFix = issue.fix ? buildReviewFixPreview(model, issue.fix) ?? undefined : undefined;
    return {
      issueId: issue.id,
      ruleId: issue.ruleId,
      severity: issue.severity,
      confidence: issue.confidence,
      title: issue.title,
      explanation: issue.explanation,
      ...(issue.entityId ? { entityId: issue.entityId } : {}),
      ...(issue.attributeId ? { attributeId: issue.attributeId } : {}),
      ...(issue.relationshipId ? { relationshipId: issue.relationshipId } : {}),
      ...(suggestedFix ? { suggestedFix } : {}),
    };
  });
  const counts = {
    error: notes.filter((note) => note.severity === 'error').length,
    warning: notes.filter((note) => note.severity === 'warning').length,
    info: notes.filter((note) => note.severity === 'info').length,
    fixable: notes.filter((note) => note.suggestedFix).length,
  };
  const summary = notes.length === 0
    ? 'No review findings: keys, relationships and normal-form checks look clean.'
    : `${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} note(s); ${counts.fixable} with a ready deterministic fix.`;
  return { notes, counts, normalForms: report.normalForms, summary };
}

export interface SelfReviewPatchResult {
  /** Combined patch of every fix that applied cleanly, or null if none did. */
  patch: SchemaPatch | null;
  /** Model after applying the combined patch (unchanged input if patch null). */
  model: SchemaModel;
  appliedIssueIds: string[];
  skippedIssueIds: string[];
}

/**
 * Combine all deterministic fixes into one SchemaPatch. Fixes are applied
 * sequentially against the evolving model; a fix that no longer applies
 * (because an earlier fix changed its target) is skipped and reported,
 * never forced.
 */
export function buildSelfReviewPatch(model: SchemaModel, review: SelfReviewResult = selfReviewSchema(model)): SelfReviewPatchResult {
  let current = model;
  const operations: SchemaPatchOperation[] = [];
  const appliedIssueIds: string[] = [];
  const skippedIssueIds: string[] = [];

  for (const note of review.notes) {
    if (!note.suggestedFix) continue;
    try {
      current = applyPatchOperations(current, note.suggestedFix.operations);
      operations.push(...note.suggestedFix.operations);
      appliedIssueIds.push(note.issueId);
    } catch {
      skippedIssueIds.push(note.issueId);
    }
  }

  if (operations.length === 0) {
    return { patch: null, model, appliedIssueIds, skippedIssueIds };
  }
  return {
    patch: {
      id: `self-review-${appliedIssueIds.length}-fixes`,
      title: 'Apply deterministic review fixes',
      summary: `Applies ${appliedIssueIds.length} fix(es) from the schema self-review${skippedIssueIds.length ? `; ${skippedIssueIds.length} skipped because an earlier fix changed their target` : ''}.`,
      operations,
      ambiguities: skippedIssueIds.map((issueId) => `Fix for ${issueId} was skipped; review it manually.`),
    },
    model: current,
    appliedIssueIds,
    skippedIssueIds,
  };
}

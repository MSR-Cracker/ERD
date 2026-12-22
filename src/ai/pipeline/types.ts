import { z } from 'zod';
import type { SchemaModel } from '../../model/types';
import type { SelfReviewResult } from './review';

/**
 * Staged AI pipeline types.
 *
 * The pipeline turns a free-text problem description into a reviewed schema
 * in explicit stages, each with its own Zod-validated JSON contract:
 *
 *   A. UserRequirements   – what the user asked for, in structured form
 *   B. EerDesign          – conceptual EER model (name-based references)
 *   C. RelationalDesign   – tables/keys plus a rationale for every decision
 *   D. SelfReview         – deterministic review (see review.ts), optionally
 *                           annotated by AI commentary (ReviewCommentary)
 *   E. Chat edit          – reuses the existing SchemaPatch mechanism
 *                           (src/model/patch.ts) via requestEditProposal
 *
 * Stage B/C outputs are deliberately name-based (no generated ids): the
 * model is far more reliable at emitting names than at keeping invented ids
 * consistent, and deterministic converters (convert.ts) assign stable ids.
 */

export type StageLanguage = 'ar' | 'en';

/** Detect whether a description is primarily Arabic or English. */
export function detectStageLanguage(text: string): StageLanguage {
  const arabic = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return arabic > 0 && arabic >= latin * 0.3 ? 'ar' : 'en';
}

const name = z.string().trim().min(1).max(120);
const text = z.string().trim().max(4000);
const shortText = z.string().trim().max(600);

// ---------------------------------------------------------------------------
// Stage A — User requirements
// ---------------------------------------------------------------------------

export const suggestedEntitySchema = z.object({
  name,
  description: shortText.default(''),
  /** explicit = named by the user; inferred = proposed by the analysis. */
  source: z.enum(['explicit', 'inferred']),
}).strict();
export type SuggestedEntity = z.infer<typeof suggestedEntitySchema>;

export const requiredOperationSchema = z.object({
  name,
  description: shortText.default(''),
  /** Names of suggested entities the operation touches. */
  entities: z.array(name).max(20).default([]),
}).strict();
export type RequiredOperation = z.infer<typeof requiredOperationSchema>;

export const businessRuleSchema = z.object({
  statement: shortText,
  kind: z.enum(['constraint', 'derivation', 'workflow', 'other']).default('other'),
}).strict();
export type BusinessRule = z.infer<typeof businessRuleSchema>;

export const clarifyingQuestionSchema = z.object({
  question: shortText,
  whyItMatters: shortText.default(''),
  options: z.array(shortText).max(6).default([]),
}).strict();
export type ClarifyingQuestion = z.infer<typeof clarifyingQuestionSchema>;

export const userRequirementsSchema = z.object({
  title: name,
  problemStatement: text,
  language: z.enum(['ar', 'en']),
  suggestedEntities: z.array(suggestedEntitySchema).min(1).max(60),
  operations: z.array(requiredOperationSchema).max(60).default([]),
  businessRules: z.array(businessRuleSchema).max(60).default([]),
  clarifyingQuestions: z.array(clarifyingQuestionSchema).max(20).default([]),
  assumptions: z.array(shortText).max(30).default([]),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.suggestedEntities.forEach((entity, index) => {
    const key = entity.name.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate suggested entity name: ${entity.name}`, path: ['suggestedEntities', index, 'name'] });
    }
    seen.add(key);
  });
});
export type UserRequirements = z.infer<typeof userRequirementsSchema>;

// ---------------------------------------------------------------------------
// Stage B — EER design
// ---------------------------------------------------------------------------

export const eerAttributeSchema: z.ZodType<EerAttribute, z.ZodTypeDef, unknown> = z.lazy(() => z.object({
  name,
  dataType: z.string().trim().min(1).max(60).default('VARCHAR'),
  kind: z.enum(['simple', 'composite', 'multivalued', 'derived']).default('simple'),
  /** Key attribute; for a weak entity this is its partial (discriminator) key. */
  isKey: z.boolean().default(false),
  isUnique: z.boolean().default(false),
  isNullable: z.boolean().default(true),
  children: z.array(eerAttributeSchema).max(20).default([]),
  derivationFormula: z.string().trim().max(600).default(''),
  enumValues: z.array(z.string().trim().min(1).max(80)).max(40).default([]),
  notes: shortText.default(''),
}).strict().superRefine((attribute, ctx) => {
  if ((attribute.kind === 'composite' || attribute.kind === 'multivalued') && attribute.children.length === 0 && attribute.kind === 'composite') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Composite attribute "${attribute.name}" must list its component children.`, path: ['children'] });
  }
  if (attribute.kind === 'derived' && !attribute.derivationFormula) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Derived attribute "${attribute.name}" must state its derivationFormula.`, path: ['derivationFormula'] });
  }
  if (attribute.kind === 'derived' && attribute.isKey) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Derived attribute "${attribute.name}" cannot be a key.`, path: ['isKey'] });
  }
}));

export interface EerAttribute {
  name: string;
  dataType: string;
  kind: 'simple' | 'composite' | 'multivalued' | 'derived';
  isKey: boolean;
  isUnique: boolean;
  isNullable: boolean;
  children: EerAttribute[];
  derivationFormula: string;
  enumValues: string[];
  notes: string;
}

export const eerEntitySchema = z.object({
  name,
  kind: z.enum(['strong', 'weak', 'associative']).default('strong'),
  /** Owning entity name; required for weak entities. */
  ownerEntity: name.optional(),
  attributes: z.array(eerAttributeSchema).min(1).max(80),
  notes: shortText.default(''),
}).strict().superRefine((entity, ctx) => {
  const keys = entity.attributes.filter((attribute) => attribute.isKey);
  if (keys.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: entity.kind === 'weak'
        ? `Weak entity "${entity.name}" must declare a partial key (isKey).`
        : `Entity "${entity.name}" must declare at least one key attribute (isKey).`,
      path: ['attributes'],
    });
  }
  if (entity.kind === 'weak' && !entity.ownerEntity) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Weak entity "${entity.name}" must name its ownerEntity.`, path: ['ownerEntity'] });
  }
  const seen = new Set<string>();
  entity.attributes.forEach((attribute, index) => {
    const key = attribute.name.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate attribute name "${attribute.name}" in ${entity.name}.`, path: ['attributes', index, 'name'] });
    }
    seen.add(key);
  });
});
export type EerEntity = z.infer<typeof eerEntitySchema>;

export const eerParticipantSchema = z.object({
  entity: name,
  /** How many instances of this entity take part, seen from the other side. */
  cardinality: z.enum(['1', '0..1', '1..N', '0..N', 'M:N']),
  participation: z.enum(['total', 'partial']).default('partial'),
  /** Role name, required in practice for recursive relationships. */
  role: z.string().trim().max(60).default(''),
}).strict();
export type EerParticipant = z.infer<typeof eerParticipantSchema>;

export const eerRelationshipSchema = z.object({
  name,
  /** Degree = participants.length. Binary is normal; ternary is allowed and
   *  converted to an associative entity by the relational stage. */
  participants: z.array(eerParticipantSchema).min(2).max(4),
  identifying: z.boolean().default(false),
  attributes: z.array(eerAttributeSchema).max(40).default([]),
  onDelete: z.enum(['NO ACTION', 'CASCADE', 'RESTRICT', 'SET NULL']).default('NO ACTION'),
  onUpdate: z.enum(['NO ACTION', 'CASCADE', 'RESTRICT', 'SET NULL']).default('CASCADE'),
  notes: shortText.default(''),
}).strict();
export type EerRelationship = z.infer<typeof eerRelationshipSchema>;

export const eerSpecializationSchema = z.object({
  parent: name,
  children: z.array(name).min(1).max(20),
  disjointness: z.enum(['disjoint', 'overlapping']).default('disjoint'),
  completeness: z.enum(['total', 'partial']).default('partial'),
  notes: shortText.default(''),
}).strict();
export type EerSpecialization = z.infer<typeof eerSpecializationSchema>;

export const eerDesignSchema = z.object({
  title: name,
  language: z.enum(['ar', 'en']),
  entities: z.array(eerEntitySchema).min(1).max(80),
  relationships: z.array(eerRelationshipSchema).max(120).default([]),
  specializations: z.array(eerSpecializationSchema).max(30).default([]),
  designNotes: z.array(shortText).max(40).default([]),
  openQuestions: z.array(shortText).max(20).default([]),
}).strict().superRefine((design, ctx) => {
  const entityNames = new Map<string, number>();
  design.entities.forEach((entity, index) => {
    const key = entity.name.toLowerCase();
    if (entityNames.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate entity name: ${entity.name}`, path: ['entities', index, 'name'] });
    }
    entityNames.set(key, index);
  });
  const known = (value: string) => entityNames.has(value.toLowerCase());
  design.entities.forEach((entity, index) => {
    if (entity.ownerEntity && !known(entity.ownerEntity)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Weak entity "${entity.name}" owner "${entity.ownerEntity}" is not a declared entity.`, path: ['entities', index, 'ownerEntity'] });
    }
    if (entity.ownerEntity && entity.ownerEntity.toLowerCase() === entity.name.toLowerCase()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Entity "${entity.name}" cannot own itself.`, path: ['entities', index, 'ownerEntity'] });
    }
  });
  design.relationships.forEach((relationship, index) => {
    relationship.participants.forEach((participant, participantIndex) => {
      if (!known(participant.entity)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Relationship "${relationship.name}" participant "${participant.entity}" is not a declared entity.`, path: ['relationships', index, 'participants', participantIndex, 'entity'] });
      }
    });
    const isRecursive = new Set(relationship.participants.map((p) => p.entity.toLowerCase())).size < relationship.participants.length;
    if (isRecursive && relationship.participants.some((p) => !p.role)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Recursive relationship "${relationship.name}" must give each participant a role.`, path: ['relationships', index, 'participants'] });
    }
  });
  design.specializations.forEach((specialization, index) => {
    if (!known(specialization.parent)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Specialization parent "${specialization.parent}" is not a declared entity.`, path: ['specializations', index, 'parent'] });
    }
    specialization.children.forEach((child, childIndex) => {
      if (!known(child)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Specialization child "${child}" is not a declared entity.`, path: ['specializations', index, 'children', childIndex] });
      }
      if (child.toLowerCase() === specialization.parent.toLowerCase()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Entity "${child}" cannot specialize itself.`, path: ['specializations', index, 'children', childIndex] });
      }
    });
  });
});
export type EerDesign = z.infer<typeof eerDesignSchema>;

// ---------------------------------------------------------------------------
// Stage C — Relational conversion
// ---------------------------------------------------------------------------

export const conversionRuleSchema = z.enum([
  'strong-entity',
  'weak-entity',
  'associative-entity',
  'multivalued-attribute',
  'composite-flatten',
  'derived-virtual',
  'many-to-many-junction',
  'one-to-many-fk',
  'one-to-one-fk',
  'recursive-fk',
  'specialization-class-table',
  'specialization-single-table',
  'relationship-attributes',
  'key-choice',
  'referential-action',
  'other',
]);
export type ConversionRule = z.infer<typeof conversionRuleSchema>;

export const relationalColumnSchema = z.object({
  name,
  dataType: z.string().trim().min(1).max(60).default('VARCHAR'),
  isPrimaryKey: z.boolean().default(false),
  isForeignKey: z.boolean().default(false),
  /** "table.column" the foreign key references; required when isForeignKey. */
  references: z.string().trim().max(200).default(''),
  isUnique: z.boolean().default(false),
  isNullable: z.boolean().default(true),
  /** virtual = derived, computed on read, not stored. */
  storage: z.enum(['stored', 'virtual']).default('stored'),
  derivationFormula: z.string().trim().max(600).default(''),
  /** Where this column came from, e.g. "Customer.phones (multivalued)". */
  origin: shortText.default(''),
  notes: shortText.default(''),
}).strict().superRefine((column, ctx) => {
  if (column.isForeignKey && !/^[^.\s]+\.[^.\s]+$/.test(column.references)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Foreign key column "${column.name}" must set references to "table.column".`, path: ['references'] });
  }
  if (column.isPrimaryKey && column.isNullable) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Primary key column "${column.name}" cannot be nullable.`, path: ['isNullable'] });
  }
  if (column.storage === 'virtual' && column.isPrimaryKey) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Virtual column "${column.name}" cannot be a primary key.`, path: ['storage'] });
  }
});
export type RelationalColumn = z.infer<typeof relationalColumnSchema>;

export const relationalTableSchema = z.object({
  name,
  /** EER entity or relationship this table was converted from. */
  source: shortText.default(''),
  columns: z.array(relationalColumnSchema).min(1).max(120),
  /** Column names forming the primary key; must match isPrimaryKey flags. */
  primaryKey: z.array(name).min(1).max(12),
  /** Why this table exists and why its key looks the way it does. */
  decision: text.default(''),
}).strict().superRefine((table, ctx) => {
  const columnNames = new Set<string>();
  table.columns.forEach((column, index) => {
    const key = column.name.toLowerCase();
    if (columnNames.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate column name "${column.name}" in table ${table.name}.`, path: ['columns', index, 'name'] });
    }
    columnNames.add(key);
  });
  const flagged = table.columns.filter((column) => column.isPrimaryKey).map((column) => column.name.toLowerCase()).sort();
  const declared = table.primaryKey.map((column) => column.toLowerCase()).sort();
  if (JSON.stringify(flagged) !== JSON.stringify(declared)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Table ${table.name}: primaryKey list must exactly match the columns flagged isPrimaryKey.`, path: ['primaryKey'] });
  }
});
export type RelationalTable = z.infer<typeof relationalTableSchema>;

export const conversionDecisionSchema = z.object({
  /** Table, column, entity or relationship the decision is about. */
  subject: name,
  rule: conversionRuleSchema.default('other'),
  decision: shortText,
  rationale: shortText.default(''),
}).strict();
export type ConversionDecision = z.infer<typeof conversionDecisionSchema>;

export const relationalDesignSchema = z.object({
  title: name,
  language: z.enum(['ar', 'en']),
  tables: z.array(relationalTableSchema).min(1).max(120),
  decisions: z.array(conversionDecisionSchema).max(200).default([]),
  warnings: z.array(shortText).max(40).default([]),
}).strict().superRefine((design, ctx) => {
  const tables = new Map<string, RelationalTable>();
  design.tables.forEach((table, index) => {
    const key = table.name.toLowerCase();
    if (tables.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate table name: ${table.name}`, path: ['tables', index, 'name'] });
    }
    tables.set(key, table);
  });
  design.tables.forEach((table, tableIndex) => {
    table.columns.forEach((column, columnIndex) => {
      if (!column.isForeignKey) return;
      const [refTable, refColumn] = column.references.split('.');
      const target = refTable ? tables.get(refTable.toLowerCase()) : undefined;
      if (!target) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Column ${table.name}.${column.name} references unknown table "${refTable ?? ''}".`, path: ['tables', tableIndex, 'columns', columnIndex, 'references'] });
      } else if (!refColumn || !target.columns.some((candidate) => candidate.name.toLowerCase() === refColumn.toLowerCase())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Column ${table.name}.${column.name} references unknown column "${column.references}".`, path: ['tables', tableIndex, 'columns', columnIndex, 'references'] });
      }
    });
  });
});
export type RelationalDesign = z.infer<typeof relationalDesignSchema>;

// ---------------------------------------------------------------------------
// Stage D — Optional AI commentary over the deterministic self-review
// ---------------------------------------------------------------------------

export const reviewCommentarySchema = z.object({
  overallAssessment: text,
  prioritizedNotes: z.array(z.object({
    /** ruleId of the deterministic finding this note is about, if any. */
    ruleId: z.string().trim().max(80).default(''),
    note: shortText,
    recommendation: shortText.default(''),
  }).strict()).max(30).default([]),
}).strict();
export type ReviewCommentary = z.infer<typeof reviewCommentarySchema>;

/** Stage identifiers used by the transport and progress callbacks. */
export type PipelineStage = 'requirements' | 'eer' | 'relational' | 'review-commentary' | 'chat-edit';

/** Everything one full pipeline run produces, whichever engine ran it. */
export interface PipelineRunResult {
  source: 'ai' | 'local';
  language: StageLanguage;
  requirements: UserRequirements;
  eer: EerDesign;
  /** Conceptual model for the canvas (from the EER design). */
  eerModel: SchemaModel;
  relational: RelationalDesign;
  /** Physical model for the canvas (from the relational design). */
  relationalModel: SchemaModel;
  /** Deterministic self-review of relationalModel. */
  review: SelfReviewResult;
  /** Optional AI commentary over the review (AI runs only). */
  commentary?: ReviewCommentary;
  /** Parser diagnostics (local runs) or stage notes worth showing the user. */
  diagnostics: string[];
}

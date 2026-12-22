import type { z } from 'zod';
import type { SchemaModel } from '../../model/types';
import {
  eerDesignSchema,
  relationalDesignSchema,
  reviewCommentarySchema,
  userRequirementsSchema,
  type EerDesign,
  type PipelineStage,
  type StageLanguage,
  type UserRequirements,
} from './types';
import type { SelfReviewResult } from './review';

/**
 * Prompt builders for every pipeline stage.
 *
 * Contract shared by all stages:
 *  - The model must answer with ONE JSON object and nothing else (no prose,
 *    no markdown fences). The client still strips fences defensively and
 *    retries once with a correction message when Zod validation fails.
 *  - Identifiers (entity/attribute/table/column names) are ALWAYS English:
 *    entities PascalCase singular, attributes/tables/columns snake_case.
 *    Human-readable text (titles, descriptions, rationales, questions)
 *    follows the language of the user's description.
 *  - The model must not invent facts: anything not stated goes to
 *    assumptions / clarifyingQuestions / openQuestions instead of being
 *    silently baked into the design.
 */

export interface StagePrompt {
  stage: PipelineStage;
  language: StageLanguage;
  system: string;
  user: string;
  /** JSON Schema of the expected answer, for transports that support
   *  structured output / responseSchema. */
  jsonSchema: Record<string, unknown>;
}

/**
 * Minimal Zod -> JSON Schema conversion for the subset of Zod used by the
 * stage schemas (objects, strings, booleans, enums, arrays, defaults,
 * optionals, lazy recursion, refinements). Kept dependency-free on purpose:
 * zod-to-json-schema was removed from package.json as unused, and the stage
 * contracts should not reintroduce it. Refinements (superRefine) cannot be
 * expressed in JSON Schema; they are enforced client-side by Zod and spelled
 * out in the prompt text.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny, seen = new Set<unknown>()): Record<string, unknown> {
  if (seen.has(schema)) return { type: 'object', description: 'Recursive: same shape as the enclosing attribute.' };
  const def = (schema as { _def: Record<string, unknown> })._def;
  const typeName = def.typeName as string;
  switch (typeName) {
    case 'ZodObject': {
      const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(value as z.ZodTypeAny, seen);
        const innerTypeName = (value as { _def: { typeName: string } })._def.typeName;
        if (innerTypeName !== 'ZodOptional' && innerTypeName !== 'ZodDefault') required.push(key);
      }
      return { type: 'object', properties, required, additionalProperties: false };
    }
    case 'ZodString': {
      const result: Record<string, unknown> = { type: 'string' };
      for (const check of (def.checks as Array<{ kind: string; value?: number }>) ?? []) {
        if (check.kind === 'min') result.minLength = check.value;
        if (check.kind === 'max') result.maxLength = check.value;
      }
      return result;
    }
    case 'ZodBoolean':
      return { type: 'boolean' };
    case 'ZodEnum':
      return { type: 'string', enum: def.values as string[] };
    case 'ZodLiteral':
      return { const: def.value };
    case 'ZodArray': {
      const result: Record<string, unknown> = {
        type: 'array',
        items: zodToJsonSchema(def.type as z.ZodTypeAny, seen),
      };
      const minLength = def.minLength as { value: number } | null;
      const maxLength = def.maxLength as { value: number } | null;
      if (minLength) result.minItems = minLength.value;
      if (maxLength) result.maxItems = maxLength.value;
      return result;
    }
    case 'ZodDefault':
    case 'ZodOptional':
      return zodToJsonSchema(def.innerType as z.ZodTypeAny, seen);
    case 'ZodEffects':
      return zodToJsonSchema(def.schema as z.ZodTypeAny, seen);
    case 'ZodLazy': {
      const nextSeen = new Set(seen);
      nextSeen.add(schema);
      return zodToJsonSchema((def.getter as () => z.ZodTypeAny)(), nextSeen);
    }
    default:
      return {};
  }
}

function jsonSchemaOf(schema: z.ZodTypeAny): Record<string, unknown> {
  return zodToJsonSchema(schema);
}

const NAMING_RULES = [
  'Naming (always English identifiers, whatever the description language):',
  '- Entities: PascalCase, singular (Customer, OrderItem). Tables: snake_case, plural (customers, order_items).',
  '- Attributes and columns: snake_case (full_name, created_at). Primary key: "id" or "<entity>_id". Foreign key: "<referenced_singular>_id".',
  '- Relationship names: short verb phrases in snake_case or plain words (places, enrolled_in, managed_by).',
  '- Data types: SQL-flavoured (BIGINT, VARCHAR, TEXT, DECIMAL, BOOLEAN, DATE, TIMESTAMP, INTEGER). Money is DECIMAL, never FLOAT.',
].join('\n');

const INTEGRITY_RULES = [
  'Integrity rules you must respect:',
  '- Every strong entity declares a key attribute (isKey). A weak entity declares a partial key AND its ownerEntity, and is linked to the owner by an identifying relationship with total participation.',
  '- Composite attributes list their children. Multivalued attributes stay multivalued at EER level (do not pre-normalize). Derived attributes state a derivationFormula and are never keys.',
  '- Cardinalities use exactly: "1", "0..1", "1..N", "0..N", "M:N". Participation is "total" only when every instance must take part.',
  '- Specialization children are separate entities; state disjointness and completeness honestly (default disjoint/partial when unstated, and note the assumption).',
  '- Recursive relationships give each participant a role (manager / subordinate).',
  '- Do not invent business facts. Unstated details become assumptions or clarifying questions, never silent design decisions.',
].join('\n');

function systemPrompt(language: StageLanguage, role: string): string {
  const languageLine = language === 'ar'
    ? 'Write all human-readable text (titles, descriptions, rationales, questions) in Arabic, matching the user description. Keep identifiers in English as specified.'
    : 'Write all human-readable text in English, matching the user description. Keep identifiers in English as specified.';
  return [
    role,
    languageLine,
    'Answer with ONE JSON object only: no markdown fences, no commentary before or after.',
    'The JSON must validate against the JSON Schema given in the user message. Respect every enum value exactly; omit nothing required; add no extra keys.',
    NAMING_RULES,
    INTEGRITY_RULES,
  ].join('\n\n');
}

function schemaBlock(schema: Record<string, unknown>): string {
  return `JSON Schema of the required answer:\n${JSON.stringify(schema)}`;
}

// ---------------------------------------------------------------------------
// Stage A — requirements
// ---------------------------------------------------------------------------

const REQUIREMENTS_EXAMPLE = {
  title: 'Library loans',
  problemStatement: 'A library lends books to members and tracks due dates and fines.',
  language: 'en',
  suggestedEntities: [
    { name: 'Member', description: 'Registered borrower', source: 'explicit' },
    { name: 'Book', description: 'Catalogued title', source: 'explicit' },
    { name: 'Loan', description: 'One borrowing event', source: 'inferred' },
  ],
  operations: [{ name: 'Borrow a book', description: 'Create a loan with a due date', entities: ['Member', 'Book', 'Loan'] }],
  businessRules: [{ statement: 'A member may hold at most 5 active loans', kind: 'constraint' }],
  clarifyingQuestions: [{ question: 'Are multiple physical copies of a book tracked separately?', whyItMatters: 'Decides whether Book needs a Copy weak entity', options: ['Yes, per-copy', 'No, title level only'] }],
  assumptions: ['Fines are computed from overdue days'],
};

export function buildRequirementsPrompt(description: string, language: StageLanguage): StagePrompt {
  const jsonSchema = jsonSchemaOf(userRequirementsSchema);
  return {
    stage: 'requirements',
    language,
    system: systemPrompt(language,
      'You are a database requirements analyst. Read the problem description and extract structured requirements: a title, a faithful problem statement, the entities it implies, the operations the system must support, the business rules, and the questions whose answers would change the design. Mark each entity explicit (named by the user) or inferred (you propose it). Prefer 4-12 entities; merge synonyms; do not design tables yet.'),
    user: [
      `Problem description:\n"""\n${description.trim()}\n"""`,
      `Example of the expected shape (different domain, do not copy its content):\n${JSON.stringify(REQUIREMENTS_EXAMPLE)}`,
      schemaBlock(jsonSchema),
    ].join('\n\n'),
    jsonSchema,
  };
}

// ---------------------------------------------------------------------------
// Stage B — EER design
// ---------------------------------------------------------------------------

const EER_EXAMPLE = {
  title: 'Library loans',
  language: 'en',
  entities: [
    {
      name: 'Member', kind: 'strong',
      attributes: [
        { name: 'id', dataType: 'BIGINT', kind: 'simple', isKey: true, isUnique: true, isNullable: false, children: [], derivationFormula: '', enumValues: [], notes: '' },
        { name: 'full_name', dataType: 'VARCHAR', kind: 'simple', isKey: false, isUnique: false, isNullable: false, children: [], derivationFormula: '', enumValues: [], notes: '' },
        { name: 'phones', dataType: 'VARCHAR', kind: 'multivalued', isKey: false, isUnique: false, isNullable: true, children: [], derivationFormula: '', enumValues: [], notes: '' },
      ],
      notes: '',
    },
    {
      name: 'Loan', kind: 'weak', ownerEntity: 'Member',
      attributes: [
        { name: 'loan_number', dataType: 'INTEGER', kind: 'simple', isKey: true, isUnique: false, isNullable: false, children: [], derivationFormula: '', enumValues: [], notes: 'Partial key within Member' },
        { name: 'due_date', dataType: 'DATE', kind: 'simple', isKey: false, isUnique: false, isNullable: false, children: [], derivationFormula: '', enumValues: [], notes: '' },
      ],
      notes: '',
    },
  ],
  relationships: [
    {
      name: 'borrows',
      participants: [
        { entity: 'Member', cardinality: '1', participation: 'partial', role: '' },
        { entity: 'Loan', cardinality: '0..N', participation: 'total', role: '' },
      ],
      identifying: true, attributes: [], onDelete: 'CASCADE', onUpdate: 'CASCADE', notes: '',
    },
  ],
  specializations: [],
  designNotes: ['Loan is weak because loan numbers restart per member'],
  openQuestions: ['Are physical copies tracked separately?'],
};

export function buildEerPrompt(input: { description?: string; requirements?: UserRequirements }, language: StageLanguage): StagePrompt {
  const jsonSchema = jsonSchemaOf(eerDesignSchema);
  const source = input.requirements
    ? `Structured requirements (stage A output):\n${JSON.stringify(input.requirements)}`
    : `Problem description:\n"""\n${(input.description ?? '').trim()}\n"""`;
  return {
    stage: 'eer',
    language,
    system: systemPrompt(language,
      'You are a conceptual database designer producing an Enhanced ER (EER) design. Model strong and weak entities, specialization hierarchies where subtypes genuinely differ, composite/multivalued/derived attributes where the domain calls for them, and relationships with cardinality and participation on every participant. Keep the design conceptual: no foreign-key attributes (relationships carry that), no junction tables for M:N yet, no pre-normalization of multivalued attributes. Every entity needs a key; weak entities need a partial key, an owner, and an identifying relationship. Cover every required operation and business rule, or explain in designNotes why one is out of scope.'),
    user: [
      source,
      `Example of the expected shape (different domain, do not copy its content):\n${JSON.stringify(EER_EXAMPLE)}`,
      schemaBlock(jsonSchema),
    ].join('\n\n'),
    jsonSchema,
  };
}

// ---------------------------------------------------------------------------
// Stage C — relational conversion
// ---------------------------------------------------------------------------

export function buildRelationalPrompt(design: EerDesign, language: StageLanguage): StagePrompt {
  const jsonSchema = jsonSchemaOf(relationalDesignSchema);
  return {
    stage: 'relational',
    language,
    system: systemPrompt(language, [
      'You are a relational database designer converting an EER design to tables. Apply the standard conversion rules and explain every decision:',
      '- Strong entity -> table keyed by its key attributes. Weak entity -> table whose primary key is owner key + partial key, owner key as cascading FK.',
      '- Multivalued attribute -> child table keyed by owner key + value. Composite attribute -> flattened prefixed columns. Derived attribute -> virtual column with its formula, never stored, never a key.',
      '- M:N -> junction table keyed by both endpoint keys; relationship attributes live on the junction. 1:N -> FK on the many side, NOT NULL iff participation is total. 1:1 -> unique FK on the total-participation side. Recursive -> self FK named by role.',
      '- Specialization -> class-table inheritance by default (child PK is FK to parent); choose single-table only with an explicit rationale.',
      '- Every foreign key column sets references to "table.column" of an existing table/column, and its notes state the ON DELETE action with a reason (CASCADE for weak/junction, SET NULL only when nullable, otherwise NO ACTION/RESTRICT).',
      '- primaryKey list must exactly match the columns flagged isPrimaryKey. Record one decisions entry per table and per non-trivial column choice, with rule and rationale.',
    ].join('\n')),
    user: [
      `EER design to convert:\n${JSON.stringify(design)}`,
      schemaBlock(jsonSchema),
    ].join('\n\n'),
    jsonSchema,
  };
}

// ---------------------------------------------------------------------------
// Stage D — review commentary (deterministic findings are computed locally)
// ---------------------------------------------------------------------------

export function buildReviewCommentaryPrompt(
  model: SchemaModel,
  review: SelfReviewResult,
  language: StageLanguage,
): StagePrompt {
  const jsonSchema = jsonSchemaOf(reviewCommentarySchema);
  const findings = review.notes.map((note) => ({
    ruleId: note.ruleId,
    severity: note.severity,
    title: note.title,
    explanation: note.explanation,
    hasDeterministicFix: Boolean(note.suggestedFix),
  }));
  return {
    stage: 'review-commentary',
    language,
    system: systemPrompt(language,
      'You are a senior database reviewer. A deterministic rule engine already produced the findings below; your job is judgement, not re-detection: give an overall assessment and prioritized, actionable notes. Reference findings by ruleId. Do not claim normal-form violations the findings do not support, do not invent functional dependencies, and say plainly when a finding is probably intentional.'),
    user: [
      `Schema "${model.name}": ${model.entities.length} entities (${model.entities.map((entity) => entity.name).join(', ')}), ${model.relationships.length} relationships.`,
      `Deterministic findings:\n${JSON.stringify(findings)}`,
      `Normal forms: ${JSON.stringify(review.normalForms)}`,
      schemaBlock(jsonSchema),
    ].join('\n\n'),
    jsonSchema,
  };
}

// ---------------------------------------------------------------------------
// Correction retry (shared by all JSON stages)
// ---------------------------------------------------------------------------

export function buildCorrectionPrompt(prompt: StagePrompt, invalidAnswer: string, issues: string[]): StagePrompt {
  const truncated = invalidAnswer.length > 6000 ? `${invalidAnswer.slice(0, 6000)}…` : invalidAnswer;
  return {
    ...prompt,
    user: [
      prompt.user,
      '--- CORRECTION REQUIRED ---',
      `Your previous answer did not validate. Problems:\n${issues.map((issue) => `- ${issue}`).join('\n')}`,
      `Previous answer:\n${truncated}`,
      'Return a corrected single JSON object only, fixing every problem above and keeping everything that was already correct. No markdown fences, no commentary.',
    ].join('\n\n'),
  };
}

import { slugify } from '../../parsers/common';
import { parseStructuredText } from '../../parsers/text';
import type { ParseDiagnostic } from '../../parsers/types';
import type { SchemaModel, SchemaPatch } from '../../model/types';
import { convertEerToRelational, eerDesignToSchemaModel, relationalDesignToSchemaModel, schemaModelToEerDesign, snakeCase } from './convert';
import { selfReviewSchema } from './review';
import {
  detectStageLanguage,
  eerDesignSchema,
  relationalDesignSchema,
  userRequirementsSchema,
  type EerDesign,
  type PipelineRunResult,
  type RelationalDesign,
  type StageLanguage,
  type UserRequirements,
} from './types';

/**
 * Local (no-AI) pipeline.
 *
 * Everything here runs offline in the browser: requirements and the EER
 * design are approximated with the existing structured-text parser
 * (src/parsers/text.ts, including its domain blueprints), and the relational
 * conversion is the deterministic rule-based converter. The site therefore
 * keeps working with no API key and no Worker; results are labelled
 * source: 'local' and carry their assumptions openly.
 */

function titleFrom(description: string, modelName: string, language: StageLanguage): string {
  if (modelName && !/^(generated erd schema|imported schema)$/i.test(modelName)) return modelName;
  const firstLine = description.trim().split(/\r?\n/)[0]?.replace(/^#+\s*/, '').trim() ?? '';
  if (firstLine && firstLine.length <= 80) return firstLine;
  return language === 'ar' ? 'نظام قاعدة بيانات' : 'Database system';
}

export interface LocalRequirementsResult {
  requirements: UserRequirements;
  model: SchemaModel;
  diagnostics: ParseDiagnostic[];
}

/** Approximate stage A locally from the text parser's model. */
export function localRequirements(description: string, language: StageLanguage = detectStageLanguage(description)): LocalRequirementsResult {
  const parsed = parseStructuredText(description);
  const model = parsed.model;
  const lowerDescription = description.toLowerCase();
  const nameById = new Map(model.entities.map((entity) => [entity.id, entity.name]));

  const suggestedEntities = model.entities.map((entity) => ({
    name: entity.name,
    description: entity.notes || entity.attributes.slice(0, 6).map((attribute) => attribute.name).join(', '),
    source: lowerDescription.includes(entity.name.toLowerCase()) ? 'explicit' as const : 'inferred' as const,
  }));
  if (suggestedEntities.length === 0) {
    suggestedEntities.push({
      name: 'MainEntity',
      description: language === 'ar' ? 'لم يتم التعرف على كيانات من الوصف بعد' : 'No entities could be recognized from the description yet',
      source: 'inferred',
    });
  }

  const operations = model.relationships.slice(0, 30).map((relationship) => ({
    name: relationship.label || 'related to',
    description: `${nameById.get(relationship.from) ?? relationship.from} (${relationship.fromCardinality}) — ${nameById.get(relationship.to) ?? relationship.to} (${relationship.toCardinality})`,
    entities: [nameById.get(relationship.from), nameById.get(relationship.to)].filter((value): value is string => Boolean(value)),
  }));

  const businessRules = [
    ...model.notes.map((statement) => ({ statement, kind: 'constraint' as const })),
    ...model.entities.flatMap((entity) => entity.attributes
      .filter((attribute) => attribute.kind === 'derived' && attribute.derivationFormula)
      .map((attribute) => ({
        statement: `${entity.name}.${attribute.name} is derived: ${attribute.derivationFormula}`,
        kind: 'derivation' as const,
      }))),
  ].slice(0, 40);

  const clarifyingQuestions: UserRequirements['clarifyingQuestions'] = [];
  for (const diagnostic of parsed.diagnostics.filter((item) => item.severity !== 'info').slice(0, 8)) {
    clarifyingQuestions.push({
      question: diagnostic.message,
      whyItMatters: language === 'ar' ? 'ملاحظة من المحلّل المحلي تحتاج تأكيدًا' : 'Local parser note that needs confirmation',
      options: [],
    });
  }
  for (const entity of model.entities) {
    if (!entity.attributes.some((attribute) => attribute.isPK)) {
      clarifyingQuestions.push({
        question: language === 'ar'
          ? `ما المفتاح الأساسي لكيان ${entity.name}؟`
          : `What is the primary key of ${entity.name}?`,
        whyItMatters: language === 'ar' ? 'بدون مفتاح لا يمكن تحويل الكيان إلى جدول سليم' : 'Without a key the entity cannot become a sound table',
        options: [],
      });
    }
  }
  if (description.trim().length < 120) {
    clarifyingQuestions.push({
      question: language === 'ar'
        ? 'هل توجد عمليات أو قواعد عمل إضافية (صلاحيات، حالات، تقارير) يجب أن يدعمها النظام؟'
        : 'Are there extra operations or business rules (permissions, statuses, reports) the system must support?',
      whyItMatters: language === 'ar' ? 'الوصف قصير؛ التفاصيل الإضافية تغيّر التصميم' : 'The description is short; extra detail changes the design',
      options: [],
    });
  }

  const requirements = userRequirementsSchema.parse({
    title: titleFrom(description, model.name, language),
    problemStatement: description.trim().slice(0, 4000),
    language,
    suggestedEntities,
    operations,
    businessRules,
    clarifyingQuestions: clarifyingQuestions.slice(0, 20),
    assumptions: [
      language === 'ar'
        ? 'تم توليد هذه المتطلبات محليًا من محلّل النص بدون ذكاء اصطناعي؛ راجع الكيانات المستنتجة والأسئلة التوضيحية.'
        : 'These requirements were generated locally by the text parser without AI; review inferred entities and clarifying questions.',
    ],
  });
  return { requirements, model, diagnostics: parsed.diagnostics };
}

/** Approximate stage B locally: parser model -> EER design. */
export function localEerDesign(description: string, language: StageLanguage = detectStageLanguage(description)): { eer: EerDesign; model: SchemaModel; diagnostics: ParseDiagnostic[] } {
  const parsed = parseStructuredText(description);
  const eer = eerDesignSchema.parse(schemaModelToEerDesign(parsed.model, language));
  return { eer, model: parsed.model, diagnostics: parsed.diagnostics };
}

/** Stage C locally: deterministic conversion with a written rationale. */
export function localRelationalConversion(eer: EerDesign): RelationalDesign {
  return relationalDesignSchema.parse(convertEerToRelational(eer));
}

/** Human-readable explanation of a relational conversion, for display. */
export function explainRelationalConversion(design: RelationalDesign): string[] {
  return design.decisions.map((decision) => `${decision.subject}: ${decision.decision}${decision.rationale ? ` — ${decision.rationale}` : ''}`);
}

/** Run every stage locally. Never touches the network. */
export function runLocalPipeline(description: string, language: StageLanguage = detectStageLanguage(description)): PipelineRunResult {
  const { requirements, diagnostics } = localRequirements(description, language);
  const { eer } = localEerDesign(description, language);
  const eerModel = eerDesignToSchemaModel(eer);
  const relational = localRelationalConversion(eer);
  const relationalModel = relationalDesignToSchemaModel(relational);
  return {
    source: 'local',
    language,
    requirements,
    eer,
    eerModel,
    relational,
    relationalModel,
    review: selfReviewSchema(relationalModel),
    diagnostics: diagnostics.map((diagnostic) => diagnostic.message),
  };
}

// ---------------------------------------------------------------------------
// Stage E locally — a small deterministic subset of chat edits.
// Anything outside these patterns returns null so the UI can route the
// request to AI (requestEditProposal) or ask the user to rephrase.
// ---------------------------------------------------------------------------

function findEntity(schema: SchemaModel, name: string) {
  const key = name.trim().toLowerCase();
  return schema.entities.find((entity) => entity.name.toLowerCase() === key || entity.id === key);
}

function patchId(prefix: string, schema: SchemaModel): string {
  return `${prefix}-${schema.entities.length + schema.relationships.length + 1}`;
}

/**
 * Supported local commands (English + Arabic):
 *  - "add entity Customer" / "أضف كيان عميل"
 *  - "add attribute email to Customer" / "أضف خاصية email إلى Customer"
 *    (optional trailing type: "add attribute age INTEGER to Customer")
 *  - "delete entity Customer" / "احذف كيان Customer"
 *  - "rename entity Customer to Client" / "غيّر اسم Customer إلى Client"
 */
export function localChatEdit(instruction: string, schema: SchemaModel): SchemaPatch | null {
  const text = instruction.trim();

  const addAttribute = text.match(/^(?:add|أضف|اضف)\s+(?:attribute|column|field|خاصية|عمود|حقل)\s+([\w\u0600-\u06FF]+)(?:\s+([A-Z][A-Z0-9]*(?:\([^)]*\))?))?\s+(?:to|in|إلى|الى|في)\s+([\w\u0600-\u06FF]+)\s*$/i)
    ?? text.match(/^(?:أضف|اضف)\s+(?:خاصية|عمود|حقل)\s+([\w\u0600-\u06FF]+)\s+(?:إلى|الى|في)\s+([\w\u0600-\u06FF]+)\s*$/i);
  if (addAttribute) {
    const [, rawName, maybeType, maybeEntity] = addAttribute;
    const entityName = maybeEntity ?? maybeType;
    const dataType = maybeEntity ? (maybeType ?? 'VARCHAR') : 'VARCHAR';
    const entity = entityName ? findEntity(schema, entityName) : undefined;
    if (!entity || !rawName) return null;
    const attributeName = snakeCase(rawName);
    if (entity.attributes.some((attribute) => attribute.name.toLowerCase() === attributeName)) return null;
    return {
      id: patchId('local-edit', schema),
      title: `Add ${attributeName} to ${entity.name}`,
      summary: `Local edit: add attribute ${attributeName} (${dataType}) to ${entity.name}.`,
      operations: [{
        op: 'attribute.add',
        entityId: entity.id,
        attribute: {
          id: `${entity.id}.${slugify(attributeName)}`,
          name: attributeName,
          dataType,
          isPK: false, isFK: false, isUnique: false, isNullable: true,
          kind: 'simple', notes: '',
        },
      }],
      ambiguities: [],
    };
  }

  const rename = text.match(/^(?:rename(?:\s+entity)?|غيّر\s+اسم|غير\s+اسم)\s+([\w\u0600-\u06FF]+)\s+(?:to|إلى|الى)\s+([\w\u0600-\u06FF]+)\s*$/i);
  if (rename) {
    const [, fromName, toName] = rename;
    const entity = fromName ? findEntity(schema, fromName) : undefined;
    if (!entity || !toName || findEntity(schema, toName)) return null;
    return {
      id: patchId('local-edit', schema),
      title: `Rename ${entity.name} to ${toName}`,
      summary: `Local edit: rename entity ${entity.name} to ${toName}.`,
      operations: [{ op: 'entity.update', entityId: entity.id, changes: { name: toName } }],
      ambiguities: [],
    };
  }

  const deleteEntity = text.match(/^(?:delete|remove|drop|احذف|امسح)\s+(?:entity|table|كيان|جدول)?\s*([\w\u0600-\u06FF]+)\s*$/i);
  if (deleteEntity) {
    const entity = deleteEntity[1] ? findEntity(schema, deleteEntity[1]) : undefined;
    if (!entity) return null;
    return {
      id: patchId('local-edit', schema),
      title: `Delete ${entity.name}`,
      summary: `Local edit: delete entity ${entity.name} and its relationships.`,
      operations: [{ op: 'entity.delete', entityId: entity.id }],
      ambiguities: [],
    };
  }

  const addEntity = text.match(/^(?:add|create|أضف|اضف|أنشئ|انشئ)\s+(?:an?\s+)?(?:entity|table|كيان|جدول)?\s*:?\s*([\w\u0600-\u06FF]+)\s*$/i);
  if (addEntity) {
    const rawName = addEntity[1];
    if (!rawName || findEntity(schema, rawName)) return null;
    const entityId = slugify(rawName);
    return {
      id: patchId('local-edit', schema),
      title: `Add ${rawName}`,
      summary: `Local edit: add entity ${rawName} with a surrogate id key.`,
      operations: [{
        op: 'entity.add',
        entity: {
          id: entityId,
          name: rawName,
          kind: 'strong',
          attributes: [{
            id: `${entityId}.id`, name: 'id', dataType: 'BIGINT',
            isPK: true, isFK: false, isUnique: true, isNullable: false,
            kind: 'simple', notes: '',
          }],
          notes: '',
        },
      }],
      ambiguities: ['Only a surrogate id key was created locally; add the real attributes next.'],
    };
  }

  return null;
}

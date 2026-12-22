import { slugify, stableHash } from '../../parsers/common';
import { assertSchemaModel } from '../../model/schema';
import type { Attribute, Entity, Relationship, SchemaModel } from '../../model/types';
import type {
  ConversionDecision,
  EerAttribute,
  EerDesign,
  EerEntity,
  RelationalColumn,
  RelationalDesign,
  RelationalTable,
  StageLanguage,
} from './types';

/**
 * Deterministic converters between pipeline stages and the app SchemaModel.
 * These are pure functions: the same input always yields the same ids, so a
 * stage result can be diffed, re-run, or merged into the canvas safely.
 */

export function snakeCase(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s./-]+/g, '_')
    .replace(/[^\w\u0600-\u06FF]+/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase() || 'field';
}

export function singularize(value: string): string {
  const trimmed = value.trim();
  if (/ies$/i.test(trimmed)) return `${trimmed.slice(0, -3)}y`;
  if (/(ches|shes|xes|zes|sses)$/i.test(trimmed)) return trimmed.slice(0, -2);
  if (/s$/i.test(trimmed) && !/ss$/i.test(trimmed)) return trimmed.slice(0, -1);
  return trimmed;
}

const UNCOUNTABLE = new Set(['staff', 'equipment', 'information', 'news', 'series', 'species', 'feedback']);

export function pluralize(value: string): string {
  const trimmed = value.trim();
  if (UNCOUNTABLE.has(trimmed.toLowerCase())) return trimmed;
  if (/[^aeiou]y$/i.test(trimmed)) return `${trimmed.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/i.test(trimmed)) return `${trimmed}es`;
  return `${trimmed}s`;
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  let suffix = 2;
  while (taken.has(id)) id = `${base}-${suffix++}`;
  taken.add(id);
  return id;
}

// ---------------------------------------------------------------------------
// EER design -> SchemaModel (conceptual view for the canvas)
// ---------------------------------------------------------------------------

function eerAttributeToModel(attribute: EerAttribute, entityId: string, taken: Set<string>): Attribute {
  const id = uniqueId(`${entityId}.${slugify(attribute.name)}`, taken);
  return {
    id,
    name: attribute.name,
    dataType: attribute.dataType || 'VARCHAR',
    isPK: attribute.isKey,
    isFK: false,
    isUnique: attribute.isUnique || attribute.isKey,
    isNullable: attribute.isKey ? false : attribute.isNullable,
    kind: attribute.kind,
    ...(attribute.children.length ? { children: attribute.children.map((child) => eerAttributeToModel(child, entityId, taken)) } : {}),
    ...(attribute.derivationFormula ? { derivationFormula: attribute.derivationFormula, isStored: false } : {}),
    ...(attribute.enumValues.length ? { enumValues: attribute.enumValues } : {}),
    notes: attribute.notes,
  };
}

export function eerDesignToSchemaModel(design: EerDesign): SchemaModel {
  const entityIds = new Set<string>();
  const idByName = new Map<string, string>();
  const entities: Entity[] = design.entities.map((eerEntity) => {
    const id = uniqueId(slugify(eerEntity.name), entityIds);
    idByName.set(eerEntity.name.toLowerCase(), id);
    const attributeIds = new Set<string>();
    return {
      id,
      name: eerEntity.name,
      kind: eerEntity.kind,
      attributes: eerEntity.attributes.map((attribute) => eerAttributeToModel(attribute, id, attributeIds)),
      notes: eerEntity.notes,
    };
  });
  const resolve = (name: string): string => {
    const id = idByName.get(name.toLowerCase());
    if (!id) throw new Error(`EER design references unknown entity "${name}".`);
    return id;
  };

  const relationshipIds = new Set<string>();
  const relationships: Relationship[] = [];
  for (const eerRelationship of design.relationships) {
    const [first, second] = eerRelationship.participants;
    if (!first || !second) continue;
    const attributeIds = new Set<string>();
    const ownerId = slugify(eerRelationship.name);
    relationships.push({
      id: uniqueId(slugify(`${resolve(first.entity)}-${resolve(second.entity)}-${eerRelationship.name}`), relationshipIds),
      from: resolve(first.entity),
      to: resolve(second.entity),
      fromCardinality: first.cardinality,
      toCardinality: second.cardinality,
      identifying: eerRelationship.identifying,
      // SchemaModel carries one participation flag; it describes the "to"
      // side, matching the parser convention. The "from" side participation
      // is preserved in notes when it is total.
      participation: second.participation,
      label: eerRelationship.name,
      attributes: eerRelationship.attributes.map((attribute) => eerAttributeToModel(attribute, ownerId, attributeIds)),
      onDelete: eerRelationship.onDelete,
      onUpdate: eerRelationship.onUpdate,
      notes: [
        eerRelationship.notes,
        first.participation === 'total' ? `${first.entity} participation is total.` : '',
        eerRelationship.participants.length > 2
          ? `Degree-${eerRelationship.participants.length} relationship; extra participants (${eerRelationship.participants.slice(2).map((p) => p.entity).join(', ')}) need an associative entity in the relational stage.`
          : '',
      ].filter(Boolean).join(' '),
    });
  }

  // A weak entity must hang off its owner with an identifying relationship,
  // even if the design only named the owner.
  for (const eerEntity of design.entities) {
    if (eerEntity.kind !== 'weak' || !eerEntity.ownerEntity) continue;
    const weakId = resolve(eerEntity.name);
    const ownerId = resolve(eerEntity.ownerEntity);
    const linked = relationships.some((relationship) => relationship.identifying
      && ((relationship.from === ownerId && relationship.to === weakId) || (relationship.from === weakId && relationship.to === ownerId)));
    if (!linked) {
      relationships.push({
        id: uniqueId(slugify(`${ownerId}-${weakId}-identifies`), relationshipIds),
        from: ownerId,
        to: weakId,
        fromCardinality: '1',
        toCardinality: '1..N',
        identifying: true,
        participation: 'total',
        label: 'identifies',
        attributes: [],
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
        notes: 'Identifying relationship synthesized from the weak entity owner.',
      });
    }
  }

  const specializations = design.specializations.map((specialization) => ({
    parent: resolve(specialization.parent),
    children: specialization.children.map(resolve),
    disjointness: specialization.disjointness,
    completeness: specialization.completeness,
    notes: specialization.notes,
  }));
  for (const specialization of specializations) {
    for (const childId of specialization.children) {
      const child = entities.find((entity) => entity.id === childId);
      if (child) child.isSpecializationOf = specialization.parent;
    }
  }

  return assertSchemaModel({
    version: 1,
    id: `schema-${stableHash(JSON.stringify(design))}`,
    name: design.title,
    entities,
    relationships,
    specializations,
    subjectAreas: [],
    notes: [...design.designNotes, ...design.openQuestions.map((question) => `Open question: ${question}`)],
  });
}

// ---------------------------------------------------------------------------
// SchemaModel -> EER design (feeds the relational stage from an existing model)
// ---------------------------------------------------------------------------

function modelAttributeToEer(attribute: Attribute): EerAttribute {
  return {
    name: attribute.name,
    dataType: attribute.dataType,
    kind: attribute.kind,
    isKey: attribute.isPK,
    isUnique: attribute.isUnique,
    isNullable: attribute.isNullable,
    children: (attribute.children ?? []).map(modelAttributeToEer),
    derivationFormula: attribute.derivationFormula ?? '',
    enumValues: attribute.enumValues ?? [],
    notes: attribute.notes,
  };
}

export function schemaModelToEerDesign(model: SchemaModel, language: StageLanguage = 'en'): EerDesign {
  const nameById = new Map(model.entities.map((entity) => [entity.id, entity.name]));
  const openQuestions: string[] = [];
  const entities: EerEntity[] = model.entities.map((entity) => {
    const attributes = entity.attributes
      // Foreign keys are relationship artifacts, not conceptual attributes;
      // the relationship itself carries that information.
      .filter((attribute) => !(attribute.isFK && !attribute.isPK))
      .map(modelAttributeToEer);
    if (!attributes.some((attribute) => attribute.isKey)) {
      attributes.unshift({
        name: 'id', dataType: 'BIGINT', kind: 'simple', isKey: true, isUnique: true,
        isNullable: false, children: [], derivationFormula: '', enumValues: [],
        notes: 'Assumed surrogate key: the source model declared no primary key for this entity.',
      });
      openQuestions.push(`Entity ${entity.name} had no primary key; a surrogate "id" was assumed. Confirm the real identity rule.`);
    }
    let ownerEntity: string | undefined;
    if (entity.kind === 'weak') {
      const identifying = model.relationships.find((relationship) => relationship.identifying
        && (relationship.from === entity.id || relationship.to === entity.id));
      const ownerId = identifying ? (identifying.from === entity.id ? identifying.to : identifying.from) : undefined;
      ownerEntity = ownerId ? nameById.get(ownerId) : undefined;
      if (!ownerEntity) openQuestions.push(`Weak entity ${entity.name} has no identifying owner relationship in the source model.`);
    }
    return {
      name: entity.name,
      kind: entity.kind,
      ...(ownerEntity ? { ownerEntity } : {}),
      attributes,
      notes: entity.notes,
    };
  });

  return {
    title: model.name,
    language,
    entities,
    relationships: model.relationships
      .filter((relationship) => nameById.has(relationship.from) && nameById.has(relationship.to))
      .map((relationship) => ({
        name: relationship.label || 'related to',
        participants: [
          { entity: nameById.get(relationship.from)!, cardinality: relationship.fromCardinality, participation: 'partial' as const, role: '' },
          { entity: nameById.get(relationship.to)!, cardinality: relationship.toCardinality, participation: relationship.participation, role: '' },
        ],
        identifying: relationship.identifying,
        attributes: relationship.attributes.map(modelAttributeToEer),
        onDelete: relationship.onDelete,
        onUpdate: relationship.onUpdate,
        notes: relationship.notes,
      })),
    specializations: model.specializations
      .filter((specialization) => nameById.has(specialization.parent))
      .map((specialization) => ({
        parent: nameById.get(specialization.parent)!,
        children: specialization.children.map((child) => nameById.get(child)).filter((child): child is string => Boolean(child)),
        disjointness: specialization.disjointness,
        completeness: specialization.completeness,
        notes: specialization.notes,
      }))
      .filter((specialization) => specialization.children.length > 0),
    designNotes: [...model.notes],
    openQuestions,
  };
}

// ---------------------------------------------------------------------------
// EER design -> Relational design (deterministic conversion with rationale)
// ---------------------------------------------------------------------------

interface TableDraft {
  table: RelationalTable;
  entity: EerEntity;
}

function decisionText(language: StageLanguage, en: string, ar: string): string {
  return language === 'ar' ? ar : en;
}

function flattenAttribute(
  attribute: EerAttribute,
  ownerName: string,
  language: StageLanguage,
  decisions: ConversionDecision[],
): RelationalColumn[] {
  if (attribute.kind === 'derived') {
    decisions.push({
      subject: `${ownerName}.${attribute.name}`,
      rule: 'derived-virtual',
      decision: decisionText(language,
        `Keep ${attribute.name} as a virtual (computed) column: ${attribute.derivationFormula}.`,
        `الإبقاء على ${attribute.name} عمودًا افتراضيًا محسوبًا: ${attribute.derivationFormula}.`),
      rationale: decisionText(language,
        'Storing a derived value risks stale data; compute it on read unless a measured performance need appears.',
        'تخزين قيمة مشتقة يعرّضها للقدم؛ تُحسب عند القراءة ما لم توجد حاجة أداء مقاسة.'),
    });
    return [{
      name: snakeCase(attribute.name), dataType: attribute.dataType, isPrimaryKey: false,
      isForeignKey: false, references: '', isUnique: false, isNullable: true,
      storage: 'virtual', derivationFormula: attribute.derivationFormula,
      origin: `${ownerName}.${attribute.name} (derived)`, notes: attribute.notes,
    }];
  }
  if (attribute.kind === 'composite') {
    const columns = attribute.children.flatMap((child) => flattenAttribute(
      { ...child, name: child.name.startsWith(`${attribute.name}_`) ? child.name : `${attribute.name}_${child.name}` },
      ownerName, language, decisions,
    ));
    decisions.push({
      subject: `${ownerName}.${attribute.name}`,
      rule: 'composite-flatten',
      decision: decisionText(language,
        `Flatten composite ${attribute.name} into ${columns.map((column) => column.name).join(', ')}.`,
        `تسطيح الخاصية المركبة ${attribute.name} إلى ${columns.map((column) => column.name).join('، ')}.`),
      rationale: decisionText(language,
        'A composite attribute has no identity of its own, so its components become prefixed columns of the same table (1NF).',
        'الخاصية المركبة لا هوية مستقلة لها، فتصبح مكوّناتها أعمدة مسبوقة باسمها في نفس الجدول (1NF).'),
    });
    return columns;
  }
  return [{
    name: snakeCase(attribute.name),
    dataType: attribute.enumValues.length ? 'VARCHAR' : attribute.dataType,
    isPrimaryKey: attribute.isKey,
    isForeignKey: false,
    references: '',
    isUnique: attribute.isUnique || attribute.isKey,
    isNullable: attribute.isKey ? false : attribute.isNullable,
    storage: 'stored',
    derivationFormula: '',
    origin: `${ownerName}.${attribute.name}`,
    notes: [attribute.notes, attribute.enumValues.length ? `Allowed values: ${attribute.enumValues.join(', ')}.` : '']
      .filter(Boolean).join(' '),
  }];
}

function foreignKeyColumnName(referencedTable: string, referencedColumn: string, role?: string): string {
  if (role) return snakeCase(`${role}_${referencedColumn === 'id' ? 'id' : referencedColumn}`);
  const singular = singularize(referencedTable);
  return referencedColumn.startsWith(`${singular}_`) ? referencedColumn : `${singular}_${referencedColumn}`;
}

function addColumn(table: RelationalTable, column: RelationalColumn): RelationalColumn {
  const existing = table.columns.find((candidate) => candidate.name.toLowerCase() === column.name.toLowerCase());
  if (existing) {
    // Same column arriving from two paths (e.g. weak owner + relationship):
    // merge flags instead of duplicating.
    existing.isPrimaryKey = existing.isPrimaryKey || column.isPrimaryKey;
    existing.isForeignKey = existing.isForeignKey || column.isForeignKey;
    existing.isUnique = existing.isUnique || column.isUnique;
    existing.isNullable = existing.isNullable && column.isNullable;
    if (!existing.references) existing.references = column.references;
    return existing;
  }
  table.columns.push(column);
  return column;
}

function finalizePrimaryKey(table: RelationalTable): void {
  table.primaryKey = table.columns.filter((column) => column.isPrimaryKey).map((column) => column.name);
}

/**
 * Convert an EER design to a relational design using the standard textbook
 * rules, recording a bilingual rationale for every non-trivial decision.
 * This is the local (no-AI) conversion and also the reference the AI stage
 * is prompted to follow.
 */
export function convertEerToRelational(design: EerDesign): RelationalDesign {
  const language = design.language;
  const decisions: ConversionDecision[] = [];
  const warnings: string[] = [];
  const drafts = new Map<string, TableDraft>();
  const extraTables: RelationalTable[] = [];

  const tableNameFor = (entityName: string) => pluralize(snakeCase(singularize(entityName)));

  // Pass 1: one table per entity, multivalued attributes split out.
  for (const entity of design.entities) {
    const table: RelationalTable = {
      name: tableNameFor(entity.name),
      source: entity.name,
      columns: [],
      primaryKey: [],
      decision: '',
    };
    const multivalued: EerAttribute[] = [];
    for (const attribute of entity.attributes) {
      if (attribute.kind === 'multivalued') multivalued.push(attribute);
      else for (const column of flattenAttribute(attribute, entity.name, language, decisions)) addColumn(table, column);
    }
    drafts.set(entity.name.toLowerCase(), { table, entity });

    const rule = entity.kind === 'weak' ? 'weak-entity' : entity.kind === 'associative' ? 'associative-entity' : 'strong-entity';
    decisions.push({
      subject: table.name,
      rule,
      decision: decisionText(language,
        `Entity ${entity.name} becomes table ${table.name}.`,
        `الكيان ${entity.name} يصبح الجدول ${table.name}.`),
      rationale: decisionText(language,
        entity.kind === 'weak'
          ? 'A weak entity gets its own table; its key combines the owner key with its partial key.'
          : 'Each entity with its own identity maps to one relation keyed by its key attributes.',
        entity.kind === 'weak'
          ? 'الكيان الضعيف له جدول مستقل؛ ومفتاحه يجمع مفتاح المالك مع مفتاحه الجزئي.'
          : 'كل كيان له هوية مستقلة يقابل علاقة واحدة مفتاحها خصائصه المفتاحية.'),
    });

    for (const attribute of multivalued) {
      const childName = `${singularize(table.name)}_${pluralize(snakeCase(singularize(attribute.name)))}`;
      const child: RelationalTable = {
        name: childName,
        source: `${entity.name}.${attribute.name}`,
        columns: [],
        primaryKey: [],
        decision: decisionText(language,
          `Multivalued attribute ${entity.name}.${attribute.name} normalized into its own table.`,
          `تطبيع الخاصية متعددة القيم ${entity.name}.${attribute.name} في جدول مستقل.`),
      };
      // Owner key columns first (filled after weak/specialization keys settle
      // is unnecessary: entity key columns are already in the parent table).
      for (const keyColumn of table.columns.filter((column) => column.isPrimaryKey)) {
        addColumn(child, {
          name: foreignKeyColumnName(table.name, keyColumn.name),
          dataType: keyColumn.dataType, isPrimaryKey: true, isForeignKey: true,
          references: `${table.name}.${keyColumn.name}`, isUnique: false, isNullable: false,
          storage: 'stored', derivationFormula: '', origin: `${entity.name} key`, notes: '',
        });
      }
      const valueAttributes = attribute.children.length
        ? attribute.children
        : [{ ...attribute, kind: 'simple' as const, name: singularize(attribute.name), isKey: true, children: [] }];
      for (const value of valueAttributes) {
        for (const column of flattenAttribute({ ...value, isKey: true }, `${entity.name}.${attribute.name}`, language, decisions)) {
          addColumn(child, { ...column, isPrimaryKey: true, isNullable: false });
        }
      }
      finalizePrimaryKey(child);
      extraTables.push(child);
      decisions.push({
        subject: childName,
        rule: 'multivalued-attribute',
        decision: decisionText(language,
          `${entity.name}.${attribute.name} becomes table ${childName} keyed by the owner key plus the value.`,
          `${entity.name}.${attribute.name} تصبح الجدول ${childName} بمفتاح يجمع مفتاح المالك والقيمة.`),
        rationale: decisionText(language,
          'A multivalued attribute violates 1NF inside the owner table; a child relation keeps each value atomic and queryable.',
          'الخاصية متعددة القيم تكسر 1NF داخل جدول المالك؛ والجدول الفرعي يجعل كل قيمة ذرية وقابلة للاستعلام.'),
      });
    }
  }

  const draftFor = (entityName: string): TableDraft => {
    const draft = drafts.get(entityName.toLowerCase());
    if (!draft) throw new Error(`EER design references unknown entity "${entityName}".`);
    return draft;
  };

  const addForeignKey = (
    target: RelationalTable,
    referenced: RelationalTable,
    options: { asPrimaryKey?: boolean; unique?: boolean; nullable?: boolean; role?: string; origin: string; onDelete: string },
  ): RelationalColumn[] => {
    const added: RelationalColumn[] = [];
    for (const keyColumn of referenced.columns.filter((column) => column.isPrimaryKey)) {
      const column = addColumn(target, {
        name: foreignKeyColumnName(referenced.name, keyColumn.name, options.role),
        dataType: keyColumn.dataType,
        isPrimaryKey: Boolean(options.asPrimaryKey),
        isForeignKey: true,
        references: `${referenced.name}.${keyColumn.name}`,
        isUnique: Boolean(options.unique),
        isNullable: options.asPrimaryKey ? false : Boolean(options.nullable),
        storage: 'stored',
        derivationFormula: '',
        origin: options.origin,
        notes: `ON DELETE ${options.onDelete}.`,
      });
      added.push(column);
    }
    return added;
  };

  // Pass 2: weak entities inherit the owner key into their primary key.
  for (const entity of design.entities) {
    if (entity.kind !== 'weak' || !entity.ownerEntity) continue;
    const draft = draftFor(entity.name);
    const owner = draftFor(entity.ownerEntity);
    addForeignKey(draft.table, owner.table, {
      asPrimaryKey: true, origin: `${entity.ownerEntity} (owner)`, onDelete: 'CASCADE',
    });
    decisions.push({
      subject: draft.table.name,
      rule: 'weak-entity',
      decision: decisionText(language,
        `Primary key of ${draft.table.name} = owner key from ${owner.table.name} + partial key (${entity.attributes.filter((a) => a.isKey).map((a) => a.name).join(', ')}).`,
        `المفتاح الأساسي لـ ${draft.table.name} = مفتاح المالك من ${owner.table.name} + المفتاح الجزئي (${entity.attributes.filter((a) => a.isKey).map((a) => a.name).join('، ')}).`),
      rationale: decisionText(language,
        'A weak entity is only identifiable within its owner, so the owner key is part of its primary key and deletes cascade from the owner.',
        'الكيان الضعيف لا يُعرَّف إلا داخل مالكه، لذا مفتاح المالك جزء من مفتاحه الأساسي والحذف يتسلسل من المالك.'),
    });
  }

  // Pass 3: specialization -> class-table inheritance.
  for (const specialization of design.specializations) {
    const parent = draftFor(specialization.parent);
    for (const childName of specialization.children) {
      const child = draftFor(childName);
      const parentKeys = parent.table.columns.filter((column) => column.isPrimaryKey);
      const childKeyNames = new Set(child.table.columns.filter((column) => column.isPrimaryKey).map((column) => column.name));
      const sameKeyShape = parentKeys.length === childKeyNames.size
        && parentKeys.every((column) => childKeyNames.has(column.name));
      if (sameKeyShape) {
        for (const column of child.table.columns.filter((candidate) => candidate.isPrimaryKey)) {
          column.isForeignKey = true;
          column.references = `${parent.table.name}.${column.name}`;
          column.origin = `${specialization.parent} key (specialization)`;
          column.notes = [column.notes, 'ON DELETE CASCADE.'].filter(Boolean).join(' ');
        }
      } else {
        for (const column of child.table.columns) if (column.isPrimaryKey) { column.isPrimaryKey = false; column.isUnique = true; }
        addForeignKey(child.table, parent.table, {
          asPrimaryKey: true, origin: `${specialization.parent} (specialization)`, onDelete: 'CASCADE',
        });
      }
      decisions.push({
        subject: child.table.name,
        rule: 'specialization-class-table',
        decision: decisionText(language,
          `${childName} keeps its own table; its primary key is also a foreign key to ${parent.table.name} (class-table inheritance).`,
          `${childName} يحتفظ بجدوله؛ ومفتاحه الأساسي مفتاح أجنبي أيضًا إلى ${parent.table.name} (وراثة جدول لكل صنف).`),
        rationale: decisionText(language,
          `Specialization is ${specialization.disjointness}/${specialization.completeness}; class-table avoids nullable subtype columns and keeps subtype constraints enforceable. Single-table would be cheaper to query but mixes subtype attributes.`,
          `التخصص ${specialization.disjointness === 'disjoint' ? 'منفصل' : 'متداخل'}/${specialization.completeness === 'total' ? 'كلي' : 'جزئي'}؛ وجدول لكل صنف يتجنب أعمدة فرعية قابلة للفراغ ويبقي قيود الأنواع الفرعية قابلة للفرض. الجدول الواحد أرخص في الاستعلام لكنه يخلط خصائص الأنواع الفرعية.`),
      });
    }
  }

  // Pass 4: relationships.
  const isMany = (cardinality: string) => cardinality.includes('N');
  for (const relationship of design.relationships) {
    const participants = relationship.participants;
    const identifyingWeak = relationship.identifying
      && participants.some((participant) => draftFor(participant.entity).entity.kind === 'weak');
    if (identifyingWeak) continue; // handled in pass 2

    if (participants.length > 2) {
      const junctionName = pluralize(snakeCase(relationship.name)) === snakeCase(relationship.name)
        ? `${snakeCase(relationship.name)}_links`
        : pluralize(snakeCase(relationship.name));
      const junction: RelationalTable = {
        name: junctionName, source: relationship.name, columns: [], primaryKey: [],
        decision: decisionText(language,
          `Degree-${participants.length} relationship ${relationship.name} becomes associative table ${junctionName}.`,
          `العلاقة ${relationship.name} من الدرجة ${participants.length} تصبح الجدول الترابطي ${junctionName}.`),
      };
      for (const participant of participants) {
        addForeignKey(junction, draftFor(participant.entity).table, {
          asPrimaryKey: true, role: participant.role || undefined,
          origin: relationship.name, onDelete: 'CASCADE',
        });
      }
      for (const attribute of relationship.attributes) {
        for (const column of flattenAttribute(attribute, relationship.name, language, decisions)) addColumn(junction, column);
      }
      finalizePrimaryKey(junction);
      extraTables.push(junction);
      decisions.push({
        subject: junctionName, rule: 'many-to-many-junction',
        decision: junction.decision,
        rationale: decisionText(language,
          'A relationship of degree > 2 cannot be a single foreign key; it is reified as a table keyed by all participants.',
          'علاقة درجتها أكبر من 2 لا يمكن تمثيلها بمفتاح أجنبي واحد؛ فتتحول إلى جدول مفتاحه كل المشاركين.'),
      });
      continue;
    }

    const [first, second] = participants as [typeof participants[0], typeof participants[0]];
    const firstDraft = draftFor(first.entity);
    const secondDraft = draftFor(second.entity);
    const recursive = first.entity.toLowerCase() === second.entity.toLowerCase();

    if (isMany(first.cardinality) && isMany(second.cardinality)) {
      const base = snakeCase(relationship.name);
      const junctionName = base && !['related_to', 'has', 'link'].includes(base)
        ? pluralize(singularize(base))
        : `${singularize(firstDraft.table.name)}_${secondDraft.table.name}`;
      const junction: RelationalTable = {
        name: junctionName, source: relationship.name, columns: [], primaryKey: [],
        decision: decisionText(language,
          `M:N relationship ${relationship.name} becomes junction table ${junctionName}.`,
          `العلاقة M:N ${relationship.name} تصبح الجدول الوسيط ${junctionName}.`),
      };
      addForeignKey(junction, firstDraft.table, {
        asPrimaryKey: true, role: recursive ? first.role : undefined, origin: relationship.name, onDelete: 'CASCADE',
      });
      addForeignKey(junction, secondDraft.table, {
        asPrimaryKey: true, role: recursive ? second.role : undefined, origin: relationship.name, onDelete: 'CASCADE',
      });
      for (const attribute of relationship.attributes) {
        for (const column of flattenAttribute(attribute, relationship.name, language, decisions)) addColumn(junction, column);
      }
      finalizePrimaryKey(junction);
      extraTables.push(junction);
      decisions.push({
        subject: junctionName, rule: 'many-to-many-junction',
        decision: junction.decision,
        rationale: decisionText(language,
          `Neither side can hold the foreign key without repeating groups; the junction key is the pair of endpoint keys${relationship.attributes.length ? ' and relationship attributes live on the junction' : ''}.`,
          `لا يمكن لأي طرف حمل المفتاح الأجنبي دون مجموعات مكررة؛ ومفتاح الجدول الوسيط هو زوج مفتاحي الطرفين${relationship.attributes.length ? ' وخصائص العلاقة تسكن الجدول الوسيط' : ''}.`),
      });
      continue;
    }

    if (!isMany(first.cardinality) && !isMany(second.cardinality)) {
      // 1:1 — foreign key on the total-participation side (else the second).
      const holder = first.participation === 'total' && second.participation !== 'total' ? first : second;
      const referenced = holder === first ? second : first;
      const holderDraft = draftFor(holder.entity);
      const referencedDraft = draftFor(referenced.entity);
      const nullable = holder.participation !== 'total' || referenced.cardinality === '0..1';
      addForeignKey(holderDraft.table, referencedDraft.table, {
        unique: true, nullable, role: recursive ? referenced.role : undefined,
        origin: relationship.name, onDelete: nullable ? 'SET NULL' : relationship.onDelete,
      });
      for (const attribute of relationship.attributes) {
        for (const column of flattenAttribute(attribute, relationship.name, language, decisions)) addColumn(holderDraft.table, column);
      }
      decisions.push({
        subject: holderDraft.table.name, rule: recursive ? 'recursive-fk' : 'one-to-one-fk',
        decision: decisionText(language,
          `1:1 relationship ${relationship.name}: unique foreign key placed in ${holderDraft.table.name} referencing ${referencedDraft.table.name}.`,
          `العلاقة 1:1 ${relationship.name}: مفتاح أجنبي فريد في ${holderDraft.table.name} يشير إلى ${referencedDraft.table.name}.`),
        rationale: decisionText(language,
          `The foreign key goes on the ${holder.participation === 'total' ? 'total-participation' : 'chosen'} side so it can be ${nullable ? 'nullable only where participation allows' : 'NOT NULL'}; UNIQUE enforces the 1:1 bound.`,
          `يوضع المفتاح الأجنبي في طرف ${holder.participation === 'total' ? 'المشاركة الكلية' : 'المختار'} ليكون ${nullable ? 'قابلًا للفراغ حيث تسمح المشاركة فقط' : 'NOT NULL'}؛ وقيد UNIQUE يفرض حد 1:1.`),
      });
      continue;
    }

    // 1:N — foreign key on the many side.
    const manySide = isMany(first.cardinality) ? first : second;
    const oneSide = manySide === first ? second : first;
    const manyDraft = draftFor(manySide.entity);
    const oneDraft = draftFor(oneSide.entity);
    const nullable = manySide.participation !== 'total' || oneSide.cardinality === '0..1';
    addForeignKey(manyDraft.table, oneDraft.table, {
      asPrimaryKey: relationship.identifying,
      nullable, role: recursive ? oneSide.role : undefined,
      origin: relationship.name, onDelete: nullable ? 'SET NULL' : relationship.onDelete,
    });
    for (const attribute of relationship.attributes) {
      for (const column of flattenAttribute(attribute, relationship.name, language, decisions)) addColumn(manyDraft.table, column);
    }
    decisions.push({
      subject: manyDraft.table.name, rule: recursive ? 'recursive-fk' : 'one-to-many-fk',
      decision: decisionText(language,
        `1:N relationship ${relationship.name}: foreign key in ${manyDraft.table.name} referencing ${oneDraft.table.name}${relationship.identifying ? ', as part of its primary key (identifying)' : ''}.`,
        `العلاقة 1:N ${relationship.name}: مفتاح أجنبي في ${manyDraft.table.name} يشير إلى ${oneDraft.table.name}${relationship.identifying ? '، كجزء من مفتاحه الأساسي (علاقة مُعرِّفة)' : ''}.`),
      rationale: decisionText(language,
        `${manySide.entity} participation is ${manySide.participation}, so the foreign key is ${nullable ? 'nullable' : 'NOT NULL'}; placing it on the many side avoids repeating groups on the one side.`,
        `مشاركة ${manySide.entity} ${manySide.participation === 'total' ? 'كلية' : 'جزئية'}، لذا المفتاح الأجنبي ${nullable ? 'قابل للفراغ' : 'NOT NULL'}؛ ووضعه في طرف الكثير يتجنب المجموعات المكررة في طرف الواحد.`),
    });
  }

  const tables = [...[...drafts.values()].map((draft) => draft.table), ...extraTables];
  for (const table of tables) {
    finalizePrimaryKey(table);
    if (!table.decision) {
      table.decision = decisions.find((item) => item.subject === table.name)?.decision ?? '';
    }
    if (table.primaryKey.length === 0) {
      warnings.push(decisionText(language,
        `Table ${table.name} ended up without a primary key; review its entity key.`,
        `الجدول ${table.name} انتهى بلا مفتاح أساسي؛ راجع مفتاح كيانه.`));
    }
  }

  return {
    title: design.title,
    language,
    tables,
    decisions,
    warnings: [...warnings, ...design.openQuestions],
  };
}

// ---------------------------------------------------------------------------
// Relational design -> SchemaModel (physical view for the canvas)
// ---------------------------------------------------------------------------

export function relationalDesignToSchemaModel(design: RelationalDesign): SchemaModel {
  const entityIds = new Set<string>();
  const idByTable = new Map<string, string>();
  for (const table of design.tables) idByTable.set(table.name.toLowerCase(), uniqueId(slugify(table.name), entityIds));

  const attributeIdByTableColumn = new Map<string, string>();
  const entities: Entity[] = design.tables.map((table) => {
    const entityId = idByTable.get(table.name.toLowerCase())!;
    const attributeIds = new Set<string>();
    const attributes: Attribute[] = table.columns.map((column) => {
      const id = uniqueId(`${entityId}.${slugify(column.name)}`, attributeIds);
      attributeIdByTableColumn.set(`${table.name.toLowerCase()}.${column.name.toLowerCase()}`, id);
      return {
        id,
        name: column.name,
        dataType: column.dataType,
        isPK: column.isPrimaryKey,
        isFK: column.isForeignKey,
        isUnique: column.isUnique,
        isNullable: column.isNullable,
        ...(column.isForeignKey ? { isIndexed: true } : {}),
        kind: column.storage === 'virtual' ? 'derived' as const : 'simple' as const,
        ...(column.storage === 'virtual' ? { isStored: false, derivationFormula: column.derivationFormula } : {}),
        notes: [column.notes, column.origin ? `Origin: ${column.origin}.` : ''].filter(Boolean).join(' '),
      };
    });
    const pkColumns = table.columns.filter((column) => column.isPrimaryKey);
    const isJunction = pkColumns.length >= 2 && pkColumns.every((column) => column.isForeignKey);
    return {
      id: entityId,
      name: table.name,
      kind: isJunction ? 'associative' as const : 'strong' as const,
      attributes,
      notes: table.decision,
    };
  });

  // Second pass: wire foreign-key references now that every attribute id exists.
  for (const table of design.tables) {
    const entity = entities.find((candidate) => candidate.id === idByTable.get(table.name.toLowerCase()))!;
    for (const column of table.columns) {
      if (!column.isForeignKey) continue;
      const [refTable, refColumn] = column.references.split('.');
      const targetEntityId = refTable ? idByTable.get(refTable.toLowerCase()) : undefined;
      const targetAttributeId = refTable && refColumn
        ? attributeIdByTableColumn.get(`${refTable.toLowerCase()}.${refColumn.toLowerCase()}`)
        : undefined;
      const attribute = entity.attributes.find((candidate) => candidate.name === column.name);
      if (attribute && targetEntityId && targetAttributeId) {
        attribute.foreignKeyRef = { entityId: targetEntityId, attributeId: targetAttributeId };
      } else if (attribute) {
        // SchemaModel integrity requires every FK to resolve; demote an
        // unresolvable reference to a plain column and say so in notes.
        attribute.isFK = false;
        attribute.notes = [attribute.notes, `Unresolved reference ${column.references}; kept as a plain column.`].filter(Boolean).join(' ');
      }
    }
  }

  const relationshipIds = new Set<string>();
  const relationships: Relationship[] = [];
  for (const table of design.tables) {
    for (const column of table.columns) {
      if (!column.isForeignKey) continue;
      const [refTable] = column.references.split('.');
      const fromId = refTable ? idByTable.get(refTable.toLowerCase()) : undefined;
      const toId = idByTable.get(table.name.toLowerCase())!;
      if (!fromId) continue;
      relationships.push({
        id: uniqueId(slugify(`${fromId}-${toId}-${column.name}`), relationshipIds),
        from: fromId,
        to: toId,
        fromCardinality: column.isNullable ? '0..1' : '1',
        toCardinality: column.isUnique && !column.isPrimaryKey ? '0..1' : '0..N',
        identifying: column.isPrimaryKey,
        participation: column.isNullable ? 'partial' : 'total',
        label: column.name.replace(/_id$/, ''),
        attributes: [],
        onDelete: /ON DELETE CASCADE/i.test(column.notes) ? 'CASCADE'
          : /ON DELETE SET NULL/i.test(column.notes) ? 'SET NULL'
            : /ON DELETE RESTRICT/i.test(column.notes) ? 'RESTRICT' : 'NO ACTION',
        onUpdate: 'CASCADE',
        notes: column.origin ? `Foreign key from ${column.origin}.` : '',
      });
    }
  }

  return assertSchemaModel({
    version: 1,
    id: `schema-${stableHash(JSON.stringify(design))}`,
    name: design.title,
    entities,
    relationships,
    specializations: [],
    subjectAreas: [],
    notes: design.warnings,
  });
}

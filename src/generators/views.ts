/**
 * Three logical views derived from the schema relationships:
 *  1. overview  — main join (fact table joined to its parents)
 *  2. summary   — aggregate roll-up per parent / category
 *  3. details   — detailed join with (almost) all columns
 * Small schemas degrade gracefully (single-table views); an empty schema
 * yields no views instead of invalid SQL.
 */
import type { SchemaModel } from '../model/types';
import {
  categoricalColumn,
  displayColumn,
  factTable,
  foreignKeyEdges,
  limitIdentifier,
  measureColumn,
  parentTable,
  physicalSchemaOf,
  primaryKeyColumns,
  quoteIdent,
  usableTables,
  type ForeignKeyEdge,
  type PhysicalTable,
} from './schemaGraph';

export type GeneratedViewKind = 'overview-join' | 'aggregate-summary' | 'detailed-join';

export interface GeneratedView {
  name: string;
  kind: GeneratedViewKind;
  titleAr: string;
  titleEn: string;
  descriptionAr: string;
  descriptionEn: string;
  /** Tables the view reads from. */
  tables: string[];
  /** Output column aliases, in order. */
  columns: string[];
  /** Full CREATE OR REPLACE VIEW statement (no header comment). */
  sql: string;
}

function aliasFor(index: number): string {
  return `t${index}`;
}

interface JoinSpec {
  base: PhysicalTable;
  joins: Array<{ edge: ForeignKeyEdge; alias: string; parentAlias: string }>;
  aliasOf: Map<string, string>;
}

function joinSpec(base: PhysicalTable, edges: ForeignKeyEdge[], maxJoins = 4): JoinSpec {
  const aliasOf = new Map<string, string>([[base.id, aliasFor(0)]]);
  const joins: JoinSpec['joins'] = [];
  const seenParents = new Set<string>();
  for (const edge of edges.filter((e) => e.child.id === base.id && e.parent.id !== base.id)) {
    if (joins.length >= maxJoins) break;
    if (seenParents.has(edge.parent.id)) continue;
    seenParents.add(edge.parent.id);
    const alias = aliasFor(joins.length + 1);
    aliasOf.set(edge.parent.id, alias);
    joins.push({ edge, alias, parentAlias: alias });
  }
  return { base, joins, aliasOf };
}

function fromClause(spec: JoinSpec): string {
  const lines = [`FROM ${quoteIdent(spec.base.name)} AS ${aliasFor(0)}`];
  for (const join of spec.joins) {
    lines.push(
      `LEFT JOIN ${quoteIdent(join.edge.parent.name)} AS ${join.alias}` +
        ` ON ${aliasFor(0)}.${quoteIdent(join.edge.childColumn)} = ${join.alias}.${quoteIdent(join.edge.parentColumn)}`,
    );
  }
  return lines.join('\n');
}

function selectItem(alias: string, column: string, outputAlias: string): string {
  return `${alias}.${quoteIdent(column)} AS ${quoteIdent(outputAlias)}`;
}

function uniqueAliases(items: Array<{ alias: string; column: string; output: string }>): typeof items {
  const used = new Set<string>();
  return items.map((item) => {
    let output = item.output;
    let suffix = 2;
    while (used.has(output)) output = `${item.output}_${suffix++}`;
    used.add(output);
    return { ...item, output };
  });
}

function overviewView(tables: PhysicalTable[], edges: ForeignKeyEdge[]): GeneratedView {
  const base = factTable(tables)!;
  const spec = joinSpec(base, edges);
  const items: Array<{ alias: string; column: string; output: string }> = [];
  for (const pk of primaryKeyColumns(base)) {
    items.push({ alias: aliasFor(0), column: pk.name, output: `${base.name}_${pk.name}` });
  }
  const baseDisplay = displayColumn(base);
  if (baseDisplay && !baseDisplay.isPK) {
    items.push({ alias: aliasFor(0), column: baseDisplay.name, output: `${base.name}_${baseDisplay.name}` });
  }
  for (const join of spec.joins) {
    const display = displayColumn(join.edge.parent);
    if (display) {
      items.push({ alias: join.alias, column: display.name, output: `${join.edge.parent.name}_${display.name}` });
    }
  }
  const measure = measureColumn(base);
  if (measure) items.push({ alias: aliasFor(0), column: measure.name, output: measure.name });
  if (items.length === 0) {
    for (const column of base.columns.slice(0, 5)) {
      items.push({ alias: aliasFor(0), column: column.name, output: column.name });
    }
  }
  const selected = uniqueAliases(items);
  const name = limitIdentifier(`vw_${base.name}_overview`);
  const sql =
    `CREATE OR REPLACE VIEW ${quoteIdent(name)} AS\n` +
    `SELECT ${selected.map((i) => selectItem(i.alias, i.column, i.output)).join(',\n       ')}\n` +
    `${fromClause(spec)};`;
  return {
    name,
    kind: 'overview-join',
    titleAr: `عرض عام: ${base.name} مع الجداول المرتبطة`,
    titleEn: `Overview: ${base.name} joined with related tables`,
    descriptionAr: spec.joins.length
      ? `يجمع جدول ${base.name} مع ${spec.joins.map((j) => j.edge.parent.name).join(' و')} لإظهار الأسماء بدل المفاتيح فقط.`
      : `يعرض الأعمدة الأساسية من جدول ${base.name}.`,
    descriptionEn: spec.joins.length
      ? `Joins ${base.name} with ${spec.joins.map((j) => j.edge.parent.name).join(', ')} so names appear instead of bare keys.`
      : `Shows the key columns of ${base.name}.`,
    tables: [base.name, ...spec.joins.map((j) => j.edge.parent.name)],
    columns: selected.map((i) => i.output),
    sql,
  };
}

function summaryView(tables: PhysicalTable[], edges: ForeignKeyEdge[]): GeneratedView {
  const parent = parentTable(tables, edges);
  if (parent) {
    const childEdge = edges.find((e) => e.parent.id === parent.id && e.child.id !== parent.id)!;
    const child = childEdge.child;
    const display = displayColumn(parent) ?? primaryKeyColumns(parent)[0] ?? parent.columns[0]!;
    const measure = measureColumn(child);
    const aggregates = [`COUNT(${aliasFor(1)}.${quoteIdent(childEdge.childColumn)}) AS ${quoteIdent(`${child.name}_count`)}`];
    const columns = [`${parent.name}_${display.name}`, `${child.name}_count`];
    if (measure) {
      aggregates.push(
        `ROUND(AVG(${aliasFor(1)}.${quoteIdent(measure.name)}), 2) AS ${quoteIdent(`avg_${measure.name}`)}`,
        `ROUND(SUM(${aliasFor(1)}.${quoteIdent(measure.name)}), 2) AS ${quoteIdent(`total_${measure.name}`)}`,
      );
      columns.push(`avg_${measure.name}`, `total_${measure.name}`);
    }
    const name = limitIdentifier(`vw_${parent.name}_summary`);
    const sql =
      `CREATE OR REPLACE VIEW ${quoteIdent(name)} AS\n` +
      `SELECT ${aliasFor(0)}.${quoteIdent(display.name)} AS ${quoteIdent(columns[0]!)},\n       ${aggregates.join(',\n       ')}\n` +
      `FROM ${quoteIdent(parent.name)} AS ${aliasFor(0)}\n` +
      `LEFT JOIN ${quoteIdent(child.name)} AS ${aliasFor(1)} ON ${aliasFor(1)}.${quoteIdent(childEdge.childColumn)} = ${aliasFor(0)}.${quoteIdent(childEdge.parentColumn)}\n` +
      `GROUP BY ${aliasFor(0)}.${quoteIdent(display.name)};`;
    return {
      name,
      kind: 'aggregate-summary',
      titleAr: `ملخص تجميعي لكل ${parent.name}`,
      titleEn: `Aggregate summary per ${parent.name}`,
      descriptionAr: `يعدّ سجلات ${child.name} المرتبطة بكل ${parent.name}${measure ? ` مع متوسط ومجموع ${measure.name}` : ''}.`,
      descriptionEn: `Counts related ${child.name} rows per ${parent.name}${measure ? ` with average/total ${measure.name}` : ''}.`,
      tables: [parent.name, child.name],
      columns,
      sql,
    };
  }
  // No relationships: summarise the biggest table by a categorical column.
  const base = factTable(tables)!;
  const group = categoricalColumn(base) ?? base.columns[0]!;
  const measure = measureColumn(base);
  const aggregates = [`COUNT(*) AS ${quoteIdent('record_count')}`];
  const columns = [group.name, 'record_count'];
  if (measure && measure.name !== group.name) {
    aggregates.push(`ROUND(AVG(${quoteIdent(measure.name)}), 2) AS ${quoteIdent(`avg_${measure.name}`)}`);
    columns.push(`avg_${measure.name}`);
  }
  const name = limitIdentifier(`vw_${base.name}_summary`);
  const sql =
    `CREATE OR REPLACE VIEW ${quoteIdent(name)} AS\n` +
    `SELECT ${quoteIdent(group.name)}, ${aggregates.join(', ')}\n` +
    `FROM ${quoteIdent(base.name)}\nGROUP BY ${quoteIdent(group.name)};`;
  return {
    name,
    kind: 'aggregate-summary',
    titleAr: `ملخص تجميعي لجدول ${base.name} حسب ${group.name}`,
    titleEn: `Aggregate summary of ${base.name} by ${group.name}`,
    descriptionAr: `يجمع سجلات ${base.name} حسب ${group.name} ويعدّها.`,
    descriptionEn: `Groups ${base.name} rows by ${group.name} and counts them.`,
    tables: [base.name],
    columns,
    sql,
  };
}

function detailsView(tables: PhysicalTable[], edges: ForeignKeyEdge[]): GeneratedView {
  const base = factTable(tables)!;
  const spec = joinSpec(base, edges, 6);
  const items: Array<{ alias: string; column: string; output: string }> = base.columns.map((column) => ({
    alias: aliasFor(0),
    column: column.name,
    output: column.name,
  }));
  for (const join of spec.joins) {
    for (const column of join.edge.parent.columns) {
      if (column.name === join.edge.parentColumn) continue;
      items.push({ alias: join.alias, column: column.name, output: `${join.edge.parent.name}_${column.name}` });
    }
  }
  const selected = uniqueAliases(items.slice(0, 40));
  const name = limitIdentifier(`vw_${base.name}_details`);
  const sql =
    `CREATE OR REPLACE VIEW ${quoteIdent(name)} AS\n` +
    `SELECT ${selected.map((i) => selectItem(i.alias, i.column, i.output)).join(',\n       ')}\n` +
    `${fromClause(spec)};`;
  return {
    name,
    kind: 'detailed-join',
    titleAr: `عرض تفصيلي كامل لجدول ${base.name}`,
    titleEn: `Detailed view of ${base.name}`,
    descriptionAr: `كل أعمدة ${base.name}${spec.joins.length ? ` مدمجة مع بيانات ${spec.joins.map((j) => j.edge.parent.name).join(' و')}` : ''} للتقارير التفصيلية.`,
    descriptionEn: `All ${base.name} columns${spec.joins.length ? ` merged with ${spec.joins.map((j) => j.edge.parent.name).join(', ')} data` : ''} for detailed reports.`,
    tables: [base.name, ...spec.joins.map((j) => j.edge.parent.name)],
    columns: selected.map((i) => i.output),
    sql,
  };
}

/** Generate the 3 logical views (fewer only for an empty schema). */
export function generateViews(model: SchemaModel): GeneratedView[] {
  const physical = physicalSchemaOf(model);
  const tables = usableTables(physical);
  if (tables.length === 0) return [];
  const edges = foreignKeyEdges(physical);
  const views = [overviewView(tables, edges), summaryView(tables, edges), detailsView(tables, edges)];
  // Guarantee unique view names even when overview/details share a base table.
  const used = new Set<string>();
  for (const view of views) {
    if (used.has(view.name)) {
      const renamed = limitIdentifier(`${view.name}_v2`);
      view.sql = view.sql.replace(quoteIdent(view.name), quoteIdent(renamed));
      view.name = renamed;
    }
    used.add(view.name);
  }
  return views;
}

/** views.sql content: bilingual comments + CREATE VIEW statements. */
export function generateViewsSql(model: SchemaModel, views: GeneratedView[] = generateViews(model)): string {
  if (views.length === 0) return '-- No views generated: the schema has no tables.\n';
  const blocks = views.map(
    (view) =>
      `-- ${view.titleAr}\n-- ${view.titleEn}\n-- ${view.descriptionAr}\n-- ${view.descriptionEn}\n${view.sql}`,
  );
  return `-- Logical views generated by ERDForge\n-- عروض منطقية مولّدة من العلاقات بين الجداول\n\n${blocks.join('\n\n')}\n`;
}

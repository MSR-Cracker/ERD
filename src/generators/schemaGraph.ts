/**
 * Shared physical-schema analysis for the generators: table ordering,
 * foreign-key edges and column heuristics (display / numeric / date /
 * categorical). Everything is derived from buildPhysicalSchema so the
 * generators agree with the existing DDL exporters on table/column names.
 */
import type { SchemaModel } from '../model/types';
import {
  buildPhysicalSchema,
  sqlIdentifier,
  type PhysicalColumn,
  type PhysicalSchema,
  type PhysicalTable,
} from '../exporters/physicalModel';

export type { PhysicalColumn, PhysicalSchema, PhysicalTable };

export interface ForeignKeyEdge {
  /** Child table (holds the FK column). */
  child: PhysicalTable;
  /** Parent table (referenced). */
  parent: PhysicalTable;
  childColumn: string;
  parentColumn: string;
  constraintName: string;
  onDelete: string;
  onUpdate: string;
}

export function physicalSchemaOf(model: SchemaModel): PhysicalSchema {
  return buildPhysicalSchema(model);
}

/** Tables that actually have exportable columns. */
export function usableTables(physical: PhysicalSchema): PhysicalTable[] {
  return physical.tables.filter((table) => table.columns.length > 0);
}

/**
 * Topological order: parents before children (safe INSERT / CREATE order).
 * Self-references are ignored for ordering; cycles are broken by keeping
 * the original declaration order for the remaining tables and reported
 * through `cyclic` so callers can wrap SQL in FOREIGN_KEY_CHECKS toggles.
 */
export function orderTables(physical: PhysicalSchema): { ordered: PhysicalTable[]; cyclic: boolean } {
  const tables = usableTables(physical);
  const byId = new Map(tables.map((table) => [table.id, table]));
  const remaining = new Map(tables.map((table) => [table.id, table]));
  const ordered: PhysicalTable[] = [];
  let cyclic = false;
  while (remaining.size > 0) {
    const ready = [...remaining.values()].filter((table) =>
      table.foreignKeys.every(
        (fk) => fk.targetEntityId === table.id || !remaining.has(fk.targetEntityId) || !byId.has(fk.targetEntityId),
      ),
    );
    if (ready.length === 0) {
      cyclic = true;
      ordered.push(...remaining.values());
      break;
    }
    for (const table of ready) {
      ordered.push(table);
      remaining.delete(table.id);
    }
  }
  return { ordered, cyclic };
}

export function foreignKeyEdges(physical: PhysicalSchema): ForeignKeyEdge[] {
  const byId = new Map(physical.tables.map((table) => [table.id, table]));
  const edges: ForeignKeyEdge[] = [];
  for (const child of usableTables(physical)) {
    for (const fk of child.foreignKeys) {
      const parent = byId.get(fk.targetEntityId);
      if (!parent || parent.columns.length === 0) continue;
      fk.columns.forEach((childColumn, index) => {
        edges.push({
          child,
          parent,
          childColumn,
          parentColumn: fk.targetColumns[index] ?? fk.targetColumns[0] ?? 'id',
          constraintName: fk.name,
          onDelete: fk.onDelete,
          onUpdate: fk.onUpdate,
        });
      });
    }
  }
  return edges;
}

export function tableByName(physical: PhysicalSchema, name: string): PhysicalTable | undefined {
  return physical.tables.find((table) => table.name === name);
}

export function columnOf(table: PhysicalTable, name: string): PhysicalColumn | undefined {
  return table.columns.find((column) => column.name === name);
}

export function primaryKeyColumns(table: PhysicalTable): PhysicalColumn[] {
  return table.columns.filter((column) => column.isPK);
}

/* ------------------------------------------------------------------ */
/* Column type classification                                          */
/* ------------------------------------------------------------------ */

export type ColumnKind =
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'time'
  | 'text'
  | 'enum'
  | 'json'
  | 'blob'
  | 'uuid'
  | 'other';

export function columnKind(column: PhysicalColumn): ColumnKind {
  const type = column.dataType.trim().toUpperCase();
  if (column.enumValues?.length || type.startsWith('ENUM') || type.startsWith('SET')) return 'enum';
  if (/^(TINYINT\s*\(\s*1\s*\)|BOOLEAN|BOOL|BIT\b)/.test(type)) return 'boolean';
  if (/^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|SERIAL|BIGSERIAL|YEAR)/.test(type)) return 'integer';
  if (/^(DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|MONEY)/.test(type)) return 'decimal';
  if (/^DATETIME|^TIMESTAMP/.test(type)) return 'datetime';
  if (/^DATE\b/.test(type)) return 'date';
  if (/^TIME\b/.test(type)) return 'time';
  if (/^JSON/.test(type)) return 'json';
  if (/^(BLOB|BINARY|VARBINARY|BYTEA)/.test(type)) return 'blob';
  if (/^UUID/.test(type)) return 'uuid';
  if (/^(VARCHAR|CHAR|TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|CHARACTER|STRING)/.test(type) || type === '') return 'text';
  return 'other';
}

export function isNumericColumn(column: PhysicalColumn): boolean {
  const kind = columnKind(column);
  return kind === 'integer' || kind === 'decimal';
}

export function isDateColumn(column: PhysicalColumn): boolean {
  const kind = columnKind(column);
  return kind === 'date' || kind === 'datetime';
}

/** Values of an ENUM/SET type, from enumValues or parsed from the type text. */
export function enumValuesOf(column: PhysicalColumn): string[] {
  if (column.enumValues?.length) return [...column.enumValues];
  const match = column.dataType.match(/^(?:ENUM|SET)\s*\((.*)\)\s*$/i);
  if (!match) return [];
  const values: string[] = [];
  const pattern = /'((?:[^']|'')*)'/g;
  let found: RegExpExecArray | null;
  while ((found = pattern.exec(match[1]!)) !== null) values.push(found[1]!.replace(/''/g, "'"));
  return values;
}

/** VARCHAR(120) -> 120, DECIMAL(12,2) -> { precision: 12, scale: 2 }. */
export function typeParams(column: PhysicalColumn): { length?: number; precision?: number; scale?: number } {
  const match = column.dataType.match(/\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/);
  if (!match) return {};
  const first = Number(match[1]);
  const second = match[2] === undefined ? undefined : Number(match[2]);
  if (columnKind(column) === 'decimal') return { precision: first, scale: second ?? 0 };
  return { length: first };
}

/* ------------------------------------------------------------------ */
/* Column heuristics used by views / queries / sample data             */
/* ------------------------------------------------------------------ */

const DISPLAY_HINTS = [
  'name', 'title', 'label', 'full_name', 'first_name', 'course_name',
  'department_name', 'product_name', 'description',
];
const CATEGORICAL_HINTS = [
  'status', 'type', 'category', 'gender', 'level', 'grade_level',
  'semester', 'city', 'country', 'department', 'faculty', 'major',
  'state', 'priority', 'role', 'kind', 'classification',
];

function nameMatches(column: PhysicalColumn, hints: string[]): boolean {
  return hints.some((hint) => column.name === hint || column.name.endsWith(`_${hint}`) || column.name.startsWith(`${hint}_`));
}

/** Human-readable label column of a table (name/title/...), if any. */
export function displayColumn(table: PhysicalTable): PhysicalColumn | undefined {
  const candidates = table.columns.filter((c) => !c.isPK && columnKind(c) === 'text');
  return (
    candidates.find((c) => nameMatches(c, DISPLAY_HINTS)) ??
    candidates.find((c) => !c.isFK) ??
    table.columns.find((c) => c.isPK)
  );
}

/** Best numeric measure column (price/amount/score/...), excluding keys. */
export function measureColumn(table: PhysicalTable): PhysicalColumn | undefined {
  const candidates = table.columns.filter((c) => isNumericColumn(c) && !c.isPK && !c.isFK);
  const hints = ['price', 'amount', 'total', 'salary', 'cost', 'score', 'grade', 'gpa', 'quantity', 'count', 'hours', 'credits', 'age', 'balance', 'rate'];
  return candidates.find((c) => nameMatches(c, hints)) ?? candidates[0];
}

export function dateColumn(table: PhysicalTable): PhysicalColumn | undefined {
  return table.columns.find((c) => isDateColumn(c) && !c.isPK);
}

export function textColumn(table: PhysicalTable): PhysicalColumn | undefined {
  return displayColumn(table) ?? table.columns.find((c) => columnKind(c) === 'text' && !c.isPK);
}

/** Low-cardinality column suitable for GROUP BY / DISTINCT / IN. */
export function categoricalColumn(table: PhysicalTable): PhysicalColumn | undefined {
  return (
    table.columns.find((c) => columnKind(c) === 'enum') ??
    table.columns.find((c) => !c.isPK && nameMatches(c, CATEGORICAL_HINTS) && (columnKind(c) === 'text' || isNumericColumn(c))) ??
    table.columns.find((c) => c.isFK) ??
    table.columns.find((c) => !c.isPK && columnKind(c) === 'text')
  );
}

export function nullableColumn(table: PhysicalTable): PhysicalColumn | undefined {
  return table.columns.find((c) => c.isNullable && !c.isPK);
}

/** Table with the most FKs (the "fact"/junction table), else the largest. */
export function factTable(tables: PhysicalTable[]): PhysicalTable | undefined {
  if (!tables.length) return undefined;
  return [...tables].sort(
    (a, b) => b.foreignKeys.length - a.foreignKeys.length || b.columns.length - a.columns.length,
  )[0];
}

/** A parent table that has at least one child referencing it. */
export function parentTable(tables: PhysicalTable[], edges: ForeignKeyEdge[]): PhysicalTable | undefined {
  const childCount = new Map<string, number>();
  for (const edge of edges) {
    if (edge.child.id !== edge.parent.id) childCount.set(edge.parent.id, (childCount.get(edge.parent.id) ?? 0) + 1);
  }
  const parents = tables.filter((table) => (childCount.get(table.id) ?? 0) > 0);
  if (!parents.length) return undefined;
  return parents.sort((a, b) => (childCount.get(b.id) ?? 0) - (childCount.get(a.id) ?? 0))[0];
}

/** MySQL backtick quoting. */
export function quoteIdent(identifier: string): string {
  return `\`${identifier.replace(/`/g, '``')}\``;
}

/** Truncate an identifier to MySQL's 64-char limit, keeping it unique-ish. */
export function limitIdentifier(name: string): string {
  const base = sqlIdentifier(name);
  if (base.length <= 64) return base;
  let hash = 0;
  for (let i = 0; i < base.length; i += 1) hash = (hash * 31 + base.charCodeAt(i)) >>> 0;
  return `${base.slice(0, 57)}_${hash.toString(36)}`;
}

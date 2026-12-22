/**
 * Twenty categorised, bilingual-explained SQL queries adapted to the
 * actual schema, plus a small in-memory executor that runs the same
 * structured plan over the generated sample data so reports can show
 * approximate results without a database server.
 *
 * Each query is stored as structured data (QueryPlan) AND rendered SQL;
 * the SQL is generated from the plan, so the two can never drift apart.
 */
import type { SchemaModel } from '../model/types';
import {
  categoricalColumn,
  columnKind,
  dateColumn,
  displayColumn,
  enumValuesOf,
  factTable,
  foreignKeyEdges,
  isNumericColumn,
  measureColumn,
  nullableColumn,
  parentTable,
  physicalSchemaOf,
  primaryKeyColumns,
  quoteIdent,
  textColumn,
  usableTables,
  type ForeignKeyEdge,
  type PhysicalColumn,
  type PhysicalTable,
} from './schemaGraph';
import { sqlLiteral, type SampleDataSet, type SampleRow, type SampleValue } from './sampleData';

export type QueryCategory =
  | 'single-table'
  | 'filter'
  | 'sorting'
  | 'distinct'
  | 'pattern'
  | 'range'
  | 'join'
  | 'aggregate'
  | 'group-by'
  | 'subquery'
  | 'set-operation';

export type ConditionOp = '=' | '<>' | '>' | '<' | '>=' | '<=' | 'LIKE' | 'BETWEEN' | 'IN' | 'IS NOT NULL' | 'IS NULL';

export interface QuerySource {
  alias: string;
  table: string;
}

export interface QueryCondition {
  /** Source alias the column belongs to. */
  source: string;
  column: string;
  op: ConditionOp;
  value?: SampleValue;
  values?: SampleValue[];
}

export interface SelectItem {
  source: string;
  column: string;
  alias: string;
}

export interface AggregateItem {
  fn: 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
  source?: string;
  column?: string;
  alias: string;
  distinct?: boolean;
}

export interface OrderItem {
  alias?: string;
  source?: string;
  column?: string;
  direction: 'ASC' | 'DESC';
}

export interface JoinClause {
  source: QuerySource;
  type: 'INNER' | 'LEFT';
  /** Existing source alias on the left side of ON. */
  leftSource: string;
  leftColumn: string;
  /** Column of the joined source on the right side of ON. */
  rightColumn: string;
}

export type QueryPlan =
  | {
      kind: 'select';
      source: QuerySource;
      columns: SelectItem[] | '*';
      where: QueryCondition[];
      orWhere?: QueryCondition[];
      distinct?: boolean;
      orderBy?: OrderItem[];
      limit?: number;
    }
  | {
      kind: 'join';
      base: QuerySource;
      joins: JoinClause[];
      columns: SelectItem[];
      where?: QueryCondition[];
      distinct?: boolean;
      orderBy?: OrderItem[];
      limit?: number;
    }
  | { kind: 'aggregate'; source: QuerySource; aggregates: AggregateItem[]; where?: QueryCondition[] }
  | {
      kind: 'groupBy';
      base: QuerySource;
      joins?: JoinClause[];
      groupBy: SelectItem[];
      aggregates: AggregateItem[];
      having?: { alias: string; op: ConditionOp; value: number };
      orderBy?: OrderItem[];
      limit?: number;
    }
  | {
      kind: 'subqueryIn';
      source: QuerySource;
      columns: SelectItem[];
      column: string;
      subSource: QuerySource;
      subColumn: string;
      subWhere: QueryCondition[];
      limit?: number;
    }
  | {
      kind: 'subqueryScalar';
      source: QuerySource;
      columns: SelectItem[];
      column: string;
      fn: 'AVG' | 'MAX' | 'MIN';
      op: ConditionOp;
      limit?: number;
    }
  | {
      kind: 'subqueryExists';
      source: QuerySource;
      columns: SelectItem[];
      childSource: QuerySource;
      childFkColumn: string;
      parentColumn: string;
      childWhere: QueryCondition[];
      limit?: number;
    }
  | {
      kind: 'union';
      left: { source: QuerySource; column: string; alias: string };
      right: { source: QuerySource; column: string; alias: string };
      limit?: number;
    };

export interface GeneratedQuery {
  id: string;
  category: QueryCategory;
  titleAr: string;
  titleEn: string;
  explanationAr: string;
  explanationEn: string;
  tables: string[];
  plan: QueryPlan;
  /** SQL statement only (no comment header). */
  sql: string;
}

export interface QueryResult {
  queryId: string;
  columns: string[];
  rows: Array<Record<string, SampleValue>>;
  rowCount: number;
}

export interface GenerateQueriesOptions {
  /** Sample data used to pick realistic filter values / thresholds. */
  data?: SampleDataSet;
}

/* ------------------------------------------------------------------ */
/* SQL rendering (from plan)                                           */
/* ------------------------------------------------------------------ */

function renderCondition(condition: QueryCondition, qualify = true): string {
  const ref = qualify ? `${condition.source}.${quoteIdent(condition.column)}` : quoteIdent(condition.column);
  switch (condition.op) {
    case 'IS NULL':
    case 'IS NOT NULL':
      return `${ref} ${condition.op}`;
    case 'BETWEEN':
      return `${ref} BETWEEN ${sqlLiteral(condition.values?.[0] ?? null)} AND ${sqlLiteral(condition.values?.[1] ?? null)}`;
    case 'IN':
      return `${ref} IN (${(condition.values ?? []).map((v) => sqlLiteral(v)).join(', ') || 'NULL'})`;
    default:
      return `${ref} ${condition.op} ${sqlLiteral(condition.value ?? null)}`;
  }
}

function renderWhere(where: QueryCondition[] | undefined, orWhere?: QueryCondition[]): string {
  const parts: string[] = [];
  if (where?.length) parts.push(where.map((c) => renderCondition(c)).join(' AND '));
  if (orWhere?.length) parts.push(`(${orWhere.map((c) => renderCondition(c)).join(' OR ')})`);
  return parts.length ? `\nWHERE ${parts.join(' AND ')}` : '';
}

function renderOrder(orderBy: OrderItem[] | undefined): string {
  if (!orderBy?.length) return '';
  const items = orderBy.map((item) =>
    item.alias
      ? `${quoteIdent(item.alias)} ${item.direction}`
      : `${item.source}.${quoteIdent(item.column ?? '')} ${item.direction}`,
  );
  return `\nORDER BY ${items.join(', ')}`;
}

function renderLimit(limit: number | undefined): string {
  return limit ? `\nLIMIT ${Math.max(1, Math.floor(limit))}` : '';
}

function renderSelectItems(columns: SelectItem[] | '*'): string {
  if (columns === '*') return '*';
  return columns.map((c) => `${c.source}.${quoteIdent(c.column)} AS ${quoteIdent(c.alias)}`).join(', ');
}

function renderAggregate(item: AggregateItem): string {
  const inner = item.column
    ? `${item.distinct ? 'DISTINCT ' : ''}${item.source ? `${item.source}.` : ''}${quoteIdent(item.column)}`
    : '*';
  const expr = `${item.fn}(${inner})`;
  const rounded = item.fn === 'AVG' || item.fn === 'SUM' ? `ROUND(${expr}, 2)` : expr;
  return `${rounded} AS ${quoteIdent(item.alias)}`;
}

function renderJoins(joins: JoinClause[] | undefined): string {
  if (!joins?.length) return '';
  return joins
    .map(
      (join) =>
        `\n${join.type} JOIN ${quoteIdent(join.source.table)} AS ${join.source.alias}` +
        ` ON ${join.leftSource}.${quoteIdent(join.leftColumn)} = ${join.source.alias}.${quoteIdent(join.rightColumn)}`,
    )
    .join('');
}

export function renderQuerySql(plan: QueryPlan): string {
  switch (plan.kind) {
    case 'select':
      return (
        `SELECT ${plan.distinct ? 'DISTINCT ' : ''}${renderSelectItems(plan.columns)}` +
        `\nFROM ${quoteIdent(plan.source.table)} AS ${plan.source.alias}` +
        renderWhere(plan.where, plan.orWhere) +
        renderOrder(plan.orderBy) +
        renderLimit(plan.limit) +
        ';'
      );
    case 'join':
      return (
        `SELECT ${plan.distinct ? 'DISTINCT ' : ''}${renderSelectItems(plan.columns)}` +
        `\nFROM ${quoteIdent(plan.base.table)} AS ${plan.base.alias}` +
        renderJoins(plan.joins) +
        renderWhere(plan.where) +
        renderOrder(plan.orderBy) +
        renderLimit(plan.limit) +
        ';'
      );
    case 'aggregate':
      return (
        `SELECT ${plan.aggregates.map(renderAggregate).join(', ')}` +
        `\nFROM ${quoteIdent(plan.source.table)} AS ${plan.source.alias}` +
        renderWhere(plan.where) +
        ';'
      );
    case 'groupBy': {
      const groupItems = plan.groupBy
        .map((g) => `${g.source}.${quoteIdent(g.column)} AS ${quoteIdent(g.alias)}`)
        .join(', ');
      const groupRefs = plan.groupBy.map((g) => `${g.source}.${quoteIdent(g.column)}`).join(', ');
      return (
        `SELECT ${groupItems}, ${plan.aggregates.map(renderAggregate).join(', ')}` +
        `\nFROM ${quoteIdent(plan.base.table)} AS ${plan.base.alias}` +
        renderJoins(plan.joins) +
        `\nGROUP BY ${groupRefs}` +
        (plan.having ? `\nHAVING ${quoteIdent(plan.having.alias)} ${plan.having.op} ${plan.having.value}` : '') +
        renderOrder(plan.orderBy) +
        renderLimit(plan.limit) +
        ';'
      );
    }
    case 'subqueryIn':
      return (
        `SELECT ${renderSelectItems(plan.columns)}` +
        `\nFROM ${quoteIdent(plan.source.table)} AS ${plan.source.alias}` +
        `\nWHERE ${plan.source.alias}.${quoteIdent(plan.column)} IN (` +
        `\n  SELECT ${plan.subSource.alias}.${quoteIdent(plan.subColumn)}` +
        `\n  FROM ${quoteIdent(plan.subSource.table)} AS ${plan.subSource.alias}` +
        (plan.subWhere.length
          ? `\n  WHERE ${plan.subWhere.map((c) => renderCondition(c)).join(' AND ')}`
          : '') +
        `\n)` +
        renderLimit(plan.limit) +
        ';'
      );
    case 'subqueryScalar':
      return (
        `SELECT ${renderSelectItems(plan.columns)}` +
        `\nFROM ${quoteIdent(plan.source.table)} AS ${plan.source.alias}` +
        `\nWHERE ${plan.source.alias}.${quoteIdent(plan.column)} ${plan.op} (` +
        `\n  SELECT ${plan.fn}(${quoteIdent(plan.column)}) FROM ${quoteIdent(plan.source.table)}` +
        `\n)` +
        renderOrder([{ source: plan.source.alias, column: plan.column, direction: 'DESC' }]) +
        renderLimit(plan.limit) +
        ';'
      );
    case 'subqueryExists':
      return (
        `SELECT ${renderSelectItems(plan.columns)}` +
        `\nFROM ${quoteIdent(plan.source.table)} AS ${plan.source.alias}` +
        `\nWHERE EXISTS (` +
        `\n  SELECT 1 FROM ${quoteIdent(plan.childSource.table)} AS ${plan.childSource.alias}` +
        `\n  WHERE ${plan.childSource.alias}.${quoteIdent(plan.childFkColumn)} = ${plan.source.alias}.${quoteIdent(plan.parentColumn)}` +
        (plan.childWhere.length
          ? ` AND ${plan.childWhere.map((c) => renderCondition(c)).join(' AND ')}`
          : '') +
        `\n)` +
        renderLimit(plan.limit) +
        ';'
      );
    case 'union':
      return (
        `SELECT ${quoteIdent(plan.left.column)} AS ${quoteIdent(plan.left.alias)} FROM ${quoteIdent(plan.left.source.table)}` +
        `\nUNION` +
        `\nSELECT ${quoteIdent(plan.right.column)} AS ${quoteIdent(plan.right.alias)} FROM ${quoteIdent(plan.right.source.table)}` +
        renderLimit(plan.limit) +
        ';'
      );
  }
}

/* ------------------------------------------------------------------ */
/* In-memory executor                                                  */
/* ------------------------------------------------------------------ */

type Context = Map<string, SampleRow>;

function rowsOf(data: SampleDataSet, table: string): SampleRow[] {
  return data.tables.find((t) => t.tableName === table)?.rows ?? [];
}

function compareValues(a: SampleValue, b: SampleValue): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b));
}

function likeMatch(value: string, pattern: string): boolean {
  const regex = new RegExp(
    `^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')}$`,
    'i',
  );
  return regex.test(value);
}

function evalCondition(ctx: Context, condition: QueryCondition): boolean {
  const value = ctx.get(condition.source)?.[condition.column] ?? null;
  switch (condition.op) {
    case 'IS NULL':
      return value === null;
    case 'IS NOT NULL':
      return value !== null;
    case 'BETWEEN': {
      const [low, high] = condition.values ?? [];
      return value !== null && compareValues(value, low ?? null) >= 0 && compareValues(value, high ?? null) <= 0;
    }
    case 'IN':
      return (condition.values ?? []).some((v) => compareValues(value, v) === 0);
    case 'LIKE':
      return value !== null && likeMatch(String(value), String(condition.value ?? ''));
    default: {
      if (value === null || condition.value === null || condition.value === undefined) return false;
      const cmp = compareValues(value, condition.value);
      switch (condition.op) {
        case '=': return cmp === 0;
        case '<>': return cmp !== 0;
        case '>': return cmp > 0;
        case '<': return cmp < 0;
        case '>=': return cmp >= 0;
        case '<=': return cmp <= 0;
        default: return false;
      }
    }
  }
}

function matches(ctx: Context, where: QueryCondition[] | undefined, orWhere?: QueryCondition[]): boolean {
  if (where?.length && !where.every((c) => evalCondition(ctx, c))) return false;
  if (orWhere?.length && !orWhere.some((c) => evalCondition(ctx, c))) return false;
  return true;
}

function project(ctx: Context, columns: SelectItem[] | '*', sourceAlias: string): Record<string, SampleValue> {
  if (columns === '*') return { ...(ctx.get(sourceAlias) ?? {}) };
  const row: Record<string, SampleValue> = {};
  for (const item of columns) row[item.alias] = ctx.get(item.source)?.[item.column] ?? null;
  return row;
}

function sortRows(
  rows: Array<Record<string, SampleValue>>,
  contexts: Context[],
  orderBy: OrderItem[] | undefined,
): Array<Record<string, SampleValue>> {
  if (!orderBy?.length) return rows;
  const paired = rows.map((row, index) => ({ row, ctx: contexts[index]! }));
  paired.sort((a, b) => {
    for (const item of orderBy) {
      const av = item.alias ? a.row[item.alias] ?? null : a.ctx.get(item.source ?? '')?.[item.column ?? ''] ?? null;
      const bv = item.alias ? b.row[item.alias] ?? null : b.ctx.get(item.source ?? '')?.[item.column ?? ''] ?? null;
      const cmp = compareValues(av, bv);
      if (cmp !== 0) return item.direction === 'DESC' ? -cmp : cmp;
    }
    return 0;
  });
  return paired.map((p) => p.row);
}

function distinctRows(rows: Array<Record<string, SampleValue>>): Array<Record<string, SampleValue>> {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function joinContexts(data: SampleDataSet, base: QuerySource, joins: JoinClause[]): Context[] {
  let contexts: Context[] = rowsOf(data, base.table).map((row) => new Map([[base.alias, row]]));
  for (const join of joins) {
    const rightRows = rowsOf(data, join.source.table);
    const index = new Map<string, SampleRow[]>();
    for (const row of rightRows) {
      const key = String(row[join.rightColumn]);
      const bucket = index.get(key) ?? [];
      bucket.push(row);
      index.set(key, bucket);
    }
    const next: Context[] = [];
    for (const ctx of contexts) {
      const leftValue = ctx.get(join.leftSource)?.[join.leftColumn] ?? null;
      const matchesForRow = leftValue === null ? [] : index.get(String(leftValue)) ?? [];
      if (matchesForRow.length === 0) {
        if (join.type === 'LEFT') {
          const copy = new Map(ctx);
          copy.set(join.source.alias, {});
          next.push(copy);
        }
      } else {
        for (const match of matchesForRow) {
          const copy = new Map(ctx);
          copy.set(join.source.alias, match);
          next.push(copy);
        }
      }
    }
    contexts = next;
  }
  return contexts;
}

function aggregateValue(item: AggregateItem, contexts: Context[]): SampleValue {
  if (item.fn === 'COUNT' && !item.column) return contexts.length;
  const values = contexts
    .map((ctx) => ctx.get(item.source ?? '')?.[item.column ?? ''] ?? null)
    .filter((v): v is Exclude<SampleValue, null> => v !== null);
  if (item.fn === 'COUNT') {
    return item.distinct ? new Set(values.map(String)).size : values.length;
  }
  if (values.length === 0) return null;
  const numbers = values.map((v) => (typeof v === 'number' ? v : Number(v))).filter((n) => Number.isFinite(n));
  switch (item.fn) {
    case 'SUM':
      return Math.round(numbers.reduce((a, b) => a + b, 0) * 100) / 100;
    case 'AVG':
      return numbers.length ? Math.round((numbers.reduce((a, b) => a + b, 0) / numbers.length) * 100) / 100 : null;
    case 'MIN':
      return values.reduce((min, v) => (compareValues(v, min) < 0 ? v : min), values[0]!);
    case 'MAX':
      return values.reduce((max, v) => (compareValues(v, max) > 0 ? v : max), values[0]!);
    default:
      return null;
  }
}

/** Execute one generated query over sample data (approximate MySQL semantics). */
export function executeQuery(query: GeneratedQuery, data: SampleDataSet): QueryResult {
  const plan = query.plan;
  let columns: string[] = [];
  let rows: Array<Record<string, SampleValue>> = [];

  switch (plan.kind) {
    case 'select': {
      const contexts = rowsOf(data, plan.source.table)
        .map((row) => new Map([[plan.source.alias, row]]))
        .filter((ctx) => matches(ctx, plan.where, plan.orWhere));
      columns = plan.columns === '*' ? (data.tables.find((t) => t.tableName === plan.source.table)?.columns ?? []) : plan.columns.map((c) => c.alias);
      rows = contexts.map((ctx) => project(ctx, plan.columns, plan.source.alias));
      rows = sortRows(rows, contexts, plan.orderBy);
      if (plan.distinct) rows = distinctRows(rows);
      break;
    }
    case 'join': {
      const contexts = joinContexts(data, plan.base, plan.joins).filter((ctx) => matches(ctx, plan.where));
      columns = plan.columns.map((c) => c.alias);
      rows = contexts.map((ctx) => project(ctx, plan.columns, plan.base.alias));
      rows = sortRows(rows, contexts, plan.orderBy);
      if (plan.distinct) rows = distinctRows(rows);
      break;
    }
    case 'aggregate': {
      const contexts = rowsOf(data, plan.source.table)
        .map((row) => new Map([[plan.source.alias, row]]))
        .filter((ctx) => matches(ctx, plan.where));
      columns = plan.aggregates.map((a) => a.alias);
      const row: Record<string, SampleValue> = {};
      for (const item of plan.aggregates) row[item.alias] = aggregateValue(item, contexts);
      rows = [row];
      break;
    }
    case 'groupBy': {
      const contexts = joinContexts(data, plan.base, plan.joins ?? []);
      const groups = new Map<string, { keyRow: Record<string, SampleValue>; members: Context[] }>();
      for (const ctx of contexts) {
        const keyRow = project(ctx, plan.groupBy, plan.base.alias);
        const key = JSON.stringify(keyRow);
        const group = groups.get(key) ?? { keyRow, members: [] };
        group.members.push(ctx);
        groups.set(key, group);
      }
      columns = [...plan.groupBy.map((g) => g.alias), ...plan.aggregates.map((a) => a.alias)];
      rows = [...groups.values()].map((group) => {
        const row = { ...group.keyRow };
        for (const item of plan.aggregates) row[item.alias] = aggregateValue(item, group.members);
        return row;
      });
      if (plan.having) {
        const { alias, op, value } = plan.having;
        rows = rows.filter((row) => {
          const actual = row[alias];
          if (typeof actual !== 'number') return false;
          switch (op) {
            case '>': return actual > value;
            case '>=': return actual >= value;
            case '<': return actual < value;
            case '<=': return actual <= value;
            case '=': return actual === value;
            default: return true;
          }
        });
      }
      rows = sortRows(rows, rows.map(() => new Map()), plan.orderBy);
      break;
    }
    case 'subqueryIn': {
      const subValues = new Set(
        rowsOf(data, plan.subSource.table)
          .map((row) => new Map([[plan.subSource.alias, row]]))
          .filter((ctx) => matches(ctx, plan.subWhere))
          .map((ctx) => String(ctx.get(plan.subSource.alias)?.[plan.subColumn])),
      );
      columns = plan.columns.map((c) => c.alias);
      rows = rowsOf(data, plan.source.table)
        .filter((row) => row[plan.column] !== null && subValues.has(String(row[plan.column])))
        .map((row) => project(new Map([[plan.source.alias, row]]), plan.columns, plan.source.alias));
      break;
    }
    case 'subqueryScalar': {
      const values = rowsOf(data, plan.source.table)
        .map((row) => row[plan.column])
        .filter((v): v is number => typeof v === 'number');
      const threshold =
        values.length === 0
          ? null
          : plan.fn === 'AVG'
            ? values.reduce((a, b) => a + b, 0) / values.length
            : plan.fn === 'MAX'
              ? Math.max(...values)
              : Math.min(...values);
      columns = plan.columns.map((c) => c.alias);
      rows = rowsOf(data, plan.source.table)
        .filter((row) => {
          const value = row[plan.column];
          if (typeof value !== 'number' || threshold === null) return false;
          switch (plan.op) {
            case '>': return value > threshold;
            case '>=': return value >= threshold;
            case '<': return value < threshold;
            case '<=': return value <= threshold;
            default: return value === threshold;
          }
        })
        .sort((a, b) => Number(b[plan.column]) - Number(a[plan.column]))
        .map((row) => project(new Map([[plan.source.alias, row]]), plan.columns, plan.source.alias));
      break;
    }
    case 'subqueryExists': {
      const childRows = rowsOf(data, plan.childSource.table);
      columns = plan.columns.map((c) => c.alias);
      rows = rowsOf(data, plan.source.table)
        .filter((parent) =>
          childRows.some((child) => {
            if (String(child[plan.childFkColumn]) !== String(parent[plan.parentColumn])) return false;
            const ctx = new Map([
              [plan.childSource.alias, child],
              [plan.source.alias, parent],
            ]);
            return matches(ctx, plan.childWhere);
          }),
        )
        .map((row) => project(new Map([[plan.source.alias, row]]), plan.columns, plan.source.alias));
      break;
    }
    case 'union': {
      columns = [plan.left.alias];
      const values = new Set<string>();
      const collect = (source: QuerySource, column: string) => {
        for (const row of rowsOf(data, source.table)) {
          const value = row[column];
          if (value !== null && value !== undefined) values.add(String(value));
        }
      };
      collect(plan.left.source, plan.left.column);
      collect(plan.right.source, plan.right.column);
      rows = [...values].sort().map((value) => ({ [plan.left.alias]: value }));
      break;
    }
  }

  const limit = 'limit' in plan ? plan.limit : undefined;
  if (limit) rows = rows.slice(0, limit);
  return { queryId: query.id, columns, rows, rowCount: rows.length };
}

export function executeQueries(queries: GeneratedQuery[], data: SampleDataSet): QueryResult[] {
  return queries.map((query) => executeQuery(query, data));
}

/* ------------------------------------------------------------------ */
/* Query generation                                                    */
/* ------------------------------------------------------------------ */

interface QueryContext {
  tables: PhysicalTable[];
  edges: ForeignKeyEdge[];
  data?: SampleDataSet;
}

function distinctValues(ctx: QueryContext, table: string, column: string): SampleValue[] {
  if (!ctx.data) return [];
  const seen = new Map<string, SampleValue>();
  for (const row of rowsOf(ctx.data, table)) {
    const value = row[column];
    if (value !== null && value !== undefined) seen.set(String(value), value);
  }
  return [...seen.values()];
}

function categoricalValue(ctx: QueryContext, table: PhysicalTable, column: PhysicalColumn): SampleValue {
  const values = distinctValues(ctx, table.name, column.name);
  if (values.length) return values[0]!;
  const enums = enumValuesOf(column);
  if (enums.length) return enums[0]!;
  return isNumericColumn(column) ? 1 : 'active';
}

function numericThreshold(ctx: QueryContext, table: PhysicalTable, column: PhysicalColumn): number {
  const values = distinctValues(ctx, table.name, column.name).filter(
    (v): v is number => typeof v === 'number',
  );
  if (values.length) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
  }
  return /price|amount|salary|total|cost/.test(column.name) ? 500 : 50;
}

function keyItems(alias: string, table: PhysicalTable, max = 4): SelectItem[] {
  const items: SelectItem[] = [];
  const seen = new Set<string>();
  const push = (column: PhysicalColumn | undefined) => {
    if (!column || seen.has(column.name) || items.length >= max) return;
    seen.add(column.name);
    items.push({ source: alias, column: column.name, alias: column.name });
  };
  for (const pk of primaryKeyColumns(table)) push(pk);
  push(displayColumn(table));
  push(measureColumn(table));
  push(categoricalColumn(table));
  for (const column of table.columns) push(column);
  return items;
}

function makeQuery(
  index: number,
  category: QueryCategory,
  titleAr: string,
  titleEn: string,
  explanationAr: string,
  explanationEn: string,
  plan: QueryPlan,
): GeneratedQuery {
  const tables = new Set<string>();
  const collect = (source?: QuerySource) => source && tables.add(source.table);
  if (plan.kind === 'select' || plan.kind === 'aggregate') collect(plan.source);
  if (plan.kind === 'join' || plan.kind === 'groupBy') {
    collect(plan.base);
    for (const join of plan.joins ?? []) collect(join.source);
  }
  if (plan.kind === 'subqueryIn') { collect(plan.source); collect(plan.subSource); }
  if (plan.kind === 'subqueryScalar') collect(plan.source);
  if (plan.kind === 'subqueryExists') { collect(plan.source); collect(plan.childSource); }
  if (plan.kind === 'union') { collect(plan.left.source); collect(plan.right.source); }
  return {
    id: `Q${String(index + 1).padStart(2, '0')}`,
    category,
    titleAr,
    titleEn,
    explanationAr,
    explanationEn,
    tables: [...tables],
    plan,
    sql: renderQuerySql(plan),
  };
}

/**
 * Generate exactly 20 queries for any non-empty schema (empty schema -> []).
 * Categories degrade gracefully: without relationships, join/subquery
 * queries fall back to self-joins / same-table subqueries.
 */
export function generateQueries(model: SchemaModel, options: GenerateQueriesOptions = {}): GeneratedQuery[] {
  const physical = physicalSchemaOf(model);
  const tables = usableTables(physical);
  if (tables.length === 0) return [];
  const edges = foreignKeyEdges(physical).filter((e) => e.child.id !== e.parent.id);
  const ctx: QueryContext = { tables, edges, ...(options.data ? { data: options.data } : {}) };

  const fact = factTable(tables)!;
  const parent = parentTable(tables, edges) ?? tables[0]!;
  const childEdge = edges.find((e) => e.parent.id === parent.id);
  const child = childEdge?.child ?? fact;
  const factEdges = edges.filter((e) => e.child.id === fact.id);
  const measureTable = tables.find((t) => measureColumn(t)) ?? fact;
  const measure = measureColumn(measureTable) ?? primaryKeyColumns(measureTable)[0] ?? measureTable.columns[0]!;
  // Prefer a real low-cardinality column (enum/status/...) over any text column.
  const catScore = (table: PhysicalTable): number => {
    const column = categoricalColumn(table);
    if (!column) return -1;
    if (columnKind(column) === 'enum') return 3;
    if (/status|type|category|gender|level|semester|city|state|priority|role/.test(column.name)) return 2;
    if (column.isFK) return 1;
    return 0;
  };
  const catTable = [...tables].sort((a, b) => catScore(b) - catScore(a))[0] ?? fact;
  const catColumn = categoricalColumn(catTable) ?? catTable.columns[0]!;
  const textTable = tables.find((t) => textColumn(t)) ?? fact;
  const textCol = textColumn(textTable) ?? textTable.columns[0]!;
  const dateTable =
    tables.find((t) => { const c = dateColumn(t); return c && !/birth|dob/.test(c.name); }) ??
    tables.find((t) => dateColumn(t));
  const queries: GeneratedQuery[] = [];
  const add = (...args: Parameters<typeof makeQuery> extends [number, ...infer Rest] ? Rest : never) => {
    queries.push(makeQuery(queries.length, ...args));
  };

  const src = (table: PhysicalTable, alias = 't'): QuerySource => ({ alias, table: table.name });

  // Q01 single-table select with LIMIT
  add('single-table', `عرض أول 10 سجلات من ${fact.name}`, `First 10 rows of ${fact.name}`,
    'استعلام أساسي على جدول واحد باستخدام LIMIT لتحديد عدد الصفوف.',
    'Basic single-table SELECT with LIMIT.',
    { kind: 'select', source: src(fact), columns: '*', where: [], limit: 10 });

  // Q02 WHERE equality on categorical
  add('filter', `تصفية ${catTable.name} حسب ${catColumn.name}`, `Filter ${catTable.name} by ${catColumn.name}`,
    `شرط مساواة على عمود ${catColumn.name} لعرض السجلات المطابقة فقط.`,
    `Equality filter on ${catColumn.name}.`,
    {
      kind: 'select', source: src(catTable), columns: keyItems('t', catTable),
      where: [{ source: 't', column: catColumn.name, op: '=', value: categoricalValue(ctx, catTable, catColumn) }],
      limit: 20,
    });

  // Q03 WHERE numeric comparison + AND
  const threshold = numericThreshold(ctx, measureTable, measure);
  add('filter', `${measureTable.name} حيث ${measure.name} أكبر من ${threshold}`, `${measureTable.name} where ${measure.name} > ${threshold}`,
    'مقارنة رقمية مع شرط إضافي باستخدام AND.',
    'Numeric comparison combined with AND.',
    {
      kind: 'select', source: src(measureTable), columns: keyItems('t', measureTable),
      where: [
        { source: 't', column: measure.name, op: '>', value: threshold },
        ...(primaryKeyColumns(measureTable)[0]
          ? [{ source: 't', column: primaryKeyColumns(measureTable)[0]!.name, op: 'IS NOT NULL' as const }]
          : []),
      ],
      limit: 20,
    });

  // Q04 ORDER BY DESC LIMIT (top 5)
  add('sorting', `أعلى 5 قيم في ${measure.name} بجدول ${measureTable.name}`, `Top 5 ${measureTable.name} by ${measure.name}`,
    'ترتيب تنازلي ORDER BY مع LIMIT للحصول على الأعلى.',
    'ORDER BY DESC with LIMIT for a top-N list.',
    {
      kind: 'select', source: src(measureTable), columns: keyItems('t', measureTable),
      where: [], orderBy: [{ source: 't', column: measure.name, direction: 'DESC' }], limit: 5,
    });

  // Q05 ORDER BY ASC on display/date
  const orderTable = dateTable ?? textTable;
  const orderColumn = (dateTable ? dateColumn(dateTable) : textCol) ?? orderTable.columns[0]!;
  add('sorting', `ترتيب ${orderTable.name} تصاعديًا حسب ${orderColumn.name}`, `Order ${orderTable.name} by ${orderColumn.name} ASC`,
    'ترتيب تصاعدي لعرض السجلات بترتيب زمني/أبجدي.',
    'Ascending sort for chronological/alphabetical listing.',
    {
      kind: 'select', source: src(orderTable), columns: keyItems('t', orderTable),
      where: [], orderBy: [{ source: 't', column: orderColumn.name, direction: 'ASC' }], limit: 15,
    });

  // Q06 DISTINCT
  add('distinct', `القيم المميزة لعمود ${catColumn.name} في ${catTable.name}`, `Distinct ${catColumn.name} values in ${catTable.name}`,
    'DISTINCT لإزالة التكرار وعرض القيم الفريدة فقط.',
    'DISTINCT removes duplicates.',
    {
      kind: 'select', source: src(catTable), distinct: true,
      columns: [{ source: 't', column: catColumn.name, alias: catColumn.name }], where: [],
      orderBy: [{ source: 't', column: catColumn.name, direction: 'ASC' }],
    });

  // Q07 LIKE pattern
  const likeValues = distinctValues(ctx, textTable.name, textCol.name).map(String);
  const likePrefix = likeValues.length ? likeValues[0]!.slice(0, 3) : 'A';
  add('pattern', `بحث نصي في ${textCol.name} يبدأ بـ "${likePrefix}"`, `Text search: ${textCol.name} starts with "${likePrefix}"`,
    'LIKE مع علامة % للبحث عن نمط نصي.',
    'LIKE with % wildcard for pattern matching.',
    {
      kind: 'select', source: src(textTable), columns: keyItems('t', textTable),
      where: [{ source: 't', column: textCol.name, op: 'LIKE', value: `${likePrefix}%` }], limit: 20,
    });

  // Q08 BETWEEN (numeric or date)
  if (dateTable) {
    const dc = dateColumn(dateTable)!;
    const dates = distinctValues(ctx, dateTable.name, dc.name).map(String).sort();
    const low = dates[Math.floor(dates.length / 4)] ?? '2023-01-01';
    const high = dates[Math.floor((dates.length * 3) / 4)] ?? '2025-12-31';
    add('range', `${dateTable.name} بين ${low} و ${high}`, `${dateTable.name} between ${low} and ${high}`,
      'BETWEEN لتصفية نطاق تاريخي شامل الطرفين.',
      'BETWEEN filters an inclusive date range.',
      {
        kind: 'select', source: src(dateTable), columns: keyItems('t', dateTable),
        where: [{ source: 't', column: dc.name, op: 'BETWEEN', values: [low, high] }],
        orderBy: [{ source: 't', column: dc.name, direction: 'ASC' }], limit: 20,
      });
  } else {
    add('range', `${measure.name} بين قيمتين في ${measureTable.name}`, `${measure.name} between two values in ${measureTable.name}`,
      'BETWEEN لتصفية نطاق رقمي شامل الطرفين.',
      'BETWEEN filters an inclusive numeric range.',
      {
        kind: 'select', source: src(measureTable), columns: keyItems('t', measureTable),
        where: [{ source: 't', column: measure.name, op: 'BETWEEN', values: [Math.round(threshold / 2), threshold * 2] }],
        limit: 20,
      });
  }

  // Q09 IN list
  const inValues = distinctValues(ctx, catTable.name, catColumn.name).slice(0, 3);
  const inList = inValues.length >= 2 ? inValues : [categoricalValue(ctx, catTable, catColumn)];
  add('range', `${catTable.name} حيث ${catColumn.name} ضمن قائمة`, `${catTable.name} where ${catColumn.name} IN list`,
    'IN لاختبار العضوية في مجموعة قيم بدل تكرار OR.',
    'IN tests membership in a value list.',
    {
      kind: 'select', source: src(catTable), columns: keyItems('t', catTable),
      where: [{ source: 't', column: catColumn.name, op: 'IN', values: inList }], limit: 20,
    });

  // Q10 IS NOT NULL / OR conditions
  const nullableTable = tables.find((t) => nullableColumn(t)) ?? fact;
  const nullableCol = nullableColumn(nullableTable) ?? primaryKeyColumns(nullableTable)[0] ?? nullableTable.columns[0]!;
  add('filter', `سجلات ${nullableTable.name} التي لها قيمة في ${nullableCol.name}`, `${nullableTable.name} rows with non-null ${nullableCol.name}`,
    'IS NOT NULL لاستبعاد القيم الفارغة.',
    'IS NOT NULL excludes missing values.',
    {
      kind: 'select', source: src(nullableTable), columns: keyItems('t', nullableTable),
      where: [{ source: 't', column: nullableCol.name, op: 'IS NOT NULL' }], limit: 20,
    });

  // Join helpers (fall back to a self-join on the PK when there are no FKs).
  const joinBase = factEdges.length ? fact : tables[0]!;
  const buildJoins = (max: number, type: 'INNER' | 'LEFT'): { joins: JoinClause[]; parents: PhysicalTable[] } => {
    const joins: JoinClause[] = [];
    const parents: PhysicalTable[] = [];
    const seen = new Set<string>();
    for (const edge of edges.filter((e) => e.child.id === joinBase.id)) {
      if (joins.length >= max || seen.has(edge.parent.id)) continue;
      seen.add(edge.parent.id);
      parents.push(edge.parent);
      joins.push({
        source: { alias: `p${joins.length + 1}`, table: edge.parent.name },
        type, leftSource: 't', leftColumn: edge.childColumn, rightColumn: edge.parentColumn,
      });
    }
    if (joins.length === 0) {
      const pk = primaryKeyColumns(joinBase)[0] ?? joinBase.columns[0]!;
      parents.push(joinBase);
      joins.push({
        source: { alias: 'p1', table: joinBase.name },
        type, leftSource: 't', leftColumn: pk.name, rightColumn: pk.name,
      });
    }
    return { joins, parents };
  };
  const joinColumns = (joins: JoinClause[], parents: PhysicalTable[]): SelectItem[] => {
    const items = keyItems('t', joinBase, 3).map((item) => ({ ...item, alias: `${joinBase.name}_${item.column}` }));
    joins.forEach((join, index) => {
      const display = displayColumn(parents[index]!);
      if (display) items.push({ source: join.source.alias, column: display.name, alias: `${parents[index]!.name}_${display.name}` });
    });
    return items;
  };

  // Q11 INNER JOIN (one parent)
  {
    const { joins, parents } = buildJoins(1, 'INNER');
    add('join', `ربط ${joinBase.name} مع ${parents[0]!.name}`, `Join ${joinBase.name} with ${parents[0]!.name}`,
      'INNER JOIN لعرض اسم الجدول الأب بدل المفتاح الخارجي فقط.',
      'INNER JOIN shows the parent name instead of the bare foreign key.',
      { kind: 'join', base: src(joinBase), joins, columns: joinColumns(joins, parents), limit: 20 });
  }

  // Q12 multi-table JOIN
  {
    const { joins, parents } = buildJoins(3, 'INNER');
    add('join', `ربط متعدد: ${joinBase.name} مع ${parents.map((p) => p.name).join(' و ')}`,
      `Multi-table join: ${joinBase.name} with ${parents.map((p) => p.name).join(', ')}`,
      'ربط عدة جداول في استعلام واحد عبر المفاتيح الخارجية.',
      'Several tables joined in one query through foreign keys.',
      { kind: 'join', base: src(joinBase), joins, columns: joinColumns(joins, parents), limit: 20 });
  }

  // Q13 LEFT JOIN parent -> child (parents without children still appear)
  if (childEdge) {
    const parentDisplay = displayColumn(parent) ?? parent.columns[0]!;
    const childDisplay = displayColumn(child) ?? child.columns[0]!;
    add('join', `كل ${parent.name} مع ${child.name} المرتبطة (LEFT JOIN)`,
      `All ${parent.name} with related ${child.name} (LEFT JOIN)`,
      'LEFT JOIN يُبقي صفوف الأب حتى لو لم يوجد ابن مرتبط.',
      'LEFT JOIN keeps parent rows even without a matching child.',
      {
        kind: 'join', base: src(parent),
        joins: [{
          source: { alias: 'c', table: child.name }, type: 'LEFT',
          leftSource: 't', leftColumn: childEdge.parentColumn, rightColumn: childEdge.childColumn,
        }],
        columns: [
          { source: 't', column: parentDisplay.name, alias: `${parent.name}_${parentDisplay.name}` },
          { source: 'c', column: childDisplay.name, alias: `${child.name}_${childDisplay.name}` },
        ],
        limit: 25,
      });
  } else {
    const { joins, parents } = buildJoins(1, 'LEFT');
    add('join', `LEFT JOIN على ${joinBase.name}`, `LEFT JOIN on ${joinBase.name}`,
      'LEFT JOIN يُبقي كل صفوف الجدول الأساسي.',
      'LEFT JOIN keeps every base-table row.',
      { kind: 'join', base: src(joinBase), joins, columns: joinColumns(joins, parents), limit: 20 });
  }

  // Q14 aggregate functions
  add('aggregate', `إحصائيات ${measure.name} في ${measureTable.name}`, `Statistics of ${measure.name} in ${measureTable.name}`,
    'دوال تجميعية: COUNT وSUM وAVG وMIN وMAX في استعلام واحد.',
    'Aggregate functions COUNT, SUM, AVG, MIN, MAX together.',
    {
      kind: 'aggregate', source: src(measureTable),
      aggregates: [
        { fn: 'COUNT', alias: 'record_count' },
        { fn: 'SUM', source: 't', column: measure.name, alias: `total_${measure.name}` },
        { fn: 'AVG', source: 't', column: measure.name, alias: `avg_${measure.name}` },
        { fn: 'MIN', source: 't', column: measure.name, alias: `min_${measure.name}` },
        { fn: 'MAX', source: 't', column: measure.name, alias: `max_${measure.name}` },
      ],
    });

  // Q15 COUNT DISTINCT aggregate
  add('aggregate', `عدد القيم الفريدة في ${catColumn.name}`, `Count of distinct ${catColumn.name} values`,
    'COUNT(DISTINCT ...) لحساب عدد القيم المختلفة.',
    'COUNT(DISTINCT ...) counts unique values.',
    {
      kind: 'aggregate', source: src(catTable),
      aggregates: [
        { fn: 'COUNT', alias: 'record_count' },
        { fn: 'COUNT', source: 't', column: catColumn.name, alias: `distinct_${catColumn.name}`, distinct: true },
      ],
    });

  // Q16 GROUP BY categorical
  {
    const groupMeasure = measureColumn(catTable);
    add('group-by', `تجميع ${catTable.name} حسب ${catColumn.name}`, `Group ${catTable.name} by ${catColumn.name}`,
      'GROUP BY مع COUNT لتلخيص كل مجموعة.',
      'GROUP BY with COUNT summarises each group.',
      {
        kind: 'groupBy', base: src(catTable),
        groupBy: [{ source: 't', column: catColumn.name, alias: catColumn.name }],
        aggregates: [
          { fn: 'COUNT', alias: 'record_count' },
          ...(groupMeasure
            ? [{ fn: 'AVG' as const, source: 't', column: groupMeasure.name, alias: `avg_${groupMeasure.name}` }]
            : []),
        ],
        orderBy: [{ alias: 'record_count', direction: 'DESC' }],
      });
  }

  // Q17 GROUP BY + HAVING (threshold chosen from data so rows survive)
  {
    const groupCounts = new Map<string, number>();
    if (ctx.data) {
      for (const row of rowsOf(ctx.data, catTable.name)) {
        const key = String(row[catColumn.name]);
        groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
      }
    }
    const maxCount = Math.max(2, ...groupCounts.values());
    const havingThreshold = Math.max(1, Math.floor(maxCount / 2));
    add('group-by', `مجموعات ${catColumn.name} التي يتجاوز عددها ${havingThreshold}`,
      `${catColumn.name} groups with more than ${havingThreshold} rows`,
      'HAVING لتصفية المجموعات بعد التجميع (بعكس WHERE قبل التجميع).',
      'HAVING filters groups after aggregation (unlike WHERE).',
      {
        kind: 'groupBy', base: src(catTable),
        groupBy: [{ source: 't', column: catColumn.name, alias: catColumn.name }],
        aggregates: [{ fn: 'COUNT', alias: 'record_count' }],
        having: { alias: 'record_count', op: '>', value: havingThreshold },
        orderBy: [{ alias: 'record_count', direction: 'DESC' }],
      });
  }

  // Q18 GROUP BY over a JOIN (per parent name), top 5
  if (childEdge) {
    const parentDisplay = displayColumn(parent) ?? parent.columns[0]!;
    const childMeasure = measureColumn(child);
    add('group-by', `عدد ${child.name} لكل ${parent.name} (الأعلى 5)`,
      `${child.name} count per ${parent.name} (top 5)`,
      'JOIN ثم GROUP BY على اسم الأب مع ترتيب وحد أعلى.',
      'JOIN then GROUP BY parent name, ordered, top 5.',
      {
        kind: 'groupBy', base: src(parent),
        joins: [{
          source: { alias: 'c', table: child.name }, type: 'LEFT',
          leftSource: 't', leftColumn: childEdge.parentColumn, rightColumn: childEdge.childColumn,
        }],
        groupBy: [{ source: 't', column: parentDisplay.name, alias: `${parent.name}_${parentDisplay.name}` }],
        aggregates: [
          { fn: 'COUNT', source: 'c', column: childEdge.childColumn, alias: `${child.name}_count` },
          ...(childMeasure
            ? [{ fn: 'AVG' as const, source: 'c', column: childMeasure.name, alias: `avg_${childMeasure.name}` }]
            : []),
        ],
        orderBy: [{ alias: `${child.name}_count`, direction: 'DESC' }],
        limit: 5,
      });
  } else {
    add('group-by', `أعلى مجموعات ${catColumn.name} في ${catTable.name}`,
      `Top ${catColumn.name} groups in ${catTable.name}`,
      'GROUP BY مع ترتيب تنازلي وLIMIT.',
      'GROUP BY ordered descending with LIMIT.',
      {
        kind: 'groupBy', base: src(catTable),
        groupBy: [{ source: 't', column: catColumn.name, alias: catColumn.name }],
        aggregates: [{ fn: 'COUNT', alias: 'record_count' }],
        orderBy: [{ alias: 'record_count', direction: 'DESC' }],
        limit: 5,
      });
  }

  // Q19 subquery IN
  if (childEdge) {
    const parentDisplay = displayColumn(parent);
    const parentCat = categoricalColumn(parent);
    const subCondition: QueryCondition[] = parentDisplay && columnKind(parentDisplay) === 'text'
      ? [{ source: 's', column: parentDisplay.name, op: 'LIKE', value: `${(distinctValues(ctx, parent.name, parentDisplay.name).map(String)[0] ?? 'A').slice(0, 3)}%` }]
      : parentCat
        ? [{ source: 's', column: parentCat.name, op: '=', value: categoricalValue(ctx, parent, parentCat) }]
        : [];
    add('subquery', `${child.name} المرتبطة بـ ${parent.name} مطابقة لشرط (استعلام فرعي IN)`,
      `${child.name} linked to matching ${parent.name} (IN subquery)`,
      'استعلام فرعي داخل IN: الاستعلام الداخلي يحدد المفاتيح والخارجي يعرض السجلات.',
      'IN subquery: the inner query picks keys, the outer shows rows.',
      {
        kind: 'subqueryIn', source: src(child), columns: keyItems('t', child),
        column: childEdge.childColumn,
        subSource: { alias: 's', table: parent.name }, subColumn: childEdge.parentColumn,
        subWhere: subCondition, limit: 20,
      });
  } else {
    const pk = primaryKeyColumns(catTable)[0] ?? catTable.columns[0]!;
    add('subquery', `استعلام فرعي IN على ${catTable.name}`, `IN subquery on ${catTable.name}`,
      'استعلام فرعي داخل IN على نفس الجدول.',
      'IN subquery on the same table.',
      {
        kind: 'subqueryIn', source: src(catTable), columns: keyItems('t', catTable),
        column: pk.name,
        subSource: { alias: 's', table: catTable.name }, subColumn: pk.name,
        subWhere: [{ source: 's', column: catColumn.name, op: '=', value: categoricalValue(ctx, catTable, catColumn) }],
        limit: 20,
      });
  }

  // Q20 scalar subquery: above average. EXISTS/UNION variants are
  // available separately via generateExtraQueries().
  add('subquery', `${measureTable.name} حيث ${measure.name} أعلى من المتوسط`,
    `${measureTable.name} where ${measure.name} is above average`,
    'استعلام فرعي قياسي (Scalar) يحسب المتوسط ثم يقارن كل صف به.',
    'Scalar subquery computes the average, then each row is compared to it.',
    {
      kind: 'subqueryScalar', source: src(measureTable), columns: keyItems('t', measureTable),
      column: measure.name, fn: 'AVG', op: '>', limit: 20,
    });

  return queries.slice(0, 20);
}

/**
 * Alternative twentieth-style queries (EXISTS + UNION) for callers that want
 * them in addition to the core 20. Kept separate so generateQueries always
 * returns the documented category mix.
 */
export function generateExtraQueries(model: SchemaModel, options: GenerateQueriesOptions = {}): GeneratedQuery[] {
  const physical = physicalSchemaOf(model);
  const tables = usableTables(physical);
  if (tables.length === 0) return [];
  const edges = foreignKeyEdges(physical).filter((e) => e.child.id !== e.parent.id);
  const ctx: QueryContext = { tables, edges, ...(options.data ? { data: options.data } : {}) };
  const extras: GeneratedQuery[] = [];
  const parent = parentTable(tables, edges);
  const childEdge = parent ? edges.find((e) => e.parent.id === parent.id) : undefined;
  if (parent && childEdge) {
    const child = childEdge.child;
    const childMeasure = measureColumn(child);
    const childCat = categoricalColumn(child);
    const childWhere: QueryCondition[] = childMeasure
      ? [{ source: 'c', column: childMeasure.name, op: '>', value: numericThreshold(ctx, child, childMeasure) }]
      : childCat
        ? [{ source: 'c', column: childCat.name, op: '=', value: categoricalValue(ctx, child, childCat) }]
        : [];
    extras.push(makeQuery(20, 'subquery',
      `${parent.name} التي لديها ${child.name} مطابقة (EXISTS)`,
      `${parent.name} having matching ${child.name} (EXISTS)`,
      'EXISTS المترابط يتحقق من وجود صف ابن مطابق لكل أب.',
      'Correlated EXISTS checks for a matching child row per parent.',
      {
        kind: 'subqueryExists', source: { alias: 't', table: parent.name },
        columns: keyItems('t', parent),
        childSource: { alias: 'c', table: child.name },
        childFkColumn: childEdge.childColumn, parentColumn: childEdge.parentColumn,
        childWhere, limit: 20,
      }));
  }
  const textTables = tables.filter((t) => textColumn(t));
  if (textTables.length >= 2) {
    const [left, right] = [textTables[0]!, textTables[1]!];
    extras.push(makeQuery(21, 'set-operation',
      `دمج قيم ${textColumn(left)!.name} و ${textColumn(right)!.name} بـ UNION`,
      `Combine ${textColumn(left)!.name} and ${textColumn(right)!.name} with UNION`,
      'UNION يدمج نتائج استعلامين ويزيل التكرار.',
      'UNION merges two result sets and removes duplicates.',
      {
        kind: 'union',
        left: { source: { alias: 't', table: left.name }, column: textColumn(left)!.name, alias: 'value' },
        right: { source: { alias: 't', table: right.name }, column: textColumn(right)!.name, alias: 'value' },
        limit: 30,
      }));
  }
  return extras;
}

/** queries.sql content: bilingual comment header per query. */
export function generateQueriesSql(queries: GeneratedQuery[]): string {
  const blocks = queries.map(
    (query) =>
      `-- ${query.id} [${query.category}] ${query.titleAr}\n` +
      `-- ${query.titleEn}\n` +
      `-- شرح: ${query.explanationAr}\n` +
      `-- Explanation: ${query.explanationEn}\n` +
      query.sql,
  );
  return `-- Categorised queries generated by ERDForge (${queries.length} queries)\n-- استعلامات مصنفة ومشروحة مولّدة من السكيما الفعلية\n\n${blocks.join('\n\n')}\n`;
}

/**
 * Seeded, referentially-consistent sample data generation.
 *
 * Rows are generated table-by-table in topological order (parents first),
 * foreign keys always point at already-generated parent rows, primary /
 * unique keys are de-duplicated, enum values come from the declared set,
 * and values are shaped by column name + type so they read realistically
 * (emails look like emails, prices like prices, birth dates like dates).
 * The same seed always produces byte-identical output.
 */
import type { SchemaModel } from '../model/types';
import {
  columnKind,
  enumValuesOf,
  foreignKeyEdges,
  orderTables,
  physicalSchemaOf,
  quoteIdent,
  typeParams,
  type PhysicalColumn,
  type PhysicalTable,
} from './schemaGraph';

export type SampleValue = string | number | boolean | null;
export type SampleRow = Record<string, SampleValue>;

export interface SampleTableData {
  tableId: string;
  tableName: string;
  columns: string[];
  rows: SampleRow[];
}

export interface SampleDataSet {
  seed: string;
  /** Table names in safe insertion order (parents before children). */
  insertionOrder: string[];
  /** True when FK cycles forced a non-topological order. */
  cyclic: boolean;
  tables: SampleTableData[];
}

export interface SampleDataOptions {
  /** Fixed seed for reproducible data. Default: "erdforge". */
  seed?: number | string;
  /** Rows for every table (overrides the per-kind defaults). */
  rowsPerTable?: number;
  /** Per-table row counts by table name. */
  rowsByTable?: Record<string, number>;
  minRows?: number;
  maxRows?: number;
}

/* ------------------------------------------------------------------ */
/* Seeded RNG (mulberry32 over a string hash)                          */
/* ------------------------------------------------------------------ */

export function hashSeed(seed: number | string): number {
  const text = String(seed);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export class SeededRandom {
  private state: number;

  constructor(seed: number | string) {
    this.state = hashSeed(seed) || 1;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  shuffle<T>(items: T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  }
}

/* ------------------------------------------------------------------ */
/* Realistic value pools                                               */
/* ------------------------------------------------------------------ */

const FIRST_NAMES_MALE = [
  'Ahmed', 'Mohamed', 'Omar', 'Youssef', 'Karim', 'Ali', 'Hassan', 'Tarek',
  'John', 'Michael', 'David', 'James',
];
const FIRST_NAMES_FEMALE = [
  'Fatma', 'Mariam', 'Nour', 'Salma', 'Hana', 'Laila', 'Dina', 'Mona',
  'Sarah', 'Emma', 'Olivia', 'Sophia',
];
const LAST_NAMES = [
  'Hassan', 'Ibrahim', 'Mahmoud', 'Ali', 'Khalil', 'Nasser', 'Farouk',
  'Aziz', 'Mansour', 'Shawky', 'Smith', 'Johnson', 'Brown', 'Taylor', 'Wilson',
];
const CITIES = ['Cairo', 'Alexandria', 'Giza', 'Mansoura', 'Tanta', 'Aswan', 'Luxor', 'Ismailia', 'Port Said', 'Zagazig'];
const COUNTRIES = ['Egypt', 'Saudi Arabia', 'UAE', 'Jordan', 'Kuwait', 'Morocco', 'Tunisia'];
const DEPARTMENTS = ['Computer Science', 'Information Systems', 'Mathematics', 'Physics', 'Engineering', 'Business Administration', 'Medicine', 'Pharmacy', 'Chemistry', 'Biology', 'Law', 'Arts', 'Agriculture', 'Dentistry', 'Nursing', 'Economics'];
const COURSE_TITLES = ['Database Systems', 'Data Structures', 'Operating Systems', 'Computer Networks', 'Software Engineering', 'Algorithms', 'Web Development', 'Artificial Intelligence', 'Calculus', 'Statistics', 'Machine Learning', 'Cyber Security', 'Compiler Design', 'Discrete Mathematics', 'Linear Algebra', 'Cloud Computing'];
const PRODUCT_WORDS = ['Notebook', 'Keyboard', 'Monitor', 'Headphones', 'Backpack', 'Desk Lamp', 'Water Bottle', 'Office Chair', 'USB Cable', 'Mouse Pad'];
const COMPANIES = ['Nile Tech', 'Delta Systems', 'Cairo Soft', 'Pyramid Labs', 'Sahara Digital', 'Medina Group'];
const STATUSES = ['active', 'pending', 'completed', 'cancelled', 'inactive'];
const STREETS = ['Tahrir Street', 'Nile Corniche', 'University Avenue', 'El-Gomhoreya Street', 'Ring Road', 'Corniche El-Nil'];
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'nova', 'prime', 'core', 'plus', 'pro', 'max', 'ultra'];

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

/* ------------------------------------------------------------------ */
/* Value generation                                                    */
/* ------------------------------------------------------------------ */

interface ValueContext {
  table: PhysicalTable;
  column: PhysicalColumn;
  rowIndex: number;
  rng: SeededRandom;
}

function truncate(value: string, column: PhysicalColumn): string {
  const { length } = typeParams(column);
  if (length && value.length > length) return value.slice(0, length);
  return value;
}

function textValue({ table, column, rowIndex, rng }: ValueContext): string {
  const name = column.name;
  const first = rng.pick(rowIndex % 2 === 0 ? FIRST_NAMES_MALE : FIRST_NAMES_FEMALE);
  const last = rng.pick(LAST_NAMES);
  let value: string;
  if (/e_?mail/.test(name)) {
    value = `${first.toLowerCase()}.${last.toLowerCase()}${rowIndex + 1}@example.com`;
  } else if (/phone|mobile|tel/.test(name)) {
    value = `+20 1${rng.pick(['0', '1', '2', '5'])}${rng.int(10000000, 99999999)}`;
  } else if (/first_name/.test(name)) value = first;
  else if (/last_name|surname|family_name/.test(name)) value = last;
  else if (/(^|_)name$|full_name|student_name|customer_name|employee_name|author/.test(name)) {
    // Entity-flavoured names: departments/courses/products get their own pools.
    if (/department|dept|faculty/.test(table.name) || /department|dept/.test(name)) value = DEPARTMENTS[rowIndex % DEPARTMENTS.length]!;
    else if (/course|subject|module/.test(table.name) || /course|subject/.test(name)) value = COURSE_TITLES[rowIndex % COURSE_TITLES.length]!;
    else if (/product|item/.test(table.name)) value = `${rng.pick(PRODUCT_WORDS)} ${rng.pick(WORDS).toUpperCase()}-${rowIndex + 1}`;
    else if (/company|supplier|vendor|publisher/.test(table.name)) value = COMPANIES[rowIndex % COMPANIES.length]!;
    else value = `${first} ${last}`;
  } else if (/title/.test(name)) {
    value = /course|subject/.test(table.name) ? COURSE_TITLES[rowIndex % COURSE_TITLES.length]! : `${rng.pick(COURSE_TITLES)} — Part ${rng.int(1, 4)}`;
  } else if (/building/.test(name)) value = `Building ${rng.pick(['A', 'B', 'C', 'D'])}`;
  else if (/city/.test(name)) value = rng.pick(CITIES);
  else if (/country/.test(name)) value = rng.pick(COUNTRIES);
  else if (/address|street/.test(name)) value = `${rng.int(1, 180)} ${rng.pick(STREETS)}, ${rng.pick(CITIES)}`;
  else if (/status|state/.test(name)) value = rng.pick(STATUSES);
  else if (/gender|sex/.test(name)) value = rowIndex % 2 === 0 ? 'male' : 'female';
  else if (/user_?name|login/.test(name)) value = `${first.toLowerCase()}${last.toLowerCase()}${rowIndex + 1}`;
  else if (/password|hash/.test(name)) value = `$2y$10$${Array.from({ length: 22 }, () => rng.pick('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./'.split(''))).join('')}`;
  else if (/url|website|link/.test(name)) value = `https://example.com/${table.name}/${rowIndex + 1}`;
  else if (/code|sku|isbn|barcode|reference|serial/.test(name)) {
    value = `${table.name.slice(0, 3).toUpperCase()}-${1000 + rowIndex * 7 + rng.int(0, 5)}`;
  } else if (/department|dept|faculty|major/.test(name)) value = rng.pick(DEPARTMENTS);
  else if (/description|notes?|comment|summary|bio/.test(name)) {
    value = `Sample ${name.replace(/_/g, ' ')} for ${table.name.replace(/_/g, ' ')} record ${rowIndex + 1}.`;
  } else if (/type|category|kind|level|classification|role/.test(name)) {
    value = rng.pick(['standard', 'premium', 'basic', 'advanced', 'general']);
  } else if (/semester|term/.test(name)) value = rng.pick(['Fall', 'Spring', 'Summer']);
  else if (/grade|letter/.test(name)) value = rng.pick(['A', 'B', 'C', 'D', 'F']);
  else if (/currency/.test(name)) value = rng.pick(['EGP', 'USD', 'EUR']);
  else if (/language|locale/.test(name)) value = rng.pick(['ar', 'en']);
  else {
    value = `${name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())} ${rowIndex + 1}`;
  }
  return truncate(value, column);
}

function numericValue({ column, rowIndex, rng }: ValueContext): number {
  const name = column.name;
  const kind = columnKind(column);
  let value: number;
  if (/gpa/.test(name)) value = Math.round((2 + rng.next() * 2) * 100) / 100;
  else if (/score|grade|mark|percent|percentage|discount/.test(name)) value = rng.int(35, 100);
  else if (/age/.test(name)) value = rng.int(18, 65);
  else if (/year/.test(name)) value = rng.int(2020, 2026);
  else if (/price|cost|amount|salary|total|balance|fee|payment|revenue|budget/.test(name)) {
    value = Math.round((50 + rng.next() * 4950) * 100) / 100;
  } else if (/quantity|qty|count|stock|units|seats|capacity/.test(name)) value = rng.int(1, 120);
  else if (/credits?|hours?/.test(name)) value = rng.pick([1, 2, 3, 3, 4]);
  else if (/rating|rate/.test(name)) value = Math.round((1 + rng.next() * 4) * 10) / 10;
  else if (/level|semester|term|floor|priority/.test(name)) value = rng.int(1, 8);
  else if (kind === 'decimal') value = Math.round(rng.next() * 1000 * 100) / 100;
  else value = rng.int(1, 500) + rowIndex;

  if (kind === 'integer') value = Math.round(value);
  const { precision, scale } = typeParams(column);
  if (kind === 'decimal' && precision !== undefined) {
    const max = 10 ** Math.max(0, precision - (scale ?? 0)) - 1;
    value = Math.min(value, max);
    value = Number(value.toFixed(scale ?? 2));
  }
  if (/^TINYINT/i.test(column.dataType)) value = Math.min(127, Math.max(0, Math.round(value)));
  return value;
}

function dateValue({ column, rng }: ValueContext): string {
  const name = column.name;
  if (/birth|dob/.test(name)) return isoDate(rng.int(1996, 2007), rng.int(1, 12), rng.int(1, 28));
  if (/expir|due|end/.test(name)) return isoDate(rng.int(2026, 2028), rng.int(1, 12), rng.int(1, 28));
  return isoDate(rng.int(2022, 2026), rng.int(1, 12), rng.int(1, 28));
}

function scalarValue(ctx: ValueContext): SampleValue {
  const { column, rng, rowIndex } = ctx;
  const kind = columnKind(column);
  switch (kind) {
    case 'enum': {
      const values = enumValuesOf(column);
      if (!values.length) return textValue(ctx);
      if (/gender|sex/.test(column.name)) {
        const wanted = rowIndex % 2 === 0 ? 'male' : 'female';
        return values.find((v) => v.toLowerCase() === wanted) ?? values[rowIndex % values.length]!;
      }
      return values[rowIndex % values.length]!;
    }
    case 'boolean':
      return rng.chance(0.65);
    case 'integer':
    case 'decimal':
      return numericValue(ctx);
    case 'date':
      return dateValue(ctx);
    case 'datetime':
      return `${dateValue(ctx)} ${pad(rng.int(8, 20))}:${pad(rng.int(0, 59))}:00`;
    case 'time':
      return `${pad(rng.int(8, 20))}:${pad(rng.int(0, 59))}:00`;
    case 'uuid': {
      const hex = (n: number) => Array.from({ length: n }, () => rng.pick('0123456789abcdef'.split(''))).join('');
      return `${hex(8)}-${hex(4)}-4${hex(3)}-${rng.pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;
    }
    case 'json':
      return JSON.stringify({ sample: true, index: rowIndex + 1 });
    case 'blob':
      return `sample-binary-${rowIndex + 1}`;
    default:
      return textValue(ctx);
  }
}

/** Make a value unique within its column by suffixing / offsetting. */
function uniquify(value: SampleValue, column: PhysicalColumn, attempt: number): SampleValue {
  if (typeof value === 'number') return value + attempt * 1000;
  if (typeof value === 'string') {
    if (value.includes('@')) {
      const [local, domain] = value.split('@');
      return truncate(`${local}.${attempt}@${domain}`, column);
    }
    return truncate(`${value} ${attempt}`, column);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Main generator                                                      */
/* ------------------------------------------------------------------ */

function defaultRowCount(table: PhysicalTable, options: SampleDataOptions): number {
  const explicit = options.rowsByTable?.[table.name] ?? options.rowsPerTable;
  if (explicit !== undefined) return Math.max(0, Math.floor(explicit));
  const min = options.minRows ?? 8;
  const max = options.maxRows ?? 15;
  // Junction/associative tables get more rows so joins/aggregates look alive;
  // root tables a few less so children can repeat parents realistically.
  const base = table.kind === 'associative' || table.foreignKeys.length >= 2 ? 15 : table.foreignKeys.length === 0 ? 10 : 12;
  return Math.min(max, Math.max(min, base));
}

export function generateSampleData(model: SchemaModel, options: SampleDataOptions = {}): SampleDataSet {
  const seed = String(options.seed ?? 'erdforge');
  const rng = new SeededRandom(seed);
  const physical = physicalSchemaOf(model);
  const { ordered, cyclic } = orderTables(physical);
  const edges = foreignKeyEdges(physical);

  const generated = new Map<string, SampleTableData>();
  // Deferred FK patches for cyclic / self references resolved after all tables exist.
  const deferred: Array<{ table: SampleTableData; row: SampleRow; column: string; parentName: string; parentColumn: string; nullable: boolean }> = [];

  for (const table of ordered) {
    const tableEdges = edges.filter((edge) => edge.child.id === table.id);
    // A table whose PK is entirely FK (subtype / junction) cannot have more
    // distinct rows than the available parent-key combinations.
    let rowCount = defaultRowCount(table, options);
    const pkColumns = table.columns.filter((c) => c.isPK);
    const pkFkEdges = tableEdges.filter((edge) => pkColumns.some((c) => c.name === edge.childColumn));
    if (pkColumns.length > 0 && pkFkEdges.length === pkColumns.length) {
      const combos = pkFkEdges.reduce((product, edge) => {
        const parent = generated.get(edge.parent.name);
        const distinct = parent ? new Set(parent.rows.map((row) => String(row[edge.parentColumn]))).size : rowCount;
        return product * Math.max(1, distinct);
      }, 1);
      rowCount = Math.min(rowCount, combos);
    }

    const rows: SampleRow[] = [];
    const seenPk = new Set<string>();
    const seenUnique = new Map<string, Set<string>>();
    for (const column of table.columns) {
      if (column.isUnique && !column.isPK) seenUnique.set(column.name, new Set());
    }
    // Shuffled parent pools give varied but reproducible FK assignment.
    const parentPools = new Map<string, SampleValue[]>();
    for (const edge of tableEdges) {
      const parent = generated.get(edge.parent.name);
      if (parent && edge.parent.id !== table.id) {
        parentPools.set(edge.childColumn, rng.shuffle(parent.rows.map((row) => row[edge.parentColumn] ?? null)));
      }
    }

    // For junction/subtype tables, enumerate shuffled parent-key combinations
    // so composite PKs never collide while coverage stays varied.
    let pkCombos: Array<Record<string, SampleValue>> | null = null;
    if (pkFkEdges.length > 0 && pkFkEdges.length === pkColumns.length) {
      let combos: Array<Record<string, SampleValue>> = [{}];
      for (const edge of pkFkEdges) {
        const pool = [...new Set(parentPools.get(edge.childColumn) ?? [])];
        if (pool.length === 0) { combos = []; break; }
        const next: Array<Record<string, SampleValue>> = [];
        for (const combo of combos) {
          for (const value of pool) {
            next.push({ ...combo, [edge.childColumn]: value });
            if (next.length >= 5000) break;
          }
          if (next.length >= 5000) break;
        }
        combos = next;
      }
      pkCombos = rng.shuffle(combos);
      rowCount = Math.min(rowCount, pkCombos.length);
    }

    let guard = 0;
    let collisionOffset = 0;
    while (rows.length < rowCount && guard < rowCount * 40 + 40) {
      guard += 1;
      const rowIndex = rows.length;
      const row: SampleRow = {};
      for (const column of table.columns) {
        const edge = tableEdges.find((candidate) => candidate.childColumn === column.name);
        if (pkCombos && column.name in (pkCombos[rowIndex] ?? {})) {
          row[column.name] = pkCombos[rowIndex]![column.name] ?? null;
          continue;
        }
        if (edge && edge.parent.id !== table.id) {
          const pool = parentPools.get(column.name) ?? [];
          if (pool.length === 0) {
            row[column.name] = null;
          } else if (column.isNullable && !column.isPK && rng.chance(0.12)) {
            row[column.name] = null;
          } else {
            // Round-robin over the shuffled pool: every parent gets children.
            row[column.name] = pool[(rowIndex + collisionOffset + Math.floor(rowIndex / Math.max(1, pool.length))) % pool.length] ?? null;
          }
          continue;
        }
        if (edge && edge.parent.id === table.id) {
          // Self reference: point at an earlier row of the same table.
          if (rows.length === 0) {
            row[column.name] = column.isNullable || !column.isPK ? null : scalarValue({ table, column, rowIndex, rng });
            if (!column.isNullable && column.isPK) {
              // PK+self-FK root row references itself once its key is known (patched below).
              deferred.push({ table: undefined as never, row, column: column.name, parentName: table.name, parentColumn: edge.parentColumn, nullable: false });
            }
          } else {
            const earlier = rows[rng.int(0, rows.length - 1)]!;
            row[column.name] = earlier[edge.parentColumn] ?? null;
          }
          continue;
        }
        if (column.isPK && columnKind(column) === 'integer') {
          row[column.name] = rowIndex + 1;
          continue;
        }
        if (column.isPK && (columnKind(column) === 'text' || columnKind(column) === 'uuid')) {
          row[column.name] =
            columnKind(column) === 'uuid'
              ? scalarValue({ table, column, rowIndex, rng })
              : truncate(`${table.name.slice(0, 3).toUpperCase()}-${1001 + rowIndex}`, column);
          continue;
        }
        if (column.isNullable && !column.isPK && rng.chance(0.12)) {
          row[column.name] = null;
          continue;
        }
        let value = scalarValue({ table, column, rowIndex, rng });
        const uniqueSet = seenUnique.get(column.name);
        if (uniqueSet && value !== null) {
          let attempt = 2;
          while (uniqueSet.has(String(value)) && attempt < 60) {
            value = uniquify(scalarValue({ table, column, rowIndex, rng }), column, attempt);
            attempt += 1;
          }
          uniqueSet.add(String(value));
        }
        row[column.name] = value;
      }

      if (pkColumns.length > 0) {
        const key = pkColumns.map((c) => String(row[c.name])).join(' ');
        if (seenPk.has(key)) {
          // Junction collision: shift FK assignment and try another combination.
          collisionOffset += 1;
          continue;
        }
        seenPk.add(key);
      }
      rows.push(row);
    }

    const data: SampleTableData = {
      tableId: table.id,
      tableName: table.name,
      columns: table.columns.map((c) => c.name),
      rows,
    };
    generated.set(table.name, data);
    // Fix deferred entries that pointed at this table's rows.
    for (const patch of deferred) if (!patch.table) patch.table = data;
  }

  // Resolve deferred (cyclic / self-PK) references now that parents exist.
  for (const patch of deferred) {
    const parent = generated.get(patch.parentName);
    if (!parent || parent.rows.length === 0) continue;
    if (patch.row[patch.column] === null || patch.row[patch.column] === undefined) {
      patch.row[patch.column] = patch.nullable ? null : parent.rows[0]![patch.parentColumn] ?? null;
    }
  }

  const tables = ordered.map((table) => generated.get(table.name)!).filter(Boolean);
  return { seed, insertionOrder: tables.map((t) => t.tableName), cyclic, tables };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

export interface SampleDataIssue {
  table: string;
  column?: string;
  message: string;
}

/** Verify PK uniqueness, unique columns, NOT NULL, enums and FK integrity. */
export function validateSampleData(model: SchemaModel, data: SampleDataSet): SampleDataIssue[] {
  const physical = physicalSchemaOf(model);
  const edges = foreignKeyEdges(physical);
  const issues: SampleDataIssue[] = [];
  const byName = new Map(data.tables.map((t) => [t.tableName, t]));

  for (const table of physical.tables) {
    const tableData = byName.get(table.name);
    if (!tableData) continue;
    const pk = table.columns.filter((c) => c.isPK);
    const seenPk = new Set<string>();
    const seenUnique = new Map<string, Set<string>>();
    for (const row of tableData.rows) {
      if (pk.length) {
        const key = pk.map((c) => String(row[c.name])).join(' ');
        if (seenPk.has(key)) issues.push({ table: table.name, message: `Duplicate primary key (${key}).` });
        seenPk.add(key);
        for (const column of pk) {
          if (row[column.name] === null || row[column.name] === undefined) {
            issues.push({ table: table.name, column: column.name, message: 'Primary key column is NULL.' });
          }
        }
      }
      for (const column of table.columns) {
        const value = row[column.name];
        if (!column.isNullable && !column.isPK && (value === null || value === undefined)) {
          issues.push({ table: table.name, column: column.name, message: 'NOT NULL column is NULL.' });
        }
        if (column.isUnique && !column.isPK && value !== null && value !== undefined) {
          const set = seenUnique.get(column.name) ?? new Set<string>();
          if (set.has(String(value))) issues.push({ table: table.name, column: column.name, message: `Duplicate unique value ${String(value)}.` });
          set.add(String(value));
          seenUnique.set(column.name, set);
        }
        const allowed = enumValuesOf(column);
        if (allowed.length && value !== null && value !== undefined && !allowed.includes(String(value))) {
          issues.push({ table: table.name, column: column.name, message: `Value ${String(value)} is not in enum (${allowed.join(', ')}).` });
        }
      }
    }
  }

  for (const edge of edges) {
    const child = byName.get(edge.child.name);
    const parent = byName.get(edge.parent.name);
    if (!child || !parent) continue;
    const parentKeys = new Set(parent.rows.map((row) => String(row[edge.parentColumn])));
    for (const row of child.rows) {
      const value = row[edge.childColumn];
      if (value !== null && value !== undefined && !parentKeys.has(String(value))) {
        issues.push({
          table: edge.child.name,
          column: edge.childColumn,
          message: `Foreign key value ${String(value)} has no matching ${edge.parent.name}.${edge.parentColumn}.`,
        });
      }
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ */
/* INSERT SQL                                                          */
/* ------------------------------------------------------------------ */

export function sqlLiteral(value: SampleValue, column?: PhysicalColumn): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (column && columnKind(column) === 'blob') {
    const hex = [...new TextEncoder().encode(value)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `X'${hex}'`;
  }
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

export interface InsertSqlOptions {
  /** Wrap in a transaction. Default true. */
  transaction?: boolean;
  header?: boolean;
}

/** MySQL INSERT script in parent-before-child order. */
export function generateInsertSql(model: SchemaModel, data: SampleDataSet, options: InsertSqlOptions = {}): string {
  const physical = physicalSchemaOf(model);
  const columnByTable = new Map(
    physical.tables.map((table) => [table.name, new Map(table.columns.map((c) => [c.name, c]))]),
  );
  const lines: string[] = [];
  if (options.header !== false) {
    lines.push(
      '-- Sample data generated by ERDForge (seed: ' + data.seed + ')',
      '-- البيانات التجريبية مولّدة بترتيب يحترم المفاتيح الخارجية: الجداول الأب قبل الأبناء.',
      'SET NAMES utf8mb4;',
      '',
    );
  }
  if (data.cyclic) {
    lines.push('-- Note: cyclic foreign keys detected; checks are relaxed during load.', 'SET FOREIGN_KEY_CHECKS = 0;', '');
  }
  if (options.transaction !== false) lines.push('START TRANSACTION;', '');
  for (const table of data.tables) {
    if (table.rows.length === 0) {
      lines.push(`-- ${table.tableName}: no rows generated.`, '');
      continue;
    }
    const columns = columnByTable.get(table.tableName);
    lines.push(`-- ${table.tableName} (${table.rows.length} rows)`);
    lines.push(`INSERT INTO ${quoteIdent(table.tableName)} (${table.columns.map(quoteIdent).join(', ')}) VALUES`);
    const tuples = table.rows.map(
      (row) => `  (${table.columns.map((name) => sqlLiteral(row[name] ?? null, columns?.get(name))).join(', ')})`,
    );
    lines.push(`${tuples.join(',\n')};`, '');
  }
  if (options.transaction !== false) lines.push('COMMIT;');
  if (data.cyclic) lines.push('SET FOREIGN_KEY_CHECKS = 1;');
  return `${lines.join('\n')}\n`;
}

/** Convenience: generate data + its INSERT script in one call. */
export function generateSampleDataSql(
  model: SchemaModel,
  options: SampleDataOptions & InsertSqlOptions = {},
): { data: SampleDataSet; sql: string } {
  const data = generateSampleData(model, options);
  return { data, sql: generateInsertSql(model, data, options) };
}

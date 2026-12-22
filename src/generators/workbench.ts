/**
 * MySQL Workbench support.
 *
 * Primary, supported path: `generateWorkbenchSql` produces a clean MySQL
 * script (InnoDB, utf8mb4, named FK constraints + FK indexes, database
 * creation) that Workbench imports via
 *   File > Import > Reverse Engineer MySQL Create Script…
 * or Database > Reverse Engineer… against a live server.
 *
 * Experimental path: `generateExperimentalMwb` writes a .mwb archive
 * (ZIP containing document.mwb.xml in Workbench's GRT XML shape).
 * LIMITATION — read before relying on it: the .mwb/GRT format is not a
 * documented public interchange format. Real files also carry an embedded
 * SQLite cache (@db/data.db), per-struct `struct-checksum` values tied to
 * the exact Workbench version's metamodel, diagram layout objects and
 * datatype catalogue links. This generator emits the core catalog
 * (schema/tables/columns/indices/foreign keys) with deterministic GUIDs
 * but cannot guarantee that a given Workbench version will open it
 * without repair/rejection, and it contains no diagram layout. It is
 * therefore labelled experimental everywhere and is NOT included in the
 * project package unless explicitly requested. The SQL script above is
 * the reliable route into Workbench.
 */
import type { SchemaModel } from '../model/types';
import { sqlIdentifier } from '../exporters/physicalModel';
import {
  enumValuesOf,
  foreignKeyEdges,
  limitIdentifier,
  orderTables,
  physicalSchemaOf,
  quoteIdent,
  type PhysicalColumn,
  type PhysicalTable,
} from './schemaGraph';
import { generateInsertSql, generateSampleData, type SampleDataOptions } from './sampleData';
import { generateViews, type GeneratedView } from './views';
import { createZip } from './zip';

export interface WorkbenchSqlOptions {
  /** Database (schema) name. Defaults to a slug of the model name. */
  databaseName?: string;
  /** Emit DROP TABLE IF EXISTS before CREATE (reverse-order). Default true. */
  dropExisting?: boolean;
  /** Append sample-data INSERTs. Default false. */
  includeData?: boolean;
  sampleData?: SampleDataOptions;
  /** Append the 3 logical views. Default true. */
  includeViews?: boolean;
}

export function databaseNameFor(model: SchemaModel, override?: string): string {
  return limitIdentifier(override?.trim() || model.name || 'erdforge_db');
}

/** Sanitise a declared type into something MySQL Workbench accepts. */
export function mysqlColumnType(column: PhysicalColumn): string {
  const raw = column.dataType.trim().toUpperCase().replace(/\s+/g, ' ');
  const enums = enumValuesOf(column);
  if (enums.length && !raw.startsWith('ENUM') && !raw.startsWith('SET')) {
    return `ENUM(${enums.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')})`;
  }
  if (!/^[A-Z][A-Z0-9_ ]*(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s+UNSIGNED)?$/.test(raw) && !raw.startsWith('ENUM') && !raw.startsWith('SET')) {
    return 'VARCHAR(255)';
  }
  switch (raw) {
    case 'SERIAL': return 'BIGINT UNSIGNED';
    case 'JSONB': return 'JSON';
    case 'BOOLEAN': case 'BOOL': return 'TINYINT(1)';
    case 'UUID': return 'CHAR(36)';
    case 'STRING': return 'VARCHAR(255)';
    case 'INTEGER': return 'INT';
    case 'DOUBLE PRECISION': return 'DOUBLE';
    case '': return 'VARCHAR(255)';
    default: return raw;
  }
}

function defaultClause(column: PhysicalColumn): string {
  const value = column.defaultValue?.trim();
  if (!value) return '';
  if (/^(NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)$/i.test(value)) {
    return ` DEFAULT ${value.toUpperCase()}`;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return ` DEFAULT ${value}`;
  return ` DEFAULT '${value.replace(/'/g, "''")}'`;
}

function columnDefinition(column: PhysicalColumn): string {
  const parts = [quoteIdent(column.name), mysqlColumnType(column)];
  parts.push(column.isNullable && !column.isPK ? 'NULL' : 'NOT NULL');
  if (column.isUnique && !column.isPK) parts.push('UNIQUE');
  const def = defaultClause(column);
  if (def) parts.push(def.trim());
  if (column.notes) parts.push(`COMMENT '${column.notes.replace(/\\/g, '\\\\').replace(/'/g, "''").slice(0, 255)}'`);
  return parts.join(' ');
}

function createTableSql(table: PhysicalTable, tableNameById: Map<string, string>): string {
  const definitions = table.columns.map((column) => `  ${columnDefinition(column)}`);
  const pk = table.columns.filter((c) => c.isPK).map((c) => quoteIdent(c.name));
  if (pk.length) definitions.push(`  PRIMARY KEY (${pk.join(', ')})`);
  // Explicit index per FK column: Workbench shows the relationship cleanly
  // and MySQL does not need to invent an index name.
  for (const fk of table.foreignKeys) {
    const indexName = limitIdentifier(`idx_${table.name}_${fk.columns.join('_')}`);
    definitions.push(`  KEY ${quoteIdent(indexName)} (${fk.columns.map(quoteIdent).join(', ')})`);
  }
  for (const column of table.columns) {
    if (column.isIndexed && !column.isPK && !column.isUnique && !table.foreignKeys.some((fk) => fk.columns.includes(column.name))) {
      definitions.push(`  KEY ${quoteIdent(limitIdentifier(`idx_${table.name}_${column.name}`))} (${quoteIdent(column.name)})`);
    }
  }
  for (const fk of table.foreignKeys) {
    const parentName = tableNameById.get(fk.targetEntityId) ?? fk.targetEntityId;
    definitions.push(
      `  CONSTRAINT ${quoteIdent(limitIdentifier(fk.name))} FOREIGN KEY (${fk.columns.map(quoteIdent).join(', ')})` +
        ` REFERENCES ${quoteIdent(parentName)} (${fk.targetColumns.map(quoteIdent).join(', ')})` +
        ` ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
    );
  }
  const comment = table.notes ? `\nCOMMENT = '${table.notes.replace(/'/g, "''").slice(0, 255)}'` : '';
  return (
    `CREATE TABLE ${quoteIdent(table.name)} (\n${definitions.join(',\n')}\n)` +
    ` ENGINE = InnoDB\nDEFAULT CHARACTER SET = utf8mb4\nCOLLATE = utf8mb4_unicode_ci${comment};`
  );
}

/**
 * Clean MySQL script for Workbench Reverse Engineer / forward execution.
 * Tables are created parents-first; FK constraints are named; charset and
 * engine are explicit on every table.
 */
export function generateWorkbenchSql(model: SchemaModel, options: WorkbenchSqlOptions = {}): string {
  const physical = physicalSchemaOf(model);
  const { ordered } = orderTables(physical);
  const database = databaseNameFor(model, options.databaseName);
  const tableNameById = new Map(physical.tables.map((t) => [t.id, t.name]));
  const lines: string[] = [
    '-- MySQL Workbench script generated by ERDForge',
    `-- Schema: ${model.name}`,
    '-- Import in Workbench: File > Import > Reverse Engineer MySQL Create Script…',
    '-- الاستيراد في Workbench من قائمة File ثم Import ثم Reverse Engineer MySQL Create Script',
    '',
    'SET @OLD_UNIQUE_CHECKS = @@UNIQUE_CHECKS, UNIQUE_CHECKS = 0;',
    'SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS = 0;',
    "SET @OLD_SQL_MODE = @@SQL_MODE, SQL_MODE = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';",
    '',
    `CREATE DATABASE IF NOT EXISTS ${quoteIdent(database)} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
    `USE ${quoteIdent(database)};`,
    '',
  ];
  if (options.dropExisting !== false) {
    for (const table of [...ordered].reverse()) lines.push(`DROP TABLE IF EXISTS ${quoteIdent(table.name)};`);
    if (ordered.length) lines.push('');
  }
  for (const table of ordered) {
    lines.push(`-- Table ${quoteIdent(database)}.${quoteIdent(table.name)}`, createTableSql(table, tableNameById), '');
  }
  if (options.includeViews !== false) {
    const views: GeneratedView[] = generateViews(model);
    if (views.length) {
      lines.push('-- Logical views', ...views.map((view) => `${view.sql}\n`));
    }
  }
  lines.push(
    'SET SQL_MODE = @OLD_SQL_MODE;',
    'SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;',
    'SET UNIQUE_CHECKS = @OLD_UNIQUE_CHECKS;',
    '',
  );
  if (options.includeData) {
    const data = generateSampleData(model, options.sampleData);
    lines.push(generateInsertSql(model, data));
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* Experimental .mwb                                                   */
/* ------------------------------------------------------------------ */

export const MWB_EXPERIMENTAL_WARNING =
  'Experimental: the .mwb GRT format is undocumented and version-sensitive ' +
  '(struct checksums, embedded @db/data.db cache, diagram layout). ' +
  'Workbench may reject or repair this file. Prefer workbench.sql via ' +
  'Reverse Engineer MySQL Create Script.';

function deterministicGuid(seed: string): string {
  let h1 = 2166136261;
  let h2 = 42424242;
  for (let i = 0; i < seed.length; i += 1) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 16777619);
    h2 = Math.imul(h2 ^ seed.charCodeAt(i), 2654435761);
  }
  const hex = (value: number, width: number) => (value >>> 0).toString(16).toUpperCase().padStart(width, '0').slice(-width);
  return `{${hex(h1, 8)}-${hex(h2, 4)}-4${hex(h1 ^ h2, 3)}-A${hex(h2 ^ 0x9e37, 3)}-${hex(h1, 8)}${hex(h2, 4)}}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const GRT_DATATYPES: Record<string, string> = {
  INT: 'com.mysql.rdbms.mysql.datatype.int',
  INTEGER: 'com.mysql.rdbms.mysql.datatype.int',
  BIGINT: 'com.mysql.rdbms.mysql.datatype.bigint',
  SMALLINT: 'com.mysql.rdbms.mysql.datatype.smallint',
  TINYINT: 'com.mysql.rdbms.mysql.datatype.tinyint',
  VARCHAR: 'com.mysql.rdbms.mysql.datatype.varchar',
  CHAR: 'com.mysql.rdbms.mysql.datatype.char',
  TEXT: 'com.mysql.rdbms.mysql.datatype.text',
  DECIMAL: 'com.mysql.rdbms.mysql.datatype.decimal',
  NUMERIC: 'com.mysql.rdbms.mysql.datatype.decimal',
  FLOAT: 'com.mysql.rdbms.mysql.datatype.float',
  DOUBLE: 'com.mysql.rdbms.mysql.datatype.double',
  DATE: 'com.mysql.rdbms.mysql.datatype.date',
  DATETIME: 'com.mysql.rdbms.mysql.datatype.datetime',
  TIMESTAMP: 'com.mysql.rdbms.mysql.datatype.timestamp',
  TIME: 'com.mysql.rdbms.mysql.datatype.time',
  BOOLEAN: 'com.mysql.rdbms.mysql.datatype.tinyint',
  BOOL: 'com.mysql.rdbms.mysql.datatype.tinyint',
  JSON: 'com.mysql.rdbms.mysql.datatype.json',
  BLOB: 'com.mysql.rdbms.mysql.datatype.blob',
  ENUM: 'com.mysql.rdbms.mysql.datatype.enum',
};

function grtDatatype(column: PhysicalColumn): { id: string; length: number; precision: number; scale: number } {
  const type = mysqlColumnType(column);
  const base = type.match(/^[A-Z]+/)?.[0] ?? 'VARCHAR';
  const params = type.match(/\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/);
  const isDecimal = base === 'DECIMAL' || base === 'NUMERIC';
  return {
    id: GRT_DATATYPES[base] ?? GRT_DATATYPES.VARCHAR!,
    length: !isDecimal && params ? Number(params[1]) : -1,
    precision: isDecimal && params ? Number(params[1]) : -1,
    scale: isDecimal && params?.[2] ? Number(params[2]) : -1,
  };
}

/** document.mwb.xml content (GRT shape) for the experimental .mwb. */
export function generateMwbDocumentXml(model: SchemaModel, options: WorkbenchSqlOptions = {}): string {
  const physical = physicalSchemaOf(model);
  const { ordered } = orderTables(physical);
  const edges = foreignKeyEdges(physical);
  const database = databaseNameFor(model, options.databaseName);
  const schemaId = deterministicGuid(`schema:${database}`);
  const tableIds = new Map(ordered.map((t) => [t.id, deterministicGuid(`table:${t.name}`)]));
  const columnIds = new Map<string, string>();
  for (const table of ordered) {
    for (const column of table.columns) {
      columnIds.set(`${table.id}:${column.name}`, deterministicGuid(`column:${table.name}.${column.name}`));
    }
  }

  const columnXml = (table: PhysicalTable, column: PhysicalColumn): string => {
    const datatype = grtDatatype(column);
    const id = columnIds.get(`${table.id}:${column.name}`)!;
    return [
      `                    <value type="object" struct-name="db.mysql.Column" id="${id}">`,
      `                      <value type="int" key="autoIncrement">0</value>`,
      `                      <value type="string" key="expression"></value>`,
      `                      <value type="int" key="generated">0</value>`,
      `                      <value type="string" key="generatedStorage"></value>`,
      `                      <value type="string" key="characterSetName"></value>`,
      `                      <value type="list" content-type="object" content-struct-name="db.CheckConstraint" key="checks"/>`,
      `                      <value type="string" key="collationName"></value>`,
      `                      <value type="string" key="datatypeExplicitParams"></value>`,
      `                      <value type="string" key="defaultValue">${escapeXml(column.defaultValue ?? '')}</value>`,
      `                      <value type="int" key="defaultValueIsNull">${column.defaultValue ? 0 : 1}</value>`,
      `                      <value type="list" content-type="string" key="flags"/>`,
      `                      <value type="int" key="isNotNull">${column.isNullable && !column.isPK ? 0 : 1}</value>`,
      `                      <value type="int" key="length">${datatype.length}</value>`,
      `                      <value type="int" key="precision">${datatype.precision}</value>`,
      `                      <value type="int" key="scale">${datatype.scale}</value>`,
      `                      <link type="object" struct-name="db.SimpleDatatype" key="simpleType">${datatype.id}</link>`,
      `                      <value type="string" key="comment">${escapeXml(column.notes)}</value>`,
      `                      <value type="string" key="name">${escapeXml(column.name)}</value>`,
      `                      <value type="string" key="oldName">${escapeXml(column.name)}</value>`,
      `                      <link type="object" struct-name="GrtObject" key="owner">${tableIds.get(table.id)}</link>`,
      '                    </value>',
    ].join('\n');
  };

  const tableXml = (table: PhysicalTable): string => {
    const tableId = tableIds.get(table.id)!;
    const pkColumns = table.columns.filter((c) => c.isPK);
    const pkIndexId = deterministicGuid(`index:${table.name}.PRIMARY`);
    const fkXml = edges
      .filter((edge) => edge.child.id === table.id)
      .map((edge) => {
        const fkId = deterministicGuid(`fk:${edge.constraintName}`);
        return [
          `                    <value type="object" struct-name="db.mysql.ForeignKey" id="${fkId}">`,
          `                      <link type="object" struct-name="db.mysql.Table" key="referencedTable">${tableIds.get(edge.parent.id)}</link>`,
          '                      <value type="list" content-type="object" content-struct-name="db.Column" key="columns">',
          `                        <link type="object">${columnIds.get(`${table.id}:${edge.childColumn}`)}</link>`,
          '                      </value>',
          '                      <value type="list" content-type="object" content-struct-name="db.Column" key="referencedColumns">',
          `                        <link type="object">${columnIds.get(`${edge.parent.id}:${edge.parentColumn}`)}</link>`,
          '                      </value>',
          `                      <value type="string" key="deleteRule">${escapeXml(edge.onDelete)}</value>`,
          `                      <value type="string" key="updateRule">${escapeXml(edge.onUpdate)}</value>`,
          `                      <value type="string" key="name">${escapeXml(limitIdentifier(edge.constraintName))}</value>`,
          `                      <value type="string" key="oldName">${escapeXml(limitIdentifier(edge.constraintName))}</value>`,
          `                      <link type="object" struct-name="GrtObject" key="owner">${tableId}</link>`,
          '                    </value>',
        ].join('\n');
      })
      .join('\n');
    return [
      `                <value type="object" struct-name="db.mysql.Table" id="${tableId}">`,
      '                  <value type="list" content-type="object" content-struct-name="db.mysql.Column" key="columns">',
      table.columns.map((column) => columnXml(table, column)).join('\n'),
      '                  </value>',
      `                  <value type="string" key="tableEngine">InnoDB</value>`,
      '                  <value type="list" content-type="object" content-struct-name="db.mysql.ForeignKey" key="foreignKeys">',
      fkXml,
      '                  </value>',
      '                  <value type="list" content-type="object" content-struct-name="db.mysql.Index" key="indices">',
      ...(pkColumns.length
        ? [
            `                    <value type="object" struct-name="db.mysql.Index" id="${pkIndexId}">`,
            '                      <value type="list" content-type="object" content-struct-name="db.mysql.IndexColumn" key="columns">',
            ...pkColumns.map(
              (column) =>
                `                        <value type="object" struct-name="db.mysql.IndexColumn" id="${deterministicGuid(`idxcol:${table.name}.${column.name}`)}">` +
                `<link type="object" struct-name="db.Column" key="referencedColumn">${columnIds.get(`${table.id}:${column.name}`)}</link>` +
                '<value type="int" key="columnLength">0</value><value type="int" key="descend">0</value></value>',
            ),
            '                      </value>',
            '                      <value type="string" key="indexType">PRIMARY</value>',
            '                      <value type="int" key="isPrimary">1</value>',
            '                      <value type="string" key="name">PRIMARY</value>',
            `                      <link type="object" struct-name="GrtObject" key="owner">${tableId}</link>`,
            '                    </value>',
          ]
        : []),
      '                  </value>',
      ...(pkColumns.length
        ? [`                  <link type="object" struct-name="db.mysql.Index" key="primaryKey">${pkIndexId}</link>`]
        : []),
      `                  <value type="string" key="defaultCharacterSetName">utf8mb4</value>`,
      `                  <value type="string" key="defaultCollationName">utf8mb4_unicode_ci</value>`,
      `                  <value type="string" key="comment">${escapeXml(table.notes)}</value>`,
      `                  <value type="string" key="name">${escapeXml(table.name)}</value>`,
      `                  <value type="string" key="oldName">${escapeXml(table.name)}</value>`,
      `                  <link type="object" struct-name="GrtObject" key="owner">${schemaId}</link>`,
      '                </value>',
    ]
      .filter((line) => line !== '')
      .join('\n');
  };

  return [
    '<?xml version="1.0"?>',
    '<data grt_format="2.0" document_type="MySQL Workbench Model" version="1.4.4">',
    `  <!-- ${escapeXml(MWB_EXPERIMENTAL_WARNING)} -->`,
    `  <value type="object" struct-name="workbench.Document" id="${deterministicGuid(`doc:${database}`)}">`,
    '    <value type="list" content-type="object" content-struct-name="workbench.physical.Model" key="physicalModels">',
    `      <value type="object" struct-name="workbench.physical.Model" id="${deterministicGuid(`model:${database}`)}">`,
    `        <value type="object" struct-name="db.mysql.Catalog" id="${deterministicGuid(`catalog:${database}`)}" key="catalog">`,
    '          <value type="list" content-type="object" content-struct-name="db.mysql.Schema" key="schemata">',
    `            <value type="object" struct-name="db.mysql.Schema" id="${schemaId}">`,
    '              <value type="list" content-type="object" content-struct-name="db.mysql.Table" key="tables">',
    ordered.map(tableXml).join('\n'),
    '              </value>',
    '              <value type="list" content-type="object" content-struct-name="db.mysql.View" key="views"/>',
    '              <value type="string" key="defaultCharacterSetName">utf8mb4</value>',
    '              <value type="string" key="defaultCollationName">utf8mb4_unicode_ci</value>',
    `              <value type="string" key="name">${escapeXml(sqlIdentifier(database))}</value>`,
    `              <value type="string" key="oldName">${escapeXml(sqlIdentifier(database))}</value>`,
    '            </value>',
    '          </value>',
    '          <value type="string" key="name">default</value>',
    '        </value>',
    '        <value type="list" content-type="object" content-struct-name="workbench.physical.Diagram" key="diagrams"/>',
    '      </value>',
    '    </value>',
    '    <value type="object" struct-name="workbench.logical.Model" key="logicalModel">',
    '      <value type="list" content-type="object" content-struct-name="workbench.logical.Diagram" key="diagrams"/>',
    '    </value>',
    `    <value type="string" key="name">${escapeXml(model.name)}</value>`,
    '  </value>',
    '</data>',
    '',
  ].join('\n');
}

/**
 * EXPERIMENTAL .mwb bytes (ZIP with document.mwb.xml only — no embedded
 * @db/data.db cache and no diagram layout). See MWB_EXPERIMENTAL_WARNING.
 */
export function generateExperimentalMwb(model: SchemaModel, options: WorkbenchSqlOptions = {}): Uint8Array {
  return createZip([
    { name: 'document.mwb.xml', data: generateMwbDocumentXml(model, options) },
    { name: 'lock', data: '' },
  ]);
}

export function generateExperimentalMwbBlob(model: SchemaModel, options: WorkbenchSqlOptions = {}): Blob {
  return new Blob([generateExperimentalMwb(model, options) as BlobPart], {
    type: 'application/vnd.mysql.workbench',
  });
}

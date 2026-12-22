import { describe, expect, it } from 'vitest';
import type { Attribute, Entity, Relationship, SchemaModel } from '../src/model/types';
import {
  MWB_EXPERIMENTAL_WARNING,
  buildReportModel,
  createZip,
  executeQueries,
  executeQuery,
  generateExperimentalMwb,
  generateExtraQueries,
  generateInsertSql,
  generateProjectPackage,
  generateQueries,
  generateQueriesSql,
  generateReportDocxBytes,
  generateReportPdfBytes,
  generateSampleData,
  generateViews,
  generateViewsSql,
  generateWorkbenchSql,
  listZipEntries,
  readZipEntry,
  readZipTextEntry,
  validateSampleData,
} from '../src/generators';
import { pharmacySchema } from './fixtures/pharmacy';

/* ------------------------------------------------------------------ */
/* University sample schema: department / student / course / enrollment */
/* ------------------------------------------------------------------ */

const attr = (id: string, name: string, dataType: string, options: Partial<Attribute> = {}): Attribute => ({
  id, name, dataType, isPK: false, isFK: false, isUnique: false, isNullable: false,
  kind: 'simple', notes: '', ...options,
});
const pk = (id: string, name: string) => attr(id, name, 'BIGINT', { isPK: true, isUnique: true });
const fk = (id: string, name: string, entityId: string, attributeId: string, options: Partial<Attribute> = {}) =>
  attr(id, name, 'BIGINT', { isFK: true, foreignKeyRef: { entityId, attributeId }, ...options });
const entity = (id: string, name: string, attributes: Attribute[], options: Partial<Entity> = {}): Entity => ({
  id, name, kind: 'strong', attributes, notes: '', ...options,
});
const relation = (id: string, from: string, to: string, label: string): Relationship => ({
  id, from, to, label, fromCardinality: '1', toCardinality: '0..N', identifying: false,
  participation: 'partial', attributes: [], onDelete: 'RESTRICT', onUpdate: 'CASCADE', notes: '',
});

export const universitySchema: SchemaModel = {
  version: 1,
  id: 'university-v1',
  name: 'University',
  entities: [
    entity('department', 'Department', [
      pk('department.id', 'dept_id'),
      attr('department.name', 'dept_name', 'VARCHAR(120)', { isUnique: true }),
      attr('department.building', 'building', 'VARCHAR(80)', { isNullable: true }),
    ]),
    entity('student', 'Student', [
      pk('student.id', 'student_id'),
      attr('student.name', 'full_name', 'VARCHAR(120)'),
      attr('student.email', 'email', 'VARCHAR(160)', { isUnique: true }),
      attr('student.gender', 'gender', "ENUM('male','female')", { enumValues: ['male', 'female'] }),
      attr('student.birth', 'birth_date', 'DATE'),
      attr('student.gpa', 'gpa', 'DECIMAL(3,2)'),
      fk('student.dept', 'dept_id', 'department', 'department.id'),
    ]),
    entity('course', 'Course', [
      pk('course.id', 'course_id'),
      attr('course.name', 'course_name', 'VARCHAR(160)'),
      attr('course.credits', 'credits', 'INT'),
      fk('course.dept', 'dept_id', 'department', 'department.id'),
    ]),
    entity('enrollment', 'Enrollment', [
      fk('enrollment.student', 'student_id', 'student', 'student.id', { isPK: true }),
      fk('enrollment.course', 'course_id', 'course', 'course.id', { isPK: true }),
      attr('enrollment.grade', 'grade', 'DECIMAL(5,2)', { isNullable: true }),
      attr('enrollment.semester', 'semester', "ENUM('Fall','Spring','Summer')", { enumValues: ['Fall', 'Spring', 'Summer'] }),
      attr('enrollment.at', 'enrolled_at', 'DATE'),
    ], { kind: 'associative' }),
  ],
  relationships: [
    relation('r1', 'department', 'student', 'has students'),
    relation('r2', 'department', 'course', 'offers courses'),
    relation('r3', 'student', 'enrollment', 'enrolls'),
    relation('r4', 'course', 'enrollment', 'has enrollments'),
  ],
  specializations: [],
  subjectAreas: [],
  notes: ['University registration system.'],
};

const singleTableSchema: SchemaModel = {
  version: 1, id: 'single', name: 'Notes',
  entities: [entity('note', 'Note', [pk('note.id', 'note_id'), attr('note.title', 'title', 'VARCHAR(120)')])],
  relationships: [], specializations: [], subjectAreas: [], notes: [],
};

const emptySchema: SchemaModel = {
  version: 1, id: 'empty', name: 'Empty', entities: [], relationships: [],
  specializations: [], subjectAreas: [], notes: [],
};

// 1x1 transparent PNG
const PNG_1X1 = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
));

describe('sample data generation', () => {
  it('generates 8-15 referentially consistent rows per table', () => {
    const data = generateSampleData(universitySchema, { seed: 42 });
    expect(data.tables.map((t) => t.tableName)).toEqual(['department', 'student', 'course', 'enrollment']);
    for (const table of data.tables) {
      expect(table.rows.length).toBeGreaterThanOrEqual(8);
      expect(table.rows.length).toBeLessThanOrEqual(15);
    }
    expect(validateSampleData(universitySchema, data)).toEqual([]);
  });

  it('respects unique, enum, not-null and realistic shapes', () => {
    const data = generateSampleData(universitySchema, { seed: 'uni' });
    const students = data.tables.find((t) => t.tableName === 'student')!;
    const emails = students.rows.map((r) => r.email);
    expect(new Set(emails).size).toBe(emails.length);
    expect(emails.every((e) => String(e).includes('@example.com'))).toBe(true);
    expect(students.rows.every((r) => ['male', 'female'].includes(String(r.gender)))).toBe(true);
    expect(students.rows.every((r) => typeof r.gpa === 'number' && r.gpa >= 2 && r.gpa <= 4)).toBe(true);
    const enrollments = data.tables.find((t) => t.tableName === 'enrollment')!;
    const pairs = enrollments.rows.map((r) => `${r.student_id}:${r.course_id}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('is deterministic per seed and differs across seeds', () => {
    const a = generateSampleData(universitySchema, { seed: 7 });
    const b = generateSampleData(universitySchema, { seed: 7 });
    const c = generateSampleData(universitySchema, { seed: 8 });
    expect(a).toEqual(b);
    expect(JSON.stringify(a.tables)).not.toBe(JSON.stringify(c.tables));
  });

  it('emits INSERT SQL parents before children', () => {
    const data = generateSampleData(universitySchema, { seed: 42 });
    const sql = generateInsertSql(universitySchema, data);
    expect(sql.indexOf('INSERT INTO `department`')).toBeLessThan(sql.indexOf('INSERT INTO `student`'));
    expect(sql.indexOf('INSERT INTO `student`')).toBeLessThan(sql.indexOf('INSERT INTO `enrollment`'));
    expect(sql.indexOf('INSERT INTO `course`')).toBeLessThan(sql.indexOf('INSERT INTO `enrollment`'));
    expect(sql).toContain('START TRANSACTION;');
    expect(sql).toContain('@example.com');
  });

  it('stays consistent on the larger pharmacy fixture (subtypes, multivalued)', () => {
    const data = generateSampleData(pharmacySchema, { seed: 'pharmacy' });
    expect(data.tables.length).toBeGreaterThan(5);
    expect(validateSampleData(pharmacySchema, data)).toEqual([]);
  });
});

describe('logical views', () => {
  it('generates exactly 3 categorised views with CREATE VIEW SQL', () => {
    const views = generateViews(universitySchema);
    expect(views).toHaveLength(3);
    expect(views.map((v) => v.kind)).toEqual(['overview-join', 'aggregate-summary', 'detailed-join']);
    for (const view of views) {
      expect(view.sql).toContain(`CREATE OR REPLACE VIEW \`${view.name}\``);
      expect(view.titleAr).toMatch(/[\u0600-\u06FF]/);
    }
    expect(views[0]!.sql).toContain('LEFT JOIN');
    expect(views[1]!.sql).toContain('GROUP BY');
    expect(views[1]!.sql).toContain('COUNT(');
    const sql = generateViewsSql(universitySchema, views);
    expect(sql.match(/CREATE OR REPLACE VIEW/g)).toHaveLength(3);
  });

  it('degrades gracefully for single-table and empty schemas', () => {
    expect(generateViews(singleTableSchema)).toHaveLength(3);
    expect(generateViews(emptySchema)).toEqual([]);
  });
});

describe('categorised queries + local executor', () => {
  const data = generateSampleData(universitySchema, { seed: 42 });
  const queries = generateQueries(universitySchema, { data });

  it('generates exactly 20 queries covering the required categories', () => {
    expect(queries).toHaveLength(20);
    expect(queries.map((q) => q.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `Q${String(i + 1).padStart(2, '0')}`),
    );
    const categories = new Set(queries.map((q) => q.category));
    for (const required of ['single-table', 'filter', 'sorting', 'distinct', 'pattern', 'range', 'join', 'aggregate', 'group-by', 'subquery']) {
      expect(categories.has(required as never)).toBe(true);
    }
    const allSql = queries.map((q) => q.sql).join('\n');
    for (const fragment of ['WHERE', 'ORDER BY', 'LIMIT', 'JOIN', 'GROUP BY', 'HAVING', 'DISTINCT', 'LIKE', 'IN (', 'COUNT(', 'AVG(']) {
      expect(allSql).toContain(fragment);
    }
    expect(allSql).toMatch(/BETWEEN|IN \(/);
    // Real schema names are used.
    expect(allSql).toContain('`student`');
    expect(allSql).toContain('`enrollment`');
    for (const query of queries) {
      expect(query.titleAr).toMatch(/[\u0600-\u06FF]/);
      expect(query.explanationAr).toMatch(/[\u0600-\u06FF]/);
      expect(query.sql.trim().endsWith(';')).toBe(true);
    }
    const file = generateQueriesSql(queries);
    expect(file).toContain('-- Q01');
    expect(file).toContain('-- Q20');
  });

  it('executes every query over the sample data with sane results', () => {
    const results = executeQueries(queries, data);
    expect(results).toHaveLength(20);
    for (const result of results) {
      expect(result.rowCount).toBe(result.rows.length);
      expect(result.columns.length).toBeGreaterThan(0);
    }
    // Q01: first 10 rows of the fact table.
    expect(results[0]!.rowCount).toBe(10);
    // Aggregate count matches the underlying table size.
    const aggregate = queries.findIndex((q) => q.category === 'aggregate');
    const plan = queries[aggregate]!.plan;
    if (plan.kind === 'aggregate') {
      const table = data.tables.find((t) => t.tableName === plan.source.table)!;
      expect(results[aggregate]!.rows[0]!.record_count).toBe(table.rows.length);
    }
    // GROUP BY counts sum back to the table size.
    const groupIndex = queries.findIndex((q) => q.category === 'group-by');
    const groupPlan = queries[groupIndex]!.plan;
    if (groupPlan.kind === 'groupBy' && !groupPlan.joins?.length) {
      const total = results[groupIndex]!.rows.reduce((sum, r) => sum + Number(r.record_count ?? 0), 0);
      const table = data.tables.find((t) => t.tableName === groupPlan.base.table)!;
      expect(total).toBe(table.rows.length);
    }
    // Scalar subquery: every returned measure is above the average.
    const scalar = queries[19]!;
    expect(scalar.plan.kind).toBe('subqueryScalar');
    if (scalar.plan.kind === 'subqueryScalar') {
      const scalarPlan = scalar.plan;
      const table = data.tables.find((t) => t.tableName === scalarPlan.source.table)!;
      const values = table.rows.map((r) => Number(r[scalarPlan.column]));
      const avg = values.reduce((a, b) => a + b, 0) / values.length;
      for (const row of results[19]!.rows) {
        expect(Number(row[scalarPlan.column])).toBeGreaterThan(avg);
      }
    }
    // Distinct results really are distinct.
    const distinctIndex = queries.findIndex((q) => q.category === 'distinct');
    const distinctRows = results[distinctIndex]!.rows.map((r) => JSON.stringify(r));
    expect(new Set(distinctRows).size).toBe(distinctRows.length);
  });

  it('supports EXISTS and UNION extra queries', () => {
    const extras = generateExtraQueries(universitySchema, { data });
    expect(extras.length).toBeGreaterThanOrEqual(2);
    expect(extras.map((q) => q.sql).join('\n')).toContain('EXISTS');
    expect(extras.map((q) => q.sql).join('\n')).toContain('UNION');
    for (const query of extras) {
      expect(executeQuery(query, data).rowCount).toBeGreaterThan(0);
    }
  });

  it('degrades gracefully for single-table and empty schemas', () => {
    const singleData = generateSampleData(singleTableSchema, { seed: 1 });
    const singleQueries = generateQueries(singleTableSchema, { data: singleData });
    expect(singleQueries).toHaveLength(20);
    expect(() => executeQueries(singleQueries, singleData)).not.toThrow();
    expect(generateQueries(emptySchema)).toEqual([]);
  });
});

describe('zip writer', () => {
  it('round-trips stored entries with correct CRCs', () => {
    const bytes = createZip([
      { name: 'a.txt', data: 'hello' },
      { name: 'dir/b.sql', data: 'SELECT 1;' },
      { name: 'bin.dat', data: PNG_1X1 },
    ]);
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'
    const entries = listZipEntries(bytes);
    expect(entries.map((e) => e.name)).toEqual(['a.txt', 'dir/b.sql', 'bin.dat']);
    expect(readZipTextEntry(bytes, 'a.txt')).toBe('hello');
    expect(readZipEntry(bytes, 'bin.dat')).toEqual(PNG_1X1);
    expect(readZipEntry(bytes, 'missing.txt')).toBeUndefined();
    // Deterministic: same input, same bytes.
    expect(createZip([{ name: 'a.txt', data: 'hello' }])).toEqual(
      createZip([{ name: 'a.txt', data: 'hello' }]),
    );
    expect(() => createZip([{ name: '../evil', data: 'x' }])).toThrow();
  });
});

describe('report PDF + DOCX', () => {
  it('builds a report model with all required sections', () => {
    const report = buildReportModel(universitySchema, { date: new Date('2026-01-02T00:00:00Z') });
    const headings = report.blocks
      .filter((b) => b.type === 'heading' && b.level === 1)
      .map((b) => (b.type === 'heading' ? b.text.en : ''));
    expect(headings.join(' ')).toMatch(/Problem Statement/);
    expect(headings.join(' ')).toMatch(/Requirements/);
    expect(headings.join(' ')).toMatch(/EER/);
    expect(headings.join(' ')).toMatch(/Relational Schema/);
    expect(headings.join(' ')).toMatch(/Views/);
    expect(headings.join(' ')).toMatch(/Queries and Results/);
    expect(report.queries).toHaveLength(20);
    expect(report.results).toHaveLength(20);
  });

  it('renders a real PDF with jspdf', async () => {
    const bytes = await generateReportPdfBytes(universitySchema, {
      date: new Date('2026-01-02T00:00:00Z'),
    });
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(3000);
  });

  it('renders a valid DOCX (OOXML) with Arabic RTL and embedded diagram', () => {
    const bytes = generateReportDocxBytes(universitySchema, {
      date: new Date('2026-01-02T00:00:00Z'),
      diagramImage: { data: PNG_1X1, format: 'png', widthPx: 1, heightPx: 1 },
    });
    const names = listZipEntries(bytes).map((e) => e.name);
    expect(names).toContain('[Content_Types].xml');
    expect(names).toContain('word/document.xml');
    expect(names).toContain('word/styles.xml');
    expect(names).toContain('word/media/diagram.png');
    const document = readZipTextEntry(bytes, 'word/document.xml')!;
    expect(document).toContain('وصف المشكلة');
    expect(document).toContain('الاستعلامات ونتائجها');
    expect(document).toContain('<w:bidi/>');
    expect(document).toContain('<w:tbl>');
    expect(document).toContain('r:embed="rId2"');
    expect(readZipTextEntry(bytes, '[Content_Types].xml')).toContain('wordprocessingml.document.main');
    // Every entry reads back with a valid CRC.
    for (const name of names) expect(readZipEntry(bytes, name)).toBeDefined();
  });
});

describe('MySQL Workbench export', () => {
  it('produces Reverse-Engineer-ready SQL (InnoDB, utf8mb4, named FKs)', () => {
    const sql = generateWorkbenchSql(universitySchema);
    expect(sql).toContain('CREATE DATABASE IF NOT EXISTS `university`');
    expect(sql).toContain('DEFAULT CHARACTER SET utf8mb4');
    expect(sql).toContain('ENGINE = InnoDB');
    expect(sql).toContain('CONSTRAINT `fk_student_dept_id` FOREIGN KEY (`dept_id`) REFERENCES `department` (`dept_id`)');
    expect(sql).toContain('ON DELETE RESTRICT');
    expect(sql).toContain('Reverse Engineer MySQL Create Script');
    expect(sql.indexOf('CREATE TABLE `department`')).toBeLessThan(sql.indexOf('CREATE TABLE `enrollment`'));
    expect(sql).toContain('CREATE OR REPLACE VIEW');
  });

  it('produces an experimental .mwb (zip + document.mwb.xml) with explicit warning', () => {
    const bytes = generateExperimentalMwb(universitySchema);
    const names = listZipEntries(bytes).map((e) => e.name);
    expect(names).toContain('document.mwb.xml');
    const xml = readZipTextEntry(bytes, 'document.mwb.xml')!;
    expect(xml).toContain('MySQL Workbench Model');
    expect(xml).toContain('db.mysql.Table');
    expect(xml).toContain('enrollment');
    expect(xml).toContain('Experimental');
    expect(MWB_EXPERIMENTAL_WARNING).toMatch(/undocumented|version-sensitive/);
  });
});

describe('complete project package', () => {
  it('bundles schema/data/views/queries/reports/README (+ diagram blob)', async () => {
    const pkg = await generateProjectPackage(universitySchema, {
      sampleData: { seed: 42 },
      date: new Date('2026-01-02T00:00:00Z'),
      diagramBlob: new Blob([PNG_1X1 as BlobPart], { type: 'image/png' }),
    });
    expect(pkg.fileName).toBe('university-project.zip');
    expect(pkg.files).toEqual([
      'schema.sql', 'data.sql', 'views.sql', 'queries.sql', 'workbench.sql',
      'report.pdf', 'report.docx', 'diagram.png', 'README.md',
    ]);
    expect(pkg.files).not.toContain('model-experimental.mwb');
    const names = listZipEntries(pkg.bytes).map((e) => e.name);
    expect(names).toEqual(pkg.files);
    expect(readZipTextEntry(pkg.bytes, 'schema.sql')).toContain('CREATE TABLE `student`');
    expect(readZipTextEntry(pkg.bytes, 'data.sql')).toContain('INSERT INTO `enrollment`');
    expect(readZipTextEntry(pkg.bytes, 'views.sql')).toContain('CREATE OR REPLACE VIEW');
    expect(readZipTextEntry(pkg.bytes, 'queries.sql')).toContain('-- Q20');
    expect(readZipTextEntry(pkg.bytes, 'README.md')).toContain('workbench.sql');
    expect(new TextDecoder().decode(readZipEntry(pkg.bytes, 'report.pdf')!.slice(0, 5))).toBe('%PDF-');
    expect(listZipEntries(readZipEntry(pkg.bytes, 'report.docx')!).map((e) => e.name)).toContain('word/document.xml');
    expect(pkg.queries).toHaveLength(20);
    expect(pkg.results).toHaveLength(20);
    expect(validateSampleData(universitySchema, pkg.data)).toEqual([]);
  });

  it('includes the experimental .mwb only on explicit request', async () => {
    const pkg = await generateProjectPackage(universitySchema, {
      includeExperimentalMwb: true,
      date: new Date('2026-01-02T00:00:00Z'),
    });
    expect(pkg.files).toContain('model-experimental.mwb');
    expect(readZipTextEntry(pkg.bytes, 'README.md')).toContain('model-experimental.mwb');
  });
});

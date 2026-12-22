/**
 * Structured project report (title, problem, requirements, EER,
 * relational schema, SQL, views, queries + locally-computed results)
 * rendered to PDF with the already-bundled jspdf. The same block model
 * feeds the DOCX renderer in ./docx, so both documents always agree.
 *
 * Arabic in PDF: jsPDF's built-in fonts have no Arabic glyphs. Pass
 * `pdfFont: { name, base64 }` (a TTF with Arabic coverage) to render the
 * Arabic text; without it the PDF falls back to the English text and
 * says so on the cover. The DOCX always carries full Arabic (Word picks
 * a suitable font). This is a font limitation, not a content one.
 */
import type { SchemaModel } from '../model/types';
import { generateMySQLDDL } from '../exporters/ddl';
import {
  foreignKeyEdges,
  physicalSchemaOf,
  usableTables,
} from './schemaGraph';
import {
  generateSampleData,
  type SampleDataOptions,
  type SampleDataSet,
} from './sampleData';
import { generateViews, type GeneratedView } from './views';
import {
  executeQueries,
  generateQueries,
  type GeneratedQuery,
  type QueryResult,
} from './queries';
import { MWB_EXPERIMENTAL_WARNING } from './workbench';

export type ReportLocale = 'ar' | 'en' | 'bilingual';

export interface BilingualText {
  ar: string;
  en: string;
}

export type ReportBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: BilingualText }
  | { type: 'paragraph'; text: BilingualText }
  | { type: 'bullets'; items: BilingualText[] }
  | { type: 'table'; headers: BilingualText[]; rows: string[][] }
  | { type: 'code'; title?: BilingualText; code: string }
  | { type: 'image'; caption: BilingualText }
  | { type: 'pageBreak' };

export interface ReportModel {
  title: BilingualText;
  subtitle: BilingualText;
  generatedAt: string;
  locale: ReportLocale;
  blocks: ReportBlock[];
  data: SampleDataSet;
  views: GeneratedView[];
  queries: GeneratedQuery[];
  results: QueryResult[];
  schemaSql: string;
}

export interface ReportOptions {
  title?: string;
  problemStatement?: string;
  requirements?: string[];
  locale?: ReportLocale;
  /** Fixed date for reproducible reports. Default: today. */
  date?: Date;
  sampleData?: SampleDataOptions;
  /** Pre-generated artefacts (package builder passes its own copies). */
  data?: SampleDataSet;
  views?: GeneratedView[];
  queries?: GeneratedQuery[];
  results?: QueryResult[];
  schemaSql?: string;
  /** Whether a diagram image will be embedded by the renderer. */
  hasDiagram?: boolean;
  /** Max result rows shown per query in the report. Default 5. */
  resultPreviewRows?: number;
}

const t = (ar: string, en: string): BilingualText => ({ ar, en });

function autoProblem(model: SchemaModel): BilingualText {
  const names = model.entities.map((e) => e.name).join('، ');
  const namesEn = model.entities.map((e) => e.name).join(', ');
  return t(
    `يهدف هذا المشروع إلى تصميم وتنفيذ قاعدة بيانات «${model.name}» لإدارة بيانات: ${names || 'الكيانات الأساسية'}، ` +
      `مع الحفاظ على سلامة العلاقات بينها (${model.relationships.length} علاقة)، ومنع التكرار والتناقض، ` +
      'وتوفير استعلامات وعروض منطقية تسهّل التقارير والتحليل.',
    `This project designs and implements the "${model.name}" database to manage: ${namesEn || 'the core entities'}, ` +
      `preserving integrity across ${model.relationships.length} relationship(s), avoiding redundancy and inconsistency, ` +
      'and providing queries and logical views for reporting and analysis.',
  );
}

function autoRequirements(model: SchemaModel): BilingualText[] {
  const items: BilingualText[] = model.entities.map((entity) =>
    t(
      `إدارة بيانات كيان «${entity.name}» (${entity.attributes.length} سمة)${entity.notes ? `: ${entity.notes}` : ''}.`,
      `Manage "${entity.name}" data (${entity.attributes.length} attributes)${entity.notes ? `: ${entity.notes}` : ''}.`,
    ),
  );
  for (const relationship of model.relationships) {
    const from = model.entities.find((e) => e.id === relationship.from)?.name ?? relationship.from;
    const to = model.entities.find((e) => e.id === relationship.to)?.name ?? relationship.to;
    items.push(
      t(
        `تمثيل علاقة «${relationship.label || 'علاقة'}» بين ${from} و${to} بدرجة (${relationship.fromCardinality} : ${relationship.toCardinality}) ومشاركة ${relationship.participation === 'total' ? 'كلية' : 'جزئية'}.`,
        `Represent "${relationship.label || 'relationship'}" between ${from} and ${to} (${relationship.fromCardinality} : ${relationship.toCardinality}, ${relationship.participation} participation).`,
      ),
    );
  }
  items.push(
    t('فرض قيود المفاتيح الأساسية والخارجية والتفرد وعدم الفراغ على مستوى قاعدة البيانات.',
      'Enforce primary/foreign key, unique and not-null constraints in the database.'),
    t('توفير بيانات تجريبية مترابطة وعروض منطقية واستعلامات مصنفة للاختبار والتقارير.',
      'Provide referentially-consistent sample data, logical views and categorised queries for testing and reporting.'),
  );
  return items;
}

/** Build the renderer-agnostic report model. Pure and deterministic given a fixed date/seed. */
export function buildReportModel(model: SchemaModel, options: ReportOptions = {}): ReportModel {
  const locale = options.locale ?? 'ar';
  const generatedAt = (options.date ?? new Date()).toISOString().slice(0, 10);
  const data = options.data ?? generateSampleData(model, options.sampleData);
  const views = options.views ?? generateViews(model);
  const queries = options.queries ?? generateQueries(model, { data });
  const results = options.results ?? executeQueries(queries, data);
  const schemaSql = options.schemaSql ?? generateMySQLDDL(model);
  const physical = physicalSchemaOf(model);
  const tables = usableTables(physical);
  const edges = foreignKeyEdges(physical);
  const previewRows = options.resultPreviewRows ?? 5;

  const blocks: ReportBlock[] = [];
  const heading = (level: 1 | 2 | 3, ar: string, en: string) =>
    blocks.push({ type: 'heading', level, text: t(ar, en) });
  const paragraph = (ar: string, en: string) => blocks.push({ type: 'paragraph', text: t(ar, en) });

  // 1. Problem statement
  heading(1, '1. وصف المشكلة', '1. Problem Statement');
  if (options.problemStatement) paragraph(options.problemStatement, options.problemStatement);
  else blocks.push({ type: 'paragraph', text: autoProblem(model) });
  if (model.notes.length) {
    blocks.push({ type: 'bullets', items: model.notes.map((note) => t(note, note)) });
  }

  // 2. Requirements
  heading(1, '2. المتطلبات', '2. Requirements');
  blocks.push({
    type: 'bullets',
    items: options.requirements?.length
      ? options.requirements.map((item) => t(item, item))
      : autoRequirements(model),
  });

  // 3. EER model
  heading(1, '3. نموذج الكيانات والعلاقات الموسّع (EER)', '3. Enhanced Entity-Relationship (EER) Model');
  if (options.hasDiagram) {
    blocks.push({ type: 'image', caption: t('مخطط الكيانات والعلاقات', 'Entity-Relationship diagram') });
  }
  heading(2, 'الكيانات وسماتها', 'Entities and Attributes');
  blocks.push({
    type: 'table',
    headers: [t('الكيان', 'Entity'), t('النوع', 'Kind'), t('السمات', 'Attributes'), t('ملاحظات', 'Notes')],
    rows: model.entities.map((entity) => [
      entity.name,
      entity.kind,
      entity.attributes
        .map((a) => `${a.name}${a.isPK ? ' (PK)' : ''}${a.isFK ? ' (FK)' : ''}`)
        .join(', '),
      entity.notes || '—',
    ]),
  });
  heading(2, 'العلاقات', 'Relationships');
  blocks.push({
    type: 'table',
    headers: [
      t('العلاقة', 'Relationship'), t('من', 'From'), t('إلى', 'To'),
      t('الدرجة', 'Cardinality'), t('المشاركة', 'Participation'), t('عند الحذف', 'On Delete'),
    ],
    rows: model.relationships.map((relationship) => [
      relationship.label || '—',
      model.entities.find((e) => e.id === relationship.from)?.name ?? relationship.from,
      model.entities.find((e) => e.id === relationship.to)?.name ?? relationship.to,
      `${relationship.fromCardinality} : ${relationship.toCardinality}`,
      relationship.participation,
      relationship.onDelete,
    ]),
  });
  if (model.specializations.length) {
    heading(2, 'التخصصات (ISA)', 'Specializations (ISA)');
    blocks.push({
      type: 'bullets',
      items: model.specializations.map((spec) => {
        const parent = model.entities.find((e) => e.id === spec.parent)?.name ?? spec.parent;
        const children = spec.children
          .map((id) => model.entities.find((e) => e.id === id)?.name ?? id)
          .join(', ');
        return t(
          `${parent} يتخصص إلى: ${children} (${spec.disjointness}، ${spec.completeness}).`,
          `${parent} specializes into: ${children} (${spec.disjointness}, ${spec.completeness}).`,
        );
      }),
    });
  }

  // 4. Relational schema
  heading(1, '4. المخطط العلائقي (Relational Schema)', '4. Relational Schema');
  for (const table of tables) {
    heading(2, `جدول ${table.name}`, `Table ${table.name}`);
    blocks.push({
      type: 'table',
      headers: [
        t('العمود', 'Column'), t('النوع', 'Type'), t('مفتاح أساسي', 'PK'),
        t('مفتاح خارجي', 'FK'), t('فريد', 'Unique'), t('يقبل فراغًا', 'Nullable'),
      ],
      rows: table.columns.map((column) => {
        const edge = edges.find((e) => e.child.id === table.id && e.childColumn === column.name);
        return [
          column.name,
          column.dataType || 'VARCHAR(255)',
          column.isPK ? '✓' : '',
          edge ? `→ ${edge.parent.name}.${edge.parentColumn}` : column.isFK ? '✓' : '',
          column.isUnique ? '✓' : '',
          column.isNullable && !column.isPK ? '✓' : '',
        ];
      }),
    });
  }

  // 5. SQL DDL + sample data summary
  heading(1, '5. أوامر إنشاء قاعدة البيانات (SQL DDL)', '5. Database Creation SQL (DDL)');
  paragraph(
    'الأوامر التالية تنشئ الجداول والقيود في MySQL (النسخة الكاملة المتوافقة مع MySQL Workbench موجودة في ملف workbench.sql داخل الحزمة).',
    'The following statements create the tables and constraints in MySQL (the full Workbench-ready script is workbench.sql in the package).',
  );
  blocks.push({ type: 'code', title: t('schema.sql', 'schema.sql'), code: schemaSql.trim() });
  heading(2, 'البيانات التجريبية', 'Sample Data');
  paragraph(
    `تم توليد بيانات تجريبية مترابطة ببذرة ثابتة (${data.seed}) تحترم المفاتيح الخارجية، وترتيب الإدخال: ${data.insertionOrder.join(' ← ')}. الأوامر الكاملة في ملف data.sql.`,
    `Referentially-consistent sample data was generated with a fixed seed (${data.seed}); insertion order: ${data.insertionOrder.join(' → ')}. Full INSERTs are in data.sql.`,
  );
  blocks.push({
    type: 'table',
    headers: [t('الجدول', 'Table'), t('عدد الصفوف', 'Rows'), t('الأعمدة', 'Columns')],
    rows: data.tables.map((table) => [table.tableName, String(table.rows.length), table.columns.join(', ')]),
  });

  // 6. Views
  heading(1, '6. العروض المنطقية (Views)', '6. Logical Views');
  for (const view of views) {
    heading(2, view.titleAr, view.titleEn);
    paragraph(view.descriptionAr, view.descriptionEn);
    blocks.push({ type: 'code', code: view.sql });
  }

  // 7. Queries + results
  heading(1, '7. الاستعلامات ونتائجها', '7. Queries and Results');
  paragraph(
    `${queries.length} استعلامًا مصنفًا ومشروحًا. النتائج المعروضة محسوبة محليًا على البيانات التجريبية المولّدة (تقريبية لما سيعيده MySQL) ويُعرض أول ${previewRows} صفوف فقط.`,
    `${queries.length} categorised, explained queries. Results are computed locally over the generated sample data (approximating MySQL) and only the first ${previewRows} rows are shown.`,
  );
  queries.forEach((query, index) => {
    const result = results[index];
    heading(2, `${query.id} [${query.category}] ${query.titleAr}`, `${query.id} [${query.category}] ${query.titleEn}`);
    paragraph(query.explanationAr, query.explanationEn);
    blocks.push({ type: 'code', code: query.sql });
    if (result) {
      paragraph(
        `النتيجة: ${result.rowCount} صفًا${result.rowCount > previewRows ? ` (يُعرض أول ${previewRows})` : ''}.`,
        `Result: ${result.rowCount} row(s)${result.rowCount > previewRows ? ` (first ${previewRows} shown)` : ''}.`,
      );
      if (result.rows.length) {
        blocks.push({
          type: 'table',
          headers: result.columns.map((column) => t(column, column)),
          rows: result.rows
            .slice(0, previewRows)
            .map((row) => result.columns.map((column) => (row[column] === null || row[column] === undefined ? 'NULL' : String(row[column])))),
        });
      }
    }
  });

  // 8. Notes
  heading(1, '8. ملاحظات', '8. Notes');
  blocks.push({
    type: 'bullets',
    items: [
      t('ملف workbench.sql هو الطريق الموثوق للاستيراد في MySQL Workbench (Reverse Engineer MySQL Create Script).',
        'workbench.sql is the reliable route into MySQL Workbench (Reverse Engineer MySQL Create Script).'),
      t(`ملف .mwb التجريبي (إن وُجد): ${MWB_EXPERIMENTAL_WARNING}`,
        `Experimental .mwb (if present): ${MWB_EXPERIMENTAL_WARNING}`),
      t('البيانات التجريبية مولّدة آليًا لأغراض الاختبار والعرض، وليست بيانات حقيقية.',
        'Sample data is machine-generated for testing/demonstration, not real data.'),
    ],
  });

  return {
    title: t(options.title ?? `تقرير مشروع قاعدة بيانات: ${model.name}`, options.title ?? `Database Project Report: ${model.name}`),
    subtitle: t(
      `${tables.length} جدولًا · ${model.relationships.length} علاقة · ${views.length} عروض · ${queries.length} استعلامًا`,
      `${tables.length} tables · ${model.relationships.length} relationships · ${views.length} views · ${queries.length} queries`,
    ),
    generatedAt,
    locale,
    blocks,
    data,
    views,
    queries,
    results,
    schemaSql,
  };
}

/* ------------------------------------------------------------------ */
/* PDF rendering (jspdf)                                               */
/* ------------------------------------------------------------------ */

export interface ReportPdfOptions extends ReportOptions {
  /** Diagram image as a data URL (PNG/JPEG), e.g. from the canvas export. */
  diagramImageDataUrl?: string;
  /** Diagram image bytes (alternative to data URL). */
  diagramImage?: { data: Uint8Array; format: 'PNG' | 'JPEG' };
  /**
   * Arabic-capable TTF (base64) to embed. Without it, Arabic text falls
   * back to English because jsPDF built-in fonts lack Arabic glyphs.
   */
  pdfFont?: { name: string; base64: string };
  report?: ReportModel;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function pickText(text: BilingualText, locale: ReportLocale, arabicCapable: boolean): string[] {
  if (locale === 'en') return [text.en];
  if (locale === 'ar') return arabicCapable ? [text.ar] : [text.en];
  return arabicCapable ? [text.ar, text.en] : [text.en];
}

/** Render the report to PDF bytes. Works in browser and Node (jspdf). */
export async function generateReportPdfBytes(
  model: SchemaModel,
  options: ReportPdfOptions = {},
): Promise<Uint8Array> {
  const report = options.report ?? buildReportModel(model, {
    ...options,
    hasDiagram: options.hasDiagram ?? Boolean(options.diagramImageDataUrl || options.diagramImage),
  });
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 16;
  const contentWidth = pageWidth - margin * 2;
  let y = margin;

  const arabicCapable = Boolean(options.pdfFont);
  if (options.pdfFont) {
    doc.addFileToVFS(`${options.pdfFont.name}.ttf`, options.pdfFont.base64);
    doc.addFont(`${options.pdfFont.name}.ttf`, options.pdfFont.name, 'normal');
    doc.addFont(`${options.pdfFont.name}.ttf`, options.pdfFont.name, 'bold');
  }
  const bodyFont = arabicCapable ? options.pdfFont!.name : 'helvetica';
  const align = report.locale === 'ar' && arabicCapable ? 'right' : 'left';
  const x = align === 'right' ? pageWidth - margin : margin;

  const ensureSpace = (needed: number) => {
    if (y + needed > pageHeight - margin) {
      doc.addPage();
      y = margin;
    }
  };
  const writeLines = (lines: string[], size: number, style: 'normal' | 'bold', gap = 2, font = bodyFont) => {
    doc.setFont(font, style);
    doc.setFontSize(size);
    const lineHeight = size * 0.45;
    for (const raw of lines) {
      for (const line of doc.splitTextToSize(raw, contentWidth) as string[]) {
        ensureSpace(lineHeight + gap);
        doc.text(line, x, y, { align });
        y += lineHeight;
      }
    }
    y += gap;
  };

  // Cover
  y = 55;
  doc.setTextColor(18, 38, 54);
  writeLines(pickText(report.title, report.locale, arabicCapable), 22, 'bold', 6);
  doc.setTextColor(80, 100, 115);
  writeLines(pickText(report.subtitle, report.locale, arabicCapable), 12, 'normal', 4);
  writeLines([report.generatedAt], 11, 'normal', 4);
  if (report.locale !== 'en' && !arabicCapable) {
    writeLines(
      ['Note: this PDF uses the English text because no Arabic font was embedded; the DOCX report contains the full Arabic version.'],
      9, 'normal', 4,
    );
  }
  doc.setDrawColor(21, 135, 124);
  doc.setLineWidth(0.7);
  doc.line(margin, y, pageWidth - margin, y);
  y += 10;
  doc.setTextColor(30, 42, 52);

  const diagramDataUrl = options.diagramImageDataUrl
    ?? (options.diagramImage
      ? `data:image/${options.diagramImage.format.toLowerCase()};base64,${bytesToBase64(options.diagramImage.data)}`
      : undefined);

  for (const block of report.blocks) {
    switch (block.type) {
      case 'pageBreak':
        doc.addPage();
        y = margin;
        break;
      case 'heading': {
        const size = block.level === 1 ? 16 : block.level === 2 ? 13 : 11;
        y += block.level === 1 ? 6 : 3;
        ensureSpace(12);
        doc.setTextColor(18, 38, 54);
        writeLines(pickText(block.text, report.locale, arabicCapable), size, 'bold', 3);
        doc.setTextColor(30, 42, 52);
        break;
      }
      case 'paragraph':
        writeLines(pickText(block.text, report.locale, arabicCapable), 10.5, 'normal', 3);
        break;
      case 'bullets':
        for (const item of block.items) {
          const lines = pickText(item, report.locale, arabicCapable);
          writeLines(lines.map((line, i) => (i === 0 ? `•  ${line}` : `   ${line}`)), 10.5, 'normal', 1.5);
        }
        y += 2;
        break;
      case 'code': {
        if (block.title) writeLines(pickText(block.title, report.locale, arabicCapable), 9, 'bold', 1);
        doc.setFont('courier', 'normal');
        doc.setFontSize(7.5);
        const lineHeight = 3.6;
        for (const rawLine of block.code.split('\n')) {
          const wrapped = doc.splitTextToSize(rawLine || ' ', contentWidth - 4) as string[];
          for (const line of wrapped) {
            ensureSpace(lineHeight + 1);
            doc.setFillColor(243, 246, 248);
            doc.rect(margin, y - 3, contentWidth, lineHeight + 0.6, 'F');
            doc.text(line, margin + 2, y, { align: 'left' });
            y += lineHeight;
          }
        }
        y += 4;
        break;
      }
      case 'table': {
        const columns = block.headers.length;
        if (columns === 0) break;
        const colWidth = contentWidth / columns;
        const renderRow = (cells: string[], header: boolean) => {
          doc.setFont(bodyFont, header ? 'bold' : 'normal');
          doc.setFontSize(8);
          const wrapped = cells.map((cell) => doc.splitTextToSize(cell || '—', colWidth - 3) as string[]);
          const rowHeight = Math.max(...wrapped.map((lines) => lines.length)) * 3.8 + 2;
          ensureSpace(rowHeight + 1);
          if (header) {
            doc.setFillColor(231, 240, 238);
            doc.rect(margin, y - 3.5, contentWidth, rowHeight, 'F');
          }
          doc.setDrawColor(205, 216, 222);
          doc.rect(margin, y - 3.5, contentWidth, rowHeight);
          wrapped.forEach((lines, index) => {
            lines.forEach((line, lineIndex) => {
              doc.text(line, margin + index * colWidth + 1.5, y + lineIndex * 3.8, { align: 'left' });
            });
          });
          y += rowHeight;
        };
        renderRow(block.headers.map((h) => pickText(h, report.locale, arabicCapable)[0]!), true);
        for (const row of block.rows) renderRow(row, false);
        y += 4;
        break;
      }
      case 'image': {
        if (diagramDataUrl) {
          const format = diagramDataUrl.includes('image/jpeg') || diagramDataUrl.includes('image/jpg') ? 'JPEG' : 'PNG';
          const props = doc.getImageProperties(diagramDataUrl);
          const width = contentWidth;
          const height = Math.min(120, (props.height / props.width) * width);
          ensureSpace(height + 10);
          doc.addImage(diagramDataUrl, format, margin, y, width, height, undefined, 'FAST');
          y += height + 4;
        }
        writeLines(pickText(block.caption, report.locale, arabicCapable), 9, 'normal', 4);
        break;
      }
    }
  }

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(130, 145, 155);
    doc.text(`${page} / ${pageCount}`, pageWidth - margin, pageHeight - 8, { align: 'right' });
    doc.text('ERDForge', margin, pageHeight - 8, { align: 'left' });
  }

  return new Uint8Array(doc.output('arraybuffer') as ArrayBuffer);
}

export async function generateReportPdf(
  model: SchemaModel,
  options: ReportPdfOptions = {},
): Promise<Blob> {
  const bytes = await generateReportPdfBytes(model, options);
  return new Blob([bytes as BlobPart], { type: 'application/pdf' });
}

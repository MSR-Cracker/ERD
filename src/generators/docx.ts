/**
 * Dependency-free DOCX writer: hand-built OOXML (document.xml + styles +
 * rels) packed with the local STORE zip writer. No new library needed;
 * Word/LibreOffice open the result natively, including Arabic RTL text
 * (w:bidi paragraphs + w:rtl runs) and an optional embedded diagram PNG.
 */
import type { SchemaModel } from '../model/types';
import {
  buildReportModel,
  type BilingualText,
  type ReportBlock,
  type ReportLocale,
  type ReportModel,
  type ReportOptions,
} from './report';
import { createZip, type ZipEntryInput } from './zip';

export interface ReportDocxOptions extends ReportOptions {
  /** Diagram image to embed (PNG or JPEG bytes). */
  diagramImage?: {
    data: Uint8Array;
    format: 'png' | 'jpeg';
    widthPx?: number;
    heightPx?: number;
  };
  report?: ReportModel;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ARABIC = /[\u0600-\u06FF]/;

function isArabic(text: string): boolean {
  return ARABIC.test(text);
}

interface RunOptions {
  bold?: boolean;
  italic?: boolean;
  sizeHalfPoints?: number;
  color?: string;
  font?: string;
  rtl?: boolean;
}

function run(text: string, options: RunOptions = {}): string {
  const rtl = options.rtl ?? isArabic(text);
  const font = options.font ?? (rtl ? 'Traditional Arabic' : 'Calibri');
  const props = [
    `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>`,
    options.bold ? '<w:b/><w:bCs/>' : '',
    options.italic ? '<w:i/><w:iCs/>' : '',
    options.color ? `<w:color w:val="${options.color}"/>` : '',
    options.sizeHalfPoints
      ? `<w:sz w:val="${options.sizeHalfPoints}"/><w:szCs w:val="${options.sizeHalfPoints}"/>`
      : '',
    rtl ? '<w:rtl/>' : '',
  ].join('');
  // Preserve line breaks inside a run.
  const parts = text.split('\n');
  const body = parts
    .map((part, index) => `${index > 0 ? '<w:br/>' : ''}<w:t xml:space="preserve">${escapeXml(part)}</w:t>`)
    .join('');
  return `<w:r><w:rPr>${props}</w:rPr>${body}</w:r>`;
}

interface ParagraphOptions {
  style?: string;
  rtl?: boolean;
  align?: 'right' | 'left' | 'center' | 'both';
  spaceAfter?: number;
  spaceBefore?: number;
  shading?: string;
  keepNext?: boolean;
}

function paragraph(runs: string, options: ParagraphOptions = {}): string {
  const rtl = options.rtl ?? false;
  const align = options.align ?? (rtl ? 'right' : 'left');
  const props = [
    options.style ? `<w:pStyle w:val="${options.style}"/>` : '',
    options.keepNext ? '<w:keepNext/>' : '',
    `<w:spacing w:after="${options.spaceAfter ?? 120}" w:before="${options.spaceBefore ?? 0}" w:line="300" w:lineRule="auto"/>`,
    options.shading ? `<w:shd w:val="clear" w:color="auto" w:fill="${options.shading}"/>` : '',
    rtl ? '<w:bidi/>' : '',
    `<w:jc w:val="${align}"/>`,
  ].join('');
  return `<w:p><w:pPr>${props}</w:pPr>${runs}</w:p>`;
}

function textParagraph(text: string, options: ParagraphOptions & RunOptions = {}): string {
  const rtl = options.rtl ?? isArabic(text);
  return paragraph(run(text, { ...options, rtl }), { ...options, rtl });
}

function pickLines(text: BilingualText, locale: ReportLocale): string[] {
  if (locale === 'en') return [text.en];
  if (locale === 'ar') return [text.ar];
  return text.ar === text.en ? [text.ar] : [text.ar, text.en];
}

function tableXml(headers: BilingualText[], rows: string[][], locale: ReportLocale): string {
  const cell = (text: string, header: boolean): string => {
    const rtl = isArabic(text);
    // Table-level borders (in tblPr) are enough; per-cell borders would
    // bloat document.xml several-fold.
    return (
      `<w:tc><w:tcPr>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="E7F0EE"/>' : ''}` +
      `<w:vAlign w:val="center"/></w:tcPr>` +
      paragraph(run(text || '—', { bold: header, sizeHalfPoints: 18, rtl }), {
        rtl, spaceAfter: 40, align: rtl ? 'right' : 'left',
      }) +
      '</w:tc>'
    );
  };
  const headerRow = `<w:tr><w:trPr><w:tblHeader w:val="true"/></w:trPr>${headers
    .map((h) => cell(pickLines(h, locale)[0]!, true))
    .join('')}</w:tr>`;
  const bodyRows = rows
    .map((row) => `<w:tr>${headers.map((_, i) => cell(row[i] ?? '—', false)).join('')}</w:tr>`)
    .join('');
  const rtlTable = locale !== 'en';
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>` +
    (rtlTable ? '<w:bidiVisual/>' : '') +
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="C9D6DD"/>`)
      .join('') +
    `</w:tblBorders></w:tblPr>${headerRow}${bodyRows}</w:tbl>` +
    paragraph('', { spaceAfter: 160 })
  );
}

function imageParagraph(relId: string, widthPx: number, heightPx: number): string {
  // Fit within ~6.1in wide (page 8.27in - margins), keep aspect ratio.
  const maxCx = 6.1 * 914400;
  const scale = Math.min(1, maxCx / (widthPx * 9525));
  const cx = Math.round(widthPx * 9525 * scale);
  const cy = Math.round(heightPx * 9525 * scale);
  return paragraph(
    `<w:r><w:drawing>` +
      `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
      `<wp:extent cx="${cx}" cy="${cy}"/>` +
      `<wp:docPr id="1" name="ERD diagram"/>` +
      `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:nvPicPr><pic:cNvPr id="0" name="diagram"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`,
    { align: 'center', spaceAfter: 80 },
  );
}

function blockXml(block: ReportBlock, locale: ReportLocale, imageRelId: string | null, imageSize: { w: number; h: number }): string {
  switch (block.type) {
    case 'pageBreak':
      return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    case 'heading': {
      const style = block.level === 1 ? 'Heading1' : block.level === 2 ? 'Heading2' : 'Heading3';
      return pickLines(block.text, locale)
        .map((line) => textParagraph(line, { style, keepNext: true, spaceBefore: block.level === 1 ? 360 : 240, spaceAfter: 120 }))
        .join('');
    }
    case 'paragraph':
      return pickLines(block.text, locale)
        .map((line) => textParagraph(line, { sizeHalfPoints: 22, spaceAfter: 120 }))
        .join('');
    case 'bullets':
      return block.items
        .flatMap((item) => pickLines(item, locale))
        .map((line) => {
          const rtl = isArabic(line);
          return paragraph(run(`${rtl ? '• ' : '• '}${line}`, { sizeHalfPoints: 22, rtl }), {
            rtl, spaceAfter: 60,
          });
        })
        .join('');
    case 'code': {
      const title = block.title
        ? pickLines(block.title, locale).map((line) => textParagraph(line, { bold: true, sizeHalfPoints: 18, spaceAfter: 40 })).join('')
        : '';
      const code = paragraph(
        run(block.code, { font: 'Consolas', sizeHalfPoints: 16, rtl: false }),
        { rtl: false, align: 'left', spaceAfter: 0, shading: 'F3F6F8' },
      );
      return title + code + paragraph('', { spaceAfter: 160 });
    }
    case 'table':
      return tableXml(block.headers, block.rows, locale);
    case 'image': {
      const caption = pickLines(block.caption, locale)
        .map((line) => textParagraph(line, { italic: true, sizeHalfPoints: 18, align: 'center', color: '506473' }))
        .join('');
      return (imageRelId ? imageParagraph(imageRelId, imageSize.w, imageSize.h) : '') + caption;
    }
  }
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr>
    <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Traditional Arabic"/>
    <w:sz w:val="22"/><w:szCs w:val="22"/>
    <w:lang w:val="en-US" w:bidi="ar-EG"/>
  </w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:bCs/><w:color w:val="122636"/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:bCs/><w:color w:val="122636"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:bCs/><w:color w:val="1B4F5A"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:b/><w:bCs/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr></w:style>
</w:styles>`;

function contentTypesXml(hasImage: boolean, imageFormat: 'png' | 'jpeg'): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasImage ? `<Default Extension="${imageFormat === 'png' ? 'png' : 'jpg'}" ContentType="image/${imageFormat}"/>` : ''}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;
}

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

function documentRelsXml(hasImage: boolean, imageFormat: 'png' | 'jpeg'): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${hasImage ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/diagram.${imageFormat === 'png' ? 'png' : 'jpg'}"/>` : ''}
</Relationships>`;
}

function corePropsXml(report: ReportModel): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(report.title.ar)}</dc:title>
  <dc:creator>ERDForge</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${report.generatedAt}T00:00:00Z</dcterms:created>
</cp:coreProperties>`;
}

function documentXml(report: ReportModel, imageRelId: string | null, imageSize: { w: number; h: number }): string {
  const locale = report.locale;
  const cover = [
    paragraph('', { spaceAfter: 1200 }),
    ...pickLines(report.title, locale).map((line) =>
      textParagraph(line, { style: 'Title', align: 'center', spaceAfter: 240 }),
    ),
    ...pickLines(report.subtitle, locale).map((line) =>
      textParagraph(line, { align: 'center', sizeHalfPoints: 24, color: '506473', spaceAfter: 160 }),
    ),
    textParagraph(report.generatedAt, { align: 'center', sizeHalfPoints: 22, color: '506473' }),
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
  ].join('');
  const body = report.blocks.map((block) => blockXml(block, locale, imageRelId, imageSize)).join('');
  const section =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>' +
    '</w:sectPr>';
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<w:body>${cover}${body}${section}</w:body></w:document>`
  );
}

/** Render the report to DOCX bytes (hand-built OOXML, no extra library). */
export function generateReportDocxBytes(model: SchemaModel, options: ReportDocxOptions = {}): Uint8Array {
  const report = options.report ?? buildReportModel(model, {
    ...options,
    hasDiagram: options.hasDiagram ?? Boolean(options.diagramImage),
  });
  const image = options.diagramImage;
  const imageFormat = image?.format ?? 'png';
  const imageSize = { w: image?.widthPx ?? 1200, h: image?.heightPx ?? 750 };
  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: contentTypesXml(Boolean(image), imageFormat) },
    { name: '_rels/.rels', data: ROOT_RELS_XML },
    { name: 'word/document.xml', data: documentXml(report, image ? 'rId2' : null, imageSize) },
    { name: 'word/styles.xml', data: STYLES_XML },
    { name: 'word/_rels/document.xml.rels', data: documentRelsXml(Boolean(image), imageFormat) },
    { name: 'docProps/core.xml', data: corePropsXml(report) },
  ];
  if (image) {
    entries.push({
      name: `word/media/diagram.${imageFormat === 'png' ? 'png' : 'jpg'}`,
      data: image.data,
    });
  }
  return createZip(entries);
}

export function generateReportDocx(model: SchemaModel, options: ReportDocxOptions = {}): Blob {
  return new Blob([generateReportDocxBytes(model, options) as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

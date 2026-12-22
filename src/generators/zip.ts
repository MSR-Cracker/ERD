/**
 * Minimal, dependency-free ZIP writer/reader (STORE method, no compression).
 *
 * Stored (uncompressed) entries are valid ZIP and are accepted by every
 * unzip tool, Word (DOCX), and MySQL Workbench (.mwb). The trade-off is
 * size: text/SQL entries stay uncompressed. That is acceptable for the
 * generated project package (SQL + report) and keeps this module pure,
 * synchronous and testable in Node and the browser alike.
 */

export interface ZipEntryInput {
  /** Path inside the archive, e.g. "schema.sql" or "word/document.xml". */
  name: string;
  data: Uint8Array | string;
  /** Entry timestamp. Defaults to a fixed date so output is reproducible. */
  modifiedAt?: Date;
}

export interface ZipEntryInfo {
  name: string;
  size: number;
  crc32: number;
  method: number;
  offset: number;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Fixed default timestamp (2024-01-01) keeps generated archives byte-stable. */
export const ZIP_DEFAULT_DATE = new Date(Date.UTC(2024, 0, 1, 0, 0, 0));

function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const day =
    ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const time =
    (date.getUTCHours() << 11) |
    (date.getUTCMinutes() << 5) |
    Math.floor(date.getUTCSeconds() / 2);
  return { time, day };
}

function normalizeName(name: string): string {
  const cleaned = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.split('/').includes('..')) {
    throw new Error(`Invalid ZIP entry name: ${JSON.stringify(name)}`);
  }
  return cleaned;
}

/** Build a ZIP archive (STORE) from the given entries. */
export function createZip(entries: ZipEntryInput[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeName(entry.name);
    const nameBytes = encoder.encode(name);
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const crc = crc32(data);
    const { time, day } = dosDateTime(entry.modifiedAt ?? ZIP_DEFAULT_DATE);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header signature
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // flags: UTF-8 names
    local.setUint16(8, 0, true); // method: STORE
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true); // compressed size
    local.setUint32(22, data.length, true); // uncompressed size
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true); // extra length
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);

    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true); // central directory signature
    header.setUint16(4, 20, true); // version made by
    header.setUint16(6, 20, true); // version needed
    header.setUint16(8, 0x0800, true);
    header.setUint16(10, 0, true);
    header.setUint16(12, time, true);
    header.setUint16(14, day, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, data.length, true);
    header.setUint32(24, data.length, true);
    header.setUint16(28, nameBytes.length, true);
    // extra/comment/disk/attrs stay zero; external attrs mark a regular file.
    header.setUint32(38, 0x81a40000, true);
    header.setUint32(42, offset, true);
    central.push(new Uint8Array(header.buffer), nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }

  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...chunks, ...central, new Uint8Array(end.buffer)]) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

export function createZipBlob(entries: ZipEntryInput[], type = 'application/zip'): Blob {
  return new Blob([createZip(entries) as BlobPart], { type });
}

/** List entries by walking the central directory. Throws on malformed input. */
export function listZipEntries(bytes: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find End Of Central Directory (scan backwards; comment length is 0 for ours).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a ZIP archive: end of central directory not found.');
  const count = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  const entries: ZipEntryInfo[] = [];
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Malformed ZIP archive: bad central directory entry.');
    }
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const offset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.push({ name, size, crc32: crc, method, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Read one stored entry. Returns undefined when absent; throws on CRC mismatch. */
export function readZipEntry(bytes: Uint8Array, name: string): Uint8Array | undefined {
  const info = listZipEntries(bytes).find((entry) => entry.name === name);
  if (!info) return undefined;
  if (info.method !== 0) throw new Error(`Unsupported ZIP compression method ${info.method} for ${name}.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(info.offset, true) !== 0x04034b50) {
    throw new Error('Malformed ZIP archive: bad local file header.');
  }
  const nameLength = view.getUint16(info.offset + 26, true);
  const extraLength = view.getUint16(info.offset + 28, true);
  const start = info.offset + 30 + nameLength + extraLength;
  const data = bytes.slice(start, start + info.size);
  if (crc32(data) !== info.crc32) throw new Error(`CRC mismatch reading ZIP entry ${name}.`);
  return data;
}

export function readZipTextEntry(bytes: Uint8Array, name: string): string | undefined {
  const data = readZipEntry(bytes, name);
  return data ? decoder.decode(data) : undefined;
}

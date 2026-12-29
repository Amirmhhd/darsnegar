// Minimal store-only (no compression) ZIP writer. JPEG slides and text do
// not need another compressor, and this keeps the study pack a single file
// with zero dependencies. Pure logic, unit-tested under node.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError(`crc32 needs a Uint8Array, got ${bytes === null ? 'null' : typeof bytes}`);
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const MAX_ENTRIES = 0xffff; // EOCD count is uint16; no ZIP64 here
const MAX_NAME_BYTES = 0xffff; // header name length is uint16
const MAX_UINT32 = 0xffffffff; // sizes/offsets are uint32 without ZIP64

function validateFiles(files) {
  if (!Array.isArray(files)) throw new TypeError('buildZip needs an array of files');
  if (files.length > MAX_ENTRIES) {
    throw new RangeError(`too many ZIP entries: ${files.length} > ${MAX_ENTRIES} (ZIP64 not supported)`);
  }
}

/**
 * Build the archive as parts (headers + caller data, no copies of data).
 * @param {Array<{name:string, data:Uint8Array, part?:Blob|Uint8Array}>} files
 *   `part` overrides what goes into the parts list (e.g. the original Blob,
 *   so a Blob-based archive never copies slide bytes); `data` is still the
 *   bytes used for CRC/size.
 * @returns {Array<Uint8Array|Blob>} parts in archive order
 */
export function buildZipParts(files) {
  validateFiles(files);
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    if (typeof file?.name !== 'string' || file.name.length === 0) {
      throw new TypeError('ZIP entry name must be a non-empty string');
    }
    if (!(file.data instanceof Uint8Array)) {
      throw new TypeError(
        `ZIP entry "${file.name}" data must be a Uint8Array, got ${file.data === null ? 'null' : typeof file.data}`,
      );
    }
    const nameBytes = encoder.encode(file.name);
    if (nameBytes.length > MAX_NAME_BYTES) {
      throw new RangeError(
        `ZIP entry name too long: ${nameBytes.length} bytes > ${MAX_NAME_BYTES} ("${file.name.slice(0, 40)}…")`,
      );
    }
    const crc = crc32(file.data);
    const size = file.data.length;
    if (size > MAX_UINT32 || offset > MAX_UINT32) {
      throw new RangeError('ZIP archive too large without ZIP64 (4 GiB limit)');
    }

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true); // method: store
    local.setUint16(10, 0, true); // mod time
    local.setUint16(12, 0x21, true); // mod date: 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true); // compressed size
    local.setUint32(22, size, true); // uncompressed size
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true); // extra length
    chunks.push(new Uint8Array(local.buffer), nameBytes, file.part ?? file.data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); // central directory header
    cen.setUint16(4, 20, true); // version made by
    cen.setUint16(6, 20, true); // version needed
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, 0, true);
    cen.setUint16(14, 0x21, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, size, true);
    cen.setUint32(24, size, true);
    cen.setUint16(28, nameBytes.length, true);
    // extra/comment/disk/attrs all zero (bytes 30..41)
    cen.setUint32(42, offset, true); // local header offset
    central.push(new Uint8Array(cen.buffer), nameBytes);

    offset += 30 + nameBytes.length + size;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  if (centralSize > MAX_UINT32 || offset + centralSize > MAX_UINT32) {
    throw new RangeError('ZIP archive too large without ZIP64 (4 GiB limit)');
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  return [...chunks, ...central, new Uint8Array(end.buffer)];
}

/**
 * @param {Array<{name:string, data:Uint8Array}>} files
 * @returns {Uint8Array} a valid ZIP archive (stored entries, UTF-8 names)
 */
export function buildZip(files) {
  const parts = buildZipParts(files);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/**
 * Blob archive without copying file bytes into one big Uint8Array.
 * Entries may pass `data` as a Blob (read once for CRC) or Uint8Array.
 * @param {Array<{name:string, data:Uint8Array|Blob}>} files
 * @returns {Promise<Blob>}
 */
export async function buildZipBlob(files) {
  validateFiles(files);
  const prepared = [];
  for (const file of files) {
    if (typeof Blob !== 'undefined' && file?.data instanceof Blob) {
      const bytes = new Uint8Array(await file.data.arrayBuffer());
      prepared.push({ name: file.name, data: bytes, part: file.data });
    } else {
      prepared.push(file); // buildZipParts validates data type
    }
  }
  return new Blob(buildZipParts(prepared), { type: 'application/zip' });
}

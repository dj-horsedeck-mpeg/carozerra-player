import zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

/**
 * Minimal zero-dependency ZIP Central Directory extractor supporting Store (0)
 * and Deflate (8) entries. Used to unpack user-requested runtime asset packs.
 */
export function extractZipEntries(zipBytes: Uint8Array): ZipEntry[] {
  const buf = Buffer.isBuffer(zipBytes)
    ? zipBytes
    : Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive (too short)");
  }

  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive (missing EOCD)");
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) {
    throw new Error("Invalid ZIP archive (corrupt central directory offset)");
  }

  const out: ZipEntry[] = [];
  let cursor = cdOffset;
  let totalUnpacked = 0;

  for (let i = 0; i < entryCount && cursor + 46 <= eocdOffset; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const name = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (compSize > MAX_ENTRY_BYTES || uncompSize > MAX_ENTRY_BYTES) {
      throw new Error(`ZIP entry ${name} exceeds safety limit`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const compressed = buf.subarray(dataStart, dataEnd);
    let raw: Buffer;
    if (method === 0) {
      raw = compressed;
    } else if (method === 8) {
      raw = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      continue;
    }

    totalUnpacked += raw.length;
    if (totalUnpacked > MAX_TOTAL_BYTES) {
      throw new Error("ZIP archive exceeds total extracted size limit");
    }
    out.push({ name, bytes: new Uint8Array(raw) });
  }

  return out;
}

import { Gunzip, gzipSync } from "fflate";

export const LKD_MAGIC = "zLKD";
export const LKD_HEADER_BYTES = 20;
const MAX_LKD_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_LKD_WIDTH = 4096;
const MAX_LKD_HEIGHT = 65536;
const MAX_LKD_FRAMES = 4096;

export interface LkdClip {
  name: string;
  version: number;
  width: number;
  height: number;
  frameCount: number;
  /** Each frame is width * height * 4 RGBA bytes, row-major, top-down. */
  frames: Uint8ClampedArray[];
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function readI32LE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset]! |
    (buf[offset + 1]! << 8) |
    (buf[offset + 2]! << 16) |
    (buf[offset + 3]! << 24)
  );
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function writeU32LE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
  buf[offset + 2] = (val >>> 16) & 0xff;
  buf[offset + 3] = (val >>> 24) & 0xff;
}

function writeU16LE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
}

function extractFirstTarMember(tar: Uint8Array, name: string): Uint8Array {
  if (tar.length < 512) {
    throw new Error(`${name}: truncated tar payload (${tar.length} bytes)`);
  }
  let sizeStr = "";
  for (let i = 124; i < 136; i++) {
    const ch = tar[i]!;
    if (ch === 0) break;
    sizeStr += String.fromCharCode(ch);
  }
  const memberSize = Number.parseInt(sizeStr.trim(), 8);
  if (!Number.isFinite(memberSize) || memberSize <= 0) {
    throw new Error(`${name}: unreadable tar member size "${sizeStr.trim()}"`);
  }
  if (512 + memberSize > tar.length) {
    throw new Error(
      `${name}: tar member (${memberSize}) overruns archive (${tar.length})`
    );
  }
  return tar.subarray(512, 512 + memberSize);
}

function sliceBmp(
  bmp: Uint8Array,
  declaredFrames: number,
  version: number,
  name: string
): LkdClip {
  if (bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4d) {
    throw new Error(`${name}: tar member is not a valid BMP`);
  }
  const pixOffset = readU32LE(bmp, 0x0a);
  const width = readI32LE(bmp, 0x12);
  const rawHeight = readI32LE(bmp, 0x16);
  const bottomUp = rawHeight > 0;
  const height = Math.abs(rawHeight);
  const bpp = readU16LE(bmp, 0x1c);

  if (bpp !== 24) {
    throw new Error(`${name}: expected 24bpp BMP, got ${bpp}`);
  }
  if (width <= 0 || height <= 0 || width > MAX_LKD_WIDTH || height > MAX_LKD_HEIGHT) {
    throw new Error(`${name}: invalid BMP dimensions ${width}x${height}`);
  }

  const frameCount =
    declaredFrames > 0 ? declaredFrames : Math.max(1, Math.floor(height / 64));
  if (frameCount <= 0 || frameCount > MAX_LKD_FRAMES || height % frameCount !== 0) {
    throw new Error(
      `${name}: BMP height ${height} does not divide evenly into ${frameCount} frames`
    );
  }

  const frameHeight = height / frameCount;
  const rowBytes = width * 3;
  const stride = rowBytes + ((4 - (rowBytes % 4)) % 4);
  if (pixOffset + stride * height > bmp.length) {
    throw new Error(`${name}: BMP pixel data overruns buffer`);
  }

  const frames: Uint8ClampedArray[] = new Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const rgba = new Uint8ClampedArray(width * frameHeight * 4);
    for (let y = 0; y < frameHeight; y++) {
      const stripY = f * frameHeight + y;
      const fileRow = bottomUp ? height - 1 - stripY : stripY;
      let src = pixOffset + fileRow * stride;
      let dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const b = bmp[src]!;
        const g = bmp[src + 1]!;
        const r = bmp[src + 2]!;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = 255;
        src += 3;
        dst += 4;
      }
    }
    frames[f] = rgba;
  }

  return {
    name,
    version,
    width,
    height: frameHeight,
    frameCount,
    frames,
  };
}

function safeGunzip(gz: Uint8Array, name: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = new Gunzip((chunk) => {
    total += chunk.length;
    if (total > MAX_LKD_DECOMPRESSED_BYTES) {
      throw new Error(
        `${name}: decompressed payload exceeds ${MAX_LKD_DECOMPRESSED_BYTES} bytes`
      );
    }
    chunks.push(chunk);
  });
  for (let off = 0; off < gz.length; off += 65_536) {
    const end = Math.min(gz.length, off + 65_536);
    stream.push(gz.subarray(off, end), end >= gz.length);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Decode a Pioneer `.lkd` ("zLKD" + gzip + tar + 24-bit BMP) animation buffer
 * into top-down RGBA frame buffers (typically 60 frames of 256x64).
 */
export function decodeLkd(data: Uint8Array, name = "<lkd>"): LkdClip {
  if (data.length < LKD_HEADER_BYTES) {
    throw new Error(`${name}: file too short (${data.length} bytes)`);
  }
  const magic = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!);
  if (magic !== LKD_MAGIC) {
    throw new Error(`${name}: invalid magic "${magic}" (expected "${LKD_MAGIC}")`);
  }
  const version = readU32LE(data, 4);
  const declaredFrames = readU32LE(data, 0x10);
  const tar = safeGunzip(data.subarray(LKD_HEADER_BYTES), name);
  const bmp = extractFirstTarMember(tar, name);
  return sliceBmp(bmp, declaredFrames, version, name);
}

/**
 * Encode RGBA frames (e.g. 60 x 256x64) into a valid `.lkd` binary buffer.
 * Used for MIT-licensed original clips and round-trip decoder tests.
 */
export function encodeLkd(
  frames: Uint8ClampedArray[],
  width = 256,
  frameHeight = 64,
  bmpName = "animation.bmp"
): Uint8Array {
  if (!frames.length) {
    throw new Error("encodeLkd requires at least 1 frame");
  }
  const frameCount = frames.length;
  const totalHeight = frameHeight * frameCount;
  const stride = (width * 3 + 3) & ~3;
  const pixSize = stride * totalHeight;
  const bmp = new Uint8Array(54 + pixSize);

  // BMP header (24-bit bottom-up BGR)
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  writeU32LE(bmp, 0x02, bmp.length);
  writeU32LE(bmp, 0x0a, 54);
  writeU32LE(bmp, 0x0e, 40);
  writeU32LE(bmp, 0x12, width);
  writeU32LE(bmp, 0x16, totalHeight);
  writeU16LE(bmp, 0x1a, 1);
  writeU16LE(bmp, 0x1c, 24);
  writeU32LE(bmp, 0x22, pixSize);

  for (let f = 0; f < frameCount; f++) {
    const rgba = frames[f]!;
    for (let y = 0; y < frameHeight; y++) {
      const stripY = f * frameHeight + y;
      const fileRow = totalHeight - 1 - stripY;
      let dst = 54 + fileRow * stride;
      let src = y * width * 4;
      for (let x = 0; x < width; x++) {
        bmp[dst] = rgba[src + 2]!;
        bmp[dst + 1] = rgba[src + 1]!;
        bmp[dst + 2] = rgba[src]!;
        dst += 3;
        src += 4;
      }
    }
  }

  // POSIX ustar 512-byte header + padded data + 1024-byte EOF
  const paddedBmpLen = Math.ceil(bmp.length / 512) * 512;
  const tar = new Uint8Array(512 + paddedBmpLen + 1024);
  const nameBytes = new TextEncoder().encode(bmpName.slice(0, 99));
  tar.set(nameBytes, 0);
  const writeAscii = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) tar[off + i] = str.charCodeAt(i);
  };
  writeAscii(100, "0000644\0");
  writeAscii(108, "0000000\0");
  writeAscii(116, "0000000\0");
  writeAscii(124, bmp.length.toString(8).padStart(11, "0") + "\0");
  writeAscii(136, "00000000000\0");
  writeAscii(148, "        ");
  tar[156] = "0".charCodeAt(0);
  writeAscii(257, "ustar\0");
  writeAscii(263, "00");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += tar[i]!;
  writeAscii(148, sum.toString(8).padStart(6, "0") + "\0 ");
  tar.set(bmp, 512);

  const gz = gzipSync(tar, { level: 6 });
  const out = new Uint8Array(LKD_HEADER_BYTES + gz.length);
  for (let i = 0; i < LKD_MAGIC.length; i++) out[i] = LKD_MAGIC.charCodeAt(i);
  writeU32LE(out, 4, 3);
  writeU32LE(out, 8, 1);
  writeU32LE(out, 12, 7);
  writeU32LE(out, 16, frameCount);
  out.set(gz, LKD_HEADER_BYTES);
  return out;
}

import fs from "node:fs";
import path from "node:path";

export const PLAYABLE_EXT = new Set([
  ".mp3",
  ".m4a",
  ".aac",
  ".flac",
  ".ogg",
  ".opus",
  ".wav",
  ".aiff",
  ".aif",
  ".webm",
]);

export const DRM_EXT = new Set([".m4p"]);

export const SCANNABLE_EXT = new Set([...PLAYABLE_EXT, ...DRM_EXT]);

export const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".m4p": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
  ".webm": "audio/webm",
};

const COVER_NAMES = [
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "folder.jpg",
  "folder.jpeg",
  "folder.png",
  "front.jpg",
  "front.png",
];

export interface ParsedAudioTags {
  title: string;
  artist: string;
  album: string;
  track: number;
  year: number;
  dur: number;
  kbps: number;
  khz: number;
  fmt: string;
  playable: boolean;
  drmProtected: boolean;
  drmReason?: string;
  hasCover: boolean;
  folderCover: string;
  cover: { mime: string; data: Buffer } | null;
  hasLrc: boolean;
  lrcPath: string;
  lyrics: string;
}

function readSlice(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, offset);
  return n < length ? buf.subarray(0, n) : buf;
}

function syncsafe(b: Buffer, o: number): number {
  return (
    ((b[o]! & 0x7f) << 21) |
    ((b[o + 1]! & 0x7f) << 14) |
    ((b[o + 2]! & 0x7f) << 7) |
    (b[o + 3]! & 0x7f)
  );
}

function stripTrailingNulls(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0) end--;
  return s.slice(0, end).trim();
}

function decodeId3Text(buf: Buffer, enc: number): string {
  if (!buf.length) return "";
  if (enc === 1 || enc === 2) {
    let start = 0;
    let be = enc === 2;
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      start = 2;
      be = false;
    } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      start = 2;
      be = true;
    }
    let sub = buf.subarray(start);
    if (sub.length % 2 === 1) sub = sub.subarray(0, sub.length - 1);
    if (be) {
      const sw = Buffer.allocUnsafe(sub.length);
      for (let i = 0; i < sub.length; i += 2) {
        sw[i] = sub[i + 1]!;
        sw[i + 1] = sub[i]!;
      }
      sub = sw;
    }
    return stripTrailingNulls(sub.toString("utf16le"));
  }
  if (enc === 3) return stripTrailingNulls(buf.toString("utf8"));
  return stripTrailingNulls(buf.toString("latin1"));
}

const MP3_BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SR: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

type PartialMeta = Partial<
  Pick<
    ParsedAudioTags,
    | "title"
    | "artist"
    | "album"
    | "track"
    | "year"
    | "dur"
    | "kbps"
    | "khz"
    | "hasCover"
    | "cover"
    | "lyrics"
    | "drmProtected"
    | "drmReason"
  >
>;

function parseId3TagBuffer(
  tag: Buffer,
  ver: number,
  wantCover: boolean,
  out: PartialMeta
): void {
  let pos = 0;
  while (pos + 10 <= tag.length) {
    const id = tag.toString("ascii", pos, pos + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = ver === 4 ? syncsafe(tag, pos + 4) : tag.readUInt32BE(pos + 4);
    if (fsize <= 0 || pos + 10 + fsize > tag.length) break;
    const data = tag.subarray(pos + 10, pos + 10 + fsize);
    pos += 10 + fsize;
    const enc = data[0] ?? 0;
    if (id === "TIT2") out.title = decodeId3Text(data.subarray(1), enc);
    else if (id === "TPE1") out.artist = decodeId3Text(data.subarray(1), enc);
    else if (id === "TALB") out.album = decodeId3Text(data.subarray(1), enc);
    else if (id === "TRCK")
      out.track = Number.parseInt(decodeId3Text(data.subarray(1), enc), 10) || 0;
    else if (id === "TDRC" || id === "TYER")
      out.year = Number.parseInt(decodeId3Text(data.subarray(1), enc), 10) || 0;
    else if (id === "APIC" && data.length > 10 && !out.hasCover) {
      out.hasCover = true;
      if (wantCover) {
        let p = 1;
        const mEnd = data.indexOf(0, p);
        if (mEnd > p) {
          const mime = data.toString("latin1", p, mEnd) || "image/jpeg";
          p = mEnd + 2;
          if (enc === 1 || enc === 2) {
            while (p + 1 < data.length && !(data[p] === 0 && data[p + 1] === 0)) p += 2;
            p += 2;
          } else {
            while (p < data.length && data[p] !== 0) p++;
            p += 1;
          }
          if (p < data.length) out.cover = { mime, data: Buffer.from(data.subarray(p)) };
        }
      }
    }
  }
}

function parseMp3(fd: number, size: number, wantCover: boolean): PartialMeta {
  const out: PartialMeta = {};
  const head = readSlice(fd, 0, Math.min(size, 10));
  let audioStart = 0;

  if (head.length === 10 && head.toString("ascii", 0, 3) === "ID3") {
    const ver = head[3]!;
    const tagSize = syncsafe(head, 6);
    audioStart = 10 + tagSize;
    const tag = readSlice(fd, 10, Math.min(tagSize, wantCover ? 8 * 1024 * 1024 : 512 * 1024));
    parseId3TagBuffer(tag, ver, wantCover, out);
  }

  const probe = readSlice(fd, audioStart, Math.min(size - audioStart, 16384));
  for (let i = 0; i + 4 <= probe.length; i++) {
    if (probe[i] === 0xff && (probe[i + 1]! & 0xe0) === 0xe0) {
      const mpegVer = (probe[i + 1]! >> 3) & 3;
      const layer = (probe[i + 1]! >> 1) & 3;
      const brIdx = (probe[i + 2]! >> 4) & 15;
      const srIdx = (probe[i + 2]! >> 2) & 3;
      const sr = MP3_SR[mpegVer]?.[srIdx] ?? 0;
      const br = (mpegVer === 3 ? MP3_BR_V1 : MP3_BR_V2)[brIdx] ?? 0;
      if (layer === 1 && sr && br) {
        out.khz = Math.round(sr / 1000);
        out.kbps = br;
        out.dur = Math.round(((size - audioStart) * 8) / br);
        break;
      }
    }
  }
  return out;
}

function parseFlac(fd: number, size: number, wantCover: boolean): PartialMeta {
  const out: PartialMeta = {};
  if (readSlice(fd, 0, 4).toString("ascii") !== "fLaC") return out;
  let pos = 4;
  for (let iter = 0; iter < 64 && pos + 4 <= size; iter++) {
    const hdr = readSlice(fd, pos, 4);
    const last = (hdr[0]! & 0x80) !== 0;
    const type = hdr[0]! & 0x7f;
    const len = (hdr[1]! << 16) | (hdr[2]! << 8) | hdr[3]!;
    pos += 4;
    if (type === 0 && len >= 18) {
      const b = readSlice(fd, pos, 18);
      const sr = (b[10]! << 12) | (b[11]! << 4) | (b[12]! >> 4);
      const totalSamples = (b[13]! & 0x0f) * 4294967296 + b.readUInt32BE(14);
      if (sr > 0) {
        out.khz = Math.round(sr / 1000);
        if (totalSamples > 0) {
          out.dur = Math.round((totalSamples / sr) * 1000);
          if (out.dur > 1000) out.kbps = Math.round((size * 8) / out.dur);
        }
      }
    } else if (type === 4 && len < 1024 * 1024) {
      const b = readSlice(fd, pos, len);
      let p = 0;
      if (p + 4 <= b.length) {
        p += 4 + b.readUInt32LE(p);
        if (p + 4 <= b.length) {
          const count = b.readUInt32LE(p);
          p += 4;
          for (let i = 0; i < count && p + 4 <= b.length; i++) {
            const clen = b.readUInt32LE(p);
            p += 4;
            if (p + clen > b.length) break;
            const s = b.toString("utf8", p, p + clen);
            p += clen;
            const eq = s.indexOf("=");
            if (eq > 0) {
              const k = s.slice(0, eq).toUpperCase();
              const v = s.slice(eq + 1).trim();
              if (k === "TITLE") out.title = v;
              else if (k === "ARTIST") out.artist = out.artist ? `${out.artist}, ${v}` : v;
              else if (k === "ALBUM") out.album = v;
              else if (k === "TRACKNUMBER") out.track = Number.parseInt(v, 10) || 0;
              else if (k === "DATE" || k === "YEAR") out.year = Number.parseInt(v, 10) || 0;
              else if (k === "LYRICS" || k === "UNSYNCEDLYRICS") out.lyrics = v;
            }
          }
        }
      }
    } else if (type === 6) {
      out.hasCover = true;
      if (wantCover && !out.cover && len < 10 * 1024 * 1024) {
        const b = readSlice(fd, pos, len);
        let p = 4;
        if (p + 4 <= b.length) {
          const mlen = b.readUInt32BE(p);
          p += 4;
          const mime = b.toString("ascii", p, p + mlen) || "image/jpeg";
          p += mlen;
          const dlen = b.readUInt32BE(p);
          p += 4 + dlen + 16;
          if (p + 4 <= b.length) {
            const ilen = b.readUInt32BE(p);
            p += 4;
            if (p + ilen <= b.length) out.cover = { mime, data: Buffer.from(b.subarray(p, p + ilen)) };
          }
        }
      }
    }
    pos += len;
    if (last) break;
  }
  return out;
}

function parseWav(fd: number, size: number): PartialMeta {
  const out: PartialMeta = {};
  const b = readSlice(fd, 0, Math.min(size, 4096));
  if (
    b.length < 44 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return out;
  }
  let pos = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (pos + 8 <= b.length) {
    const id = b.toString("ascii", pos, pos + 4);
    const len = b.readUInt32LE(pos + 4);
    pos += 8;
    if (id === "fmt " && pos + 16 <= b.length) {
      const sr = b.readUInt32LE(pos + 4);
      byteRate = b.readUInt32LE(pos + 8);
      if (sr > 0) out.khz = Math.round(sr / 1000);
      if (byteRate > 0) out.kbps = Math.round((byteRate * 8) / 1000);
    } else if (id === "data") {
      dataSize = len;
      break;
    }
    pos += len + (len & 1);
  }
  if (byteRate > 0 && dataSize > 0) {
    out.dur = Math.round((dataSize / byteRate) * 1000);
  }
  return out;
}

function parseExtended80(buf: Buffer, offset: number): number {
  const expon = ((buf[offset]! & 0x7f) << 8) | buf[offset + 1]!;
  const hiMant = buf.readUInt32BE(offset + 2);
  const loMant = buf.readUInt32BE(offset + 6);
  if (expon === 0 && hiMant === 0 && loMant === 0) return 0;
  const e = expon - 16383;
  const f = (hiMant * Math.pow(2, -31) + loMant * Math.pow(2, -63)) * Math.pow(2, e);
  return Math.round(f);
}

function parseAiff(fd: number, size: number, wantCover: boolean): PartialMeta {
  const out: PartialMeta = {};
  const hdr = readSlice(fd, 0, Math.min(size, 12));
  if (hdr.length < 12 || hdr.toString("ascii", 0, 4) !== "FORM") return out;
  const formType = hdr.toString("ascii", 8, 12);
  if (formType !== "AIFF" && formType !== "AIFC") return out;

  let pos = 12;
  let iter = 0;
  while (pos + 8 <= size && iter++ < 64) {
    const ch = readSlice(fd, pos, 8);
    const id = ch.toString("ascii", 0, 4);
    const len = ch.readUInt32BE(pos + 4 - pos);
    pos += 8;
    if (id === "COMM" && len >= 18) {
      const b = readSlice(fd, pos, Math.min(len, 22));
      const channels = b.readUInt16BE(0);
      const sampleFrames = b.readUInt32BE(2);
      const sampleSize = b.readUInt16BE(6);
      const sr = parseExtended80(b, 8);
      if (sr > 0) {
        out.khz = Math.round(sr / 1000);
        if (sampleFrames > 0) {
          out.dur = Math.round((sampleFrames / sr) * 1000);
        }
        if (channels > 0 && sampleSize > 0) {
          out.kbps = Math.round((sr * channels * sampleSize) / 1000);
        }
      }
    } else if (id === "ID3 " && len >= 10 && len < 8 * 1024 * 1024) {
      const id3Buf = readSlice(fd, pos, len);
      if (id3Buf.toString("ascii", 0, 3) === "ID3") {
        parseId3TagBuffer(id3Buf.subarray(10), id3Buf[3]!, wantCover, out);
      }
    }
    pos += len + (len & 1);
  }
  return out;
}

function parseMp4(fd: number, size: number, wantCover: boolean): PartialMeta {
  const out: PartialMeta = {};
  const walkAtoms = (start: number, end: number, depth = 0) => {
    if (depth > 8) return;
    let pos = start;
    while (pos + 8 <= end) {
      const hdr = readSlice(fd, pos, 8);
      let len = hdr.readUInt32BE(0);
      const name = hdr.toString("latin1", 4, 8);
      let body = pos + 8;
      if (len === 1 && pos + 16 <= end) {
        const ext = readSlice(fd, pos + 8, 8);
        len = Number(ext.readBigUInt64BE(0));
        body = pos + 16;
      } else if (len === 0) {
        len = end - pos;
      }
      if (len < 8 || pos + len > end) break;
      const next = pos + len;

      if (
        name === "moov" ||
        name === "udta" ||
        name === "ilst" ||
        name === "trak" ||
        name === "mdia" ||
        name === "minf" ||
        name === "stbl"
      ) {
        walkAtoms(body, next, depth + 1);
      } else if (name === "meta") {
        walkAtoms(body + 4, next, depth + 1);
      } else if (name === "mvhd") {
        const b = readSlice(fd, body, Math.min(32, next - body));
        const ver = b[0];
        const ts = ver === 1 ? b.readUInt32BE(20) : b.readUInt32BE(12);
        const dur =
          ver === 1 ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
        if (ts > 0 && dur > 0) {
          out.dur = Math.round((dur / ts) * 1000);
          if (out.dur > 1000) out.kbps = Math.round((size * 8) / out.dur);
        }
      } else if (name === "stsd" && next - body > 40) {
        const b = readSlice(fd, body, Math.min(512, next - body));
        // Check for FairPlay DRM boxes (drms / drmi / sinf) inside SampleDescription
        const entryFmt = b.toString("latin1", 12, 16);
        if (entryFmt === "drms" || entryFmt === "drmi" || b.includes("sinf")) {
          out.drmProtected = true;
          out.drmReason = "FairPlay DRM protected (.m4p)";
        }
        const srOff = 8 + 24;
        if (srOff + 2 <= b.length) {
          const sr = b.readUInt16BE(srOff);
          if (sr >= 8000 && sr <= 192000) out.khz = Math.round(sr / 1000);
        }
      } else if (
        depth >= 2 &&
        (name === "\xa9nam" ||
          name === "\xa9ART" ||
          name === "\xa9alb" ||
          name === "\xa9day" ||
          name === "\xa9lyr" ||
          name === "trkn" ||
          name === "covr")
      ) {
        const dLen = next - body;
        if (name === "covr") {
          out.hasCover = true;
          if (wantCover && !out.cover && dLen < 10 * 1024 * 1024) {
            const b = readSlice(fd, body, dLen);
            if (b.length > 16 && b.toString("ascii", 4, 8) === "data") {
              const type = b.readUInt32BE(8);
              out.cover = {
                mime: type === 14 ? "image/png" : "image/jpeg",
                data: Buffer.from(b.subarray(16)),
              };
            }
          }
        } else if (dLen > 16 && dLen < 256 * 1024) {
          const b = readSlice(fd, body, dLen);
          if (b.toString("ascii", 4, 8) === "data") {
            const payload = b.subarray(16);
            if (name === "trkn" && payload.length >= 4) {
              out.track = payload.readUInt16BE(2);
            } else {
              const txt = stripTrailingNulls(payload.toString("utf8"));
              if (name === "\xa9nam") out.title = txt;
              else if (name === "\xa9ART") out.artist = txt;
              else if (name === "\xa9alb") out.album = txt;
              else if (name === "\xa9day") out.year = Number.parseInt(txt, 10) || 0;
              else if (name === "\xa9lyr") out.lyrics = txt;
            }
          }
        }
      }
      pos = next;
    }
  };
  walkAtoms(0, size);
  return out;
}

function findFolderCover(dir: string): string {
  for (const name of COVER_NAMES) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // ignore missing
    }
  }
  return "";
}

export function readAudioTags(filePath: string, wantCover = false): ParsedAudioTags {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath, ext);
  const st = fs.statSync(filePath);
  const isDrmExt = DRM_EXT.has(ext);
  let playable = PLAYABLE_EXT.has(ext);
  let meta: PartialMeta = {};

  if ((playable || isDrmExt) && st.size > 0) {
    const fd = fs.openSync(filePath, "r");
    try {
      if (ext === ".mp3") meta = parseMp3(fd, st.size, wantCover);
      else if (ext === ".flac") meta = parseFlac(fd, st.size, wantCover);
      else if (ext === ".wav") meta = parseWav(fd, st.size);
      else if (ext === ".aiff" || ext === ".aif") meta = parseAiff(fd, st.size, wantCover);
      else if (ext === ".m4a" || ext === ".m4p" || ext === ".aac") {
        meta = parseMp4(fd, st.size, wantCover);
      }
    } catch {
      // fallback to filename
    } finally {
      fs.closeSync(fd);
    }
  }

  const drmProtected = isDrmExt || Boolean(meta.drmProtected);
  const drmReason = drmProtected
    ? meta.drmReason || "FairPlay DRM protected (.m4p)"
    : undefined;
  if (drmProtected) playable = false;

  let title = meta.title || "";
  let artist = meta.artist || "";
  if (!title) {
    const dash = base.match(/^(.+?)\s+-\s+(.+)$/);
    if (dash) {
      if (!artist) artist = dash[1]!.trim();
      title = dash[2]!.trim();
    } else {
      title = base;
    }
  }

  const lrcPath = path.join(path.dirname(filePath), `${base}.lrc`);
  let hasLrc = false;
  try {
    hasLrc = fs.statSync(lrcPath).isFile();
  } catch {
    hasLrc = false;
  }

  const folderCover = !meta.hasCover ? findFolderCover(path.dirname(filePath)) : "";
  return {
    title,
    artist,
    album: meta.album || "",
    track: meta.track || 0,
    year: meta.year || 0,
    dur: meta.dur || 0,
    kbps: meta.kbps || 0,
    khz: meta.khz || 0,
    fmt: ext.slice(1).toUpperCase(),
    playable,
    drmProtected,
    drmReason,
    hasCover: Boolean(meta.hasCover || folderCover),
    folderCover,
    cover: meta.cover ?? null,
    hasLrc,
    lrcPath,
    lyrics: wantCover ? meta.lyrics || "" : "",
  };
}

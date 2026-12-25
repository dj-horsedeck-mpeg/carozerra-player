import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  SafeUnzipError,
  encodeLkd,
  safeUnzip,
} from "@carozerra/faceplate/mobile";

import {
  IMPORTED_SKIN_STORAGE_KEY,
  MAX_SKIN_PACK_DOWNLOAD_BYTES,
  MAX_SKIN_PACK_ENTRIES,
  deleteImportedSkinWithPorts,
  downloadSkinPackFromUrl,
  importSkinPackBytesWithPorts,
  importSkinPackFromUrlWithPorts,
  loadImportedSkinWithPorts,
  parseSkinPackZip,
  selectBuiltInSkinWithStorage,
  updatePackClipIndexWithPorts,
  validateSkinPackUrl,
  type SkinPackFetchLike,
  type SkinPackFetchResponse,
  type SkinPackFsPort,
} from "../src/skins/pack.js";
import {
  STOCK_SKIN_STORAGE_KEY,
  loadSkinChoice,
  type SkinChoiceStorage,
} from "../src/skins/stock.js";

interface ZipInputEntry {
  name: string;
  data: Uint8Array;
  deflate?: boolean;
  /** Optional header override for zip-bomb / mismatch tests. */
  overrideOriginalSize?: number;
  overrideCompressedSize?: number;
  compressionMethod?: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries: readonly ZipInputEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.data);
    const method = entry.compressionMethod ?? (entry.deflate ? 8 : 0);
    const comp = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const crc = crc32(rawBuf);
    const declaredComp = entry.overrideCompressedSize ?? comp.length;
    const declaredOrig = entry.overrideOriginalSize ?? rawBuf.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(declaredComp, 18);
    local.writeUInt32LE(declaredOrig, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(declaredComp, 20);
    cd.writeUInt32LE(declaredOrig, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, comp);
    cdParts.push(cd);
    offset += local.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

function validPngBytes(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
}

function validWebpBytes(): Uint8Array {
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
}

function validLkdBytes(seed = 1): Uint8Array {
  const frame = new Uint8ClampedArray(256 * 64 * 4);
  for (let i = 0; i < frame.length; i += 4) {
    frame[i] = (seed * 37) & 0xff;
    frame[i + 1] = 180;
    frame[i + 2] = 240;
    frame[i + 3] = 255;
  }
  return encodeLkd([frame, frame], 256, 64, "clip.bmp");
}

function createMemoryStorage(): SkinChoiceStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

function createFakeSkinFs(): SkinPackFsPort & {
  files: Map<string, Uint8Array>;
  dirs: Set<string>;
} {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["file:///app/Documents"]);
  const skinsRootUri = "file:///app/Documents/skins";

  const trim = (uri: string) => uri.replace(/\/+$/, "");

  return {
    skinsRootUri,
    files,
    dirs,
    async ensureDir(dirUri) {
      dirs.add(trim(dirUri));
    },
    async writeFile(fileUri, bytes) {
      const clean = trim(fileUri);
      const parent = clean.slice(0, clean.lastIndexOf("/"));
      dirs.add(parent);
      files.set(clean, new Uint8Array(bytes));
    },
    async readFile(fileUri) {
      const data = files.get(trim(fileUri));
      if (!data) throw new Error(`File not found: ${fileUri}`);
      return new Uint8Array(data);
    },
    async readPrefix(fileUri, length) {
      const data = files.get(trim(fileUri));
      if (!data) throw new Error(`File not found: ${fileUri}`);
      return new Uint8Array(data.subarray(0, length));
    },
    async getFileSize(fileUri) {
      return files.get(trim(fileUri))?.byteLength ?? null;
    },
    async moveDir(fromUri, toUri) {
      const from = trim(fromUri);
      const to = trim(toUri);
      const movedDirs = new Set<string>();
      for (const dir of dirs) {
        if (dir === from || dir.startsWith(`${from}/`)) {
          movedDirs.add(dir);
        }
      }
      for (const dir of movedDirs) {
        dirs.delete(dir);
        dirs.add(`${to}${dir.slice(from.length)}`);
      }
      const movedFiles: Array<[string, Uint8Array]> = [];
      for (const [k, v] of files.entries()) {
        if (k.startsWith(`${from}/`)) {
          movedFiles.push([k, v]);
        }
      }
      for (const [k, v] of movedFiles) {
        files.delete(k);
        files.set(`${to}${k.slice(from.length)}`, v);
      }
    },
    async removeDir(dirUri) {
      const target = trim(dirUri);
      for (const dir of [...dirs]) {
        if (dir === target || dir.startsWith(`${target}/`)) {
          dirs.delete(dir);
        }
      }
      for (const key of [...files.keys()]) {
        if (key.startsWith(`${target}/`)) {
          files.delete(key);
        }
      }
    },
    async removeFile(fileUri) {
      files.delete(trim(fileUri));
    },
    async exists(uri) {
      const target = trim(uri);
      return dirs.has(target) || files.has(target);
    },
    async listDir(dirUri) {
      const base = trim(dirUri);
      const prefix = `${base}/`;
      const names = new Set<string>();
      for (const dir of dirs) {
        if (dir.startsWith(prefix)) {
          const rest = dir.slice(prefix.length).split("/")[0];
          if (rest) names.add(rest);
        }
      }
      for (const file of files.keys()) {
        if (file.startsWith(prefix)) {
          const rest = file.slice(prefix.length).split("/")[0];
          if (rest) names.add(rest);
        }
      }
      return [...names];
    },
  };
}

function makeResponse(init: {
  status?: number;
  ok?: boolean;
  url?: string;
  headers?: Record<string, string>;
  bytes?: Uint8Array;
  chunks?: Uint8Array[];
}): SkinPackFetchResponse {
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(init.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  const bytes = init.bytes ?? new Uint8Array();
  const status = init.status ?? 200;
  const ok = init.ok ?? (status >= 200 && status < 300);

  return {
    status,
    ok,
    url: init.url,
    headers: {
      get(name: string) {
        return headerMap.get(name.toLowerCase()) ?? null;
      },
    },
    body: init.chunks
      ? {
          getReader() {
            let idx = 0;
            return {
              async read() {
                if (idx >= init.chunks!.length) {
                  return { done: true, value: undefined };
                }
                return { done: false, value: init.chunks![idx++] };
              },
              async cancel() {},
            };
          },
        }
      : null,
    async arrayBuffer() {
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer;
    },
  };
}

describe("1-tap mobile skin pack importing", () => {
  it("imports a valid zip pack with manifest.json, persists atomically, switches skins, and reloads", async () => {
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();

    const manifest = Buffer.from(
      JSON.stringify({
        version: 1,
        name: "Oceanic Neon Pack",
        faceplate: "assets/faceplate.webp",
        clips: ["clips/pulse.lkd", "clips/horizon.lkd"],
      }),
      "utf8"
    );

    const zip = buildTestZip([
      { name: "manifest.json", data: manifest, deflate: true },
      { name: "assets/faceplate.webp", data: validWebpBytes(), deflate: true },
      { name: "clips/pulse.lkd", data: validLkdBytes(1), deflate: false },
      { name: "clips/horizon.lkd", data: validLkdBytes(2), deflate: false },
      { name: "__MACOSX/._faceplate.webp", data: Buffer.from("junk"), deflate: false },
      { name: ".DS_Store", data: Buffer.from("junk"), deflate: false },
      { name: "README.md", data: Buffer.from("# Pack"), deflate: false },
    ]);

    const imported = await importSkinPackBytesWithPorts(zip, {
      fs,
      storage,
      packId: "pack-oceanic-1",
    });

    expect(imported.kind).toBe("pack");
    expect(imported.packId).toBe("pack-oceanic-1");
    expect(imported.name).toBe("Oceanic Neon Pack");
    expect(imported.directoryUri).toBe("file:///app/Documents/skins/pack-oceanic-1");
    expect(imported.imageUri).toBe(
      "file:///app/Documents/skins/pack-oceanic-1/faceplate.webp"
    );
    expect(imported.clips).toHaveLength(2);
    expect(imported.clips.map((c) => c.name)).toEqual(["pulse.lkd", "horizon.lkd"]);
    expect(fs.files.has("file:///app/Documents/skins/pack-oceanic-1/pack.json")).toBe(true);
    expect(fs.dirs.has("file:///app/Documents/skins/.staging-pack-oceanic-1")).toBe(false);
    expect(await loadSkinChoice(storage)).toBe("custom");

    // Switching to built-in skins preserves the imported pack on disk.
    const gunmetal = await selectBuiltInSkinWithStorage("gunmetal", storage);
    expect(gunmetal).toEqual({
      kind: "stock",
      id: "gunmetal",
      name: "Stealth Gunmetal",
    });
    expect(await loadSkinChoice(storage)).toBe("gunmetal");

    // Update active clip index and reload from disk with byte re-validation.
    const updated = await updatePackClipIndexWithPorts(imported, 1, fs);
    expect(updated.activeClipIndex).toBe(1);

    const reloaded = await loadImportedSkinWithPorts(storage, fs);
    expect(reloaded?.kind).toBe("pack");
    if (reloaded?.kind === "pack") {
      expect(reloaded.name).toBe("Oceanic Neon Pack");
      expect(reloaded.clips).toHaveLength(2);
      expect(reloaded.activeClipIndex).toBe(1);
    }
  });

  it("auto-detects faceplate image and .lkd clips without manifest.json and strips a common root directory", async () => {
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();

    const zip = buildTestZip([
      { name: "midnight-deck-main/", data: new Uint8Array(0) },
      { name: "midnight-deck-main/README.txt", data: Buffer.from("notes") },
      { name: "midnight-deck-main/preview.jpg", data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]) },
      { name: "midnight-deck-main/faceplate.png", data: validPngBytes(), deflate: true },
      { name: "midnight-deck-main/clips/02-wave.lkd", data: validLkdBytes(3) },
      { name: "midnight-deck-main/clips/01-bars.lkd", data: validLkdBytes(4) },
      { name: "__MACOSX/midnight-deck-main/._faceplate.png", data: Buffer.from("appledouble") },
    ]);

    const imported = await importSkinPackBytesWithPorts(zip, {
      fs,
      storage,
      packId: "pack-auto-1",
    });

    expect(imported.name).toBe("midnight-deck-main");
    expect(imported.imageName).toBe("faceplate.png");
    expect(imported.imageUri).toBe(
      "file:///app/Documents/skins/pack-auto-1/faceplate.png"
    );
    expect(imported.clips.map((c) => c.name)).toEqual([
      "01-bars.lkd",
      "02-wave.lkd",
    ]);
  });

  it("rejects zip-slip path traversal across all path forms", () => {
    const traversalNames = [
      "../escape.png",
      "pack/../../escape.png",
      "/etc/passwd.png",
      "C:/windows/skin.png",
      "C:\\windows\\skin.png",
      "subdir\\skin.png",
      "__MACOSX/../../escape.png",
    ];

    for (const badName of traversalNames) {
      const zip = buildTestZip([{ name: badName, data: validPngBytes() }]);
      expect(() => parseSkinPackZip(zip)).toThrowError(SafeUnzipError);
      expect(() => parseSkinPackZip(zip)).toThrow(/Unsafe archive path/);
    }
  });

  it("rejects zip bombs via entry count, per-file cap, total uncompressed cap, and lying headers", async () => {
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();

    // 1. Entry count > 128
    const manyEntries: ZipInputEntry[] = Array.from(
      { length: MAX_SKIN_PACK_ENTRIES + 1 },
      (_, i) => ({
        name: `clips/c-${i}.lkd`,
        data: new Uint8Array([1, 2, 3]),
      })
    );
    expect(() => parseSkinPackZip(buildTestZip(manyEntries))).toThrow(
      /maximum of 128 entries/
    );

    // 2. Per-file uncompressed limit (PNG > 6 MiB) enforced before inflation
    // Use an 8 KiB incompressible chunk so sc * 1032 > 7 MiB and our filter cap triggers.
    const incompressible = new Uint8Array(8192);
    let lcg = 0x12345678;
    for (let i = 0; i < incompressible.length; i++) {
      lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
      incompressible[i] = lcg >>> 24;
    }

    const hugeImageHeaderZip = buildTestZip([
      {
        name: "faceplate.png",
        data: incompressible,
        deflate: true,
        overrideOriginalSize: 7 * 1024 * 1024,
      },
    ]);
    expect(() => parseSkinPackZip(hugeImageHeaderZip)).toThrow(/exceeds the 6291456-byte limit/);

    // 3. Total uncompressed size > 32 MiB across multiple 7 MiB .lkd entries
    const multiBigZip = buildTestZip(
      Array.from({ length: 5 }, (_, i) => ({
        name: `clips/clip-${i}.lkd`,
        data: incompressible,
        deflate: true,
        overrideOriginalSize: 7 * 1024 * 1024,
      }))
    );
    expect(() => parseSkinPackZip(multiBigZip)).toThrow(/total uncompressed size/);

    // 4. Lying gzip/deflate stream size mismatch in safeUnzip
    const zeroBomb = zlib.deflateRawSync(Buffer.alloc(2 * 1024 * 1024, 0));
    const lyingEntryZip = buildTestZip([
      {
        name: "faceplate.png",
        data: Buffer.alloc(64, 0),
        deflate: false,
      },
    ]);
    expect(lyingEntryZip.byteLength).toBeGreaterThan(22);
    expect(zeroBomb.byteLength).toBeLessThan(10_000);

    // Build a raw archive where declared uncompressed size is 16 bytes but compressed stream inflates to more or less
    const truncatedInflateZip = buildTestZip([
      {
        name: "faceplate.png",
        data: validPngBytes(),
        deflate: true,
        overrideOriginalSize: 4096,
      },
    ]);
    expect(() => safeUnzip(truncatedInflateZip)).toThrow(/size mismatch/);

    // Confirm nothing was written to disk on failed import
    await expect(
      importSkinPackBytesWithPorts(hugeImageHeaderZip, {
        fs,
        storage,
        packId: "pack-bomb-1",
      })
    ).rejects.toThrow();
    expect(fs.files.size).toBe(0);
    expect(fs.dirs.has("file:///app/Documents/skins/pack-bomb-1")).toBe(false);
    expect(fs.dirs.has("file:///app/Documents/skins/.staging-pack-bomb-1")).toBe(false);
  });

  it("rejects invalid rasters (SVG/HTML) and corrupt or oversized .lkd clips", async () => {
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();

    // Fake PNG containing SVG/HTML
    const fakePngZip = buildTestZip([
      {
        name: "faceplate.png",
        data: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"),
      },
    ]);
    await expect(
      importSkinPackBytesWithPorts(fakePngZip, { fs, storage, packId: "pack-bad-img" })
    ).rejects.toThrow(/Unsupported skin image format/);

    // Manifest pointing to an SVG file
    const svgManifestZip = buildTestZip([
      {
        name: "manifest.json",
        data: Buffer.from(JSON.stringify({ faceplate: "panel.svg" })),
      },
      {
        name: "panel.svg",
        data: Buffer.from("<svg></svg>"),
      },
    ]);
    await expect(
      importSkinPackBytesWithPorts(svgManifestZip, { fs, storage, packId: "pack-svg" })
    ).rejects.toThrow(/missing or unsupported faceplate/i);

    // Oversized dimensions in .lkd (2048x8 exceeds mobile MAX_CLIP_WIDTH 1024)
    const oversizedLkd = encodeLkd([new Uint8ClampedArray(2048 * 8 * 4)], 2048, 8);
    const badLkdZip = buildTestZip([
      { name: "faceplate.png", data: validPngBytes() },
      { name: "clips/wide.lkd", data: oversizedLkd },
    ]);
    await expect(
      importSkinPackBytesWithPorts(badLkdZip, { fs, storage, packId: "pack-bad-lkd" })
    ).rejects.toThrow(/dimensions 2048x8/);

    // Corrupt zLKD magic
    const corruptLkdZip = buildTestZip([
      { name: "clips/broken.lkd", data: Buffer.from("NOT_A_CLIP_DATA_1234567890") },
    ]);
    await expect(
      importSkinPackBytesWithPorts(corruptLkdZip, { fs, storage, packId: "pack-corrupt-lkd" })
    ).rejects.toThrow(/zLKD/);

    expect(fs.files.size).toBe(0);
    expect(storage.map.has(IMPORTED_SKIN_STORAGE_KEY)).toBe(false);
  });

  it("enforces HTTPS-only URLs, blocks private/loopback targets, blocks cross-origin redirects, and enforces size cap", async () => {
    // URL validation checks
    expect(validateSkinPackUrl("https://cdn.example.com/packs/neon.zip")).toBe(
      "https://cdn.example.com/packs/neon.zip"
    );
    expect(() => validateSkinPackUrl("http://example.com/skin-pack.zip")).toThrow(
      /https:\/\//
    );
    expect(() => validateSkinPackUrl("file:///tmp/pack.zip")).toThrow(/https:\/\//);
    expect(() =>
      validateSkinPackUrl("https://user:pass@example.com/pack.zip")
    ).toThrow(/credentials/);
    for (const privateUrl of [
      "https://localhost/pack.zip",
      "https://127.0.0.1/pack.zip",
      "https://10.0.0.8/pack.zip",
      "https://192.168.1.50/pack.zip",
      "https://172.16.4.10/pack.zip",
      "https://169.254.169.254/pack.zip",
      "https://[::1]/pack.zip",
      "https://[::ffff:127.0.0.1]/pack.zip",
    ]) {
      expect(() => validateSkinPackUrl(privateUrl)).toThrow(/private network/);
    }
    expect(
      validateSkinPackUrl("https://192.168.1.50/pack.zip", { allowPrivateLan: true })
    ).toBe("https://192.168.1.50/pack.zip");

    // Cross-origin redirect blocked (both 302 Location and response.url)
    const crossRedirectFetch: SkinPackFetchLike = async () =>
      makeResponse({
        status: 302,
        headers: { location: "https://other-origin.example.net/pack.zip" },
      });
    await expect(
      downloadSkinPackFromUrl("https://example.com/skin-pack.zip", {
        fetch: crossRedirectFetch,
      })
    ).rejects.toThrow(/Cross-origin redirect blocked/);

    const stealthRedirectFetch: SkinPackFetchLike = async () =>
      makeResponse({
        status: 200,
        url: "https://other-origin.example.net/skin-pack.zip",
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      });
    await expect(
      downloadSkinPackFromUrl("https://example.com/skin-pack.zip", {
        fetch: stealthRedirectFetch,
      })
    ).rejects.toThrow(/Cross-origin redirect blocked/);

    // Non-ZIP content-type rejected
    const htmlFetch: SkinPackFetchLike = async () =>
      makeResponse({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        bytes: Buffer.from("<html>oops</html>"),
      });
    await expect(
      downloadSkinPackFromUrl("https://example.com/skin-pack.zip", {
        fetch: htmlFetch,
      })
    ).rejects.toThrow(/did not return a ZIP skin pack/);

    // Oversized Content-Length rejected
    const hugeHeaderFetch: SkinPackFetchLike = async () =>
      makeResponse({
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(MAX_SKIN_PACK_DOWNLOAD_BYTES + 1),
        },
        bytes: new Uint8Array(0),
      });
    await expect(
      downloadSkinPackFromUrl("https://example.com/skin-pack.zip", {
        fetch: hugeHeaderFetch,
      })
    ).rejects.toThrow(/25 MiB/);

    // Oversized streamed body rejected even without Content-Length
    const oversizedStreamFetch: SkinPackFetchLike = async () =>
      makeResponse({
        status: 200,
        headers: { "content-type": "application/zip" },
        chunks: [
          new Uint8Array(1024),
          new Uint8Array(1024),
        ],
      });
    await expect(
      downloadSkinPackFromUrl("https://example.com/skin-pack.zip", {
        fetch: oversizedStreamFetch,
        maxBytes: 1500,
      })
    ).rejects.toThrow(/download limit/);

    // Same-origin redirect + valid ZIP import end-to-end
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();
    const packZip = buildTestZip([
      { name: "faceplate.png", data: validPngBytes() },
      { name: "clips/intro.lkd", data: validLkdBytes(9) },
    ]);
    let calls = 0;
    const okFetch: SkinPackFetchLike = async (url) => {
      calls += 1;
      if (calls === 1) {
        expect(url).toBe("https://example.com/latest.zip");
        return makeResponse({
          status: 302,
          headers: { location: "/releases/v1/my-theme.zip" },
        });
      }
      expect(url).toBe("https://example.com/releases/v1/my-theme.zip");
      return makeResponse({
        status: 200,
        url,
        headers: { "content-type": "application/zip" },
        bytes: packZip,
      });
    };

    const imported = await importSkinPackFromUrlWithPorts(
      "https://example.com/latest.zip",
      {
        fetch: okFetch,
        fs,
        storage,
        packId: "pack-url-1",
      }
    );
    expect(imported.name).toBe("my-theme");
    expect(imported.imageUri).toBe(
      "file:///app/Documents/skins/pack-url-1/faceplate.png"
    );
    expect(imported.clips).toHaveLength(1);
  });

  it("deletes an imported pack cleanly from disk and falls back to 2000s Silver Chrome when active", async () => {
    const storage = createMemoryStorage();
    const fs = createFakeSkinFs();
    const zip = buildTestZip([
      { name: "faceplate.png", data: validPngBytes() },
      { name: "clips/one.lkd", data: validLkdBytes(5) },
    ]);

    await importSkinPackBytesWithPorts(zip, {
      fs,
      storage,
      packId: "pack-delete-1",
    });
    expect(fs.files.size).toBe(3); // faceplate.png, clips/001-one.lkd, pack.json

    // Importing a replacement pack cleans up the previous pack directory automatically.
    await importSkinPackBytesWithPorts(zip, {
      fs,
      storage,
      packId: "pack-delete-2",
    });
    expect(fs.dirs.has("file:///app/Documents/skins/pack-delete-1")).toBe(false);
    expect(fs.dirs.has("file:///app/Documents/skins/pack-delete-2")).toBe(true);

    const deletion = await deleteImportedSkinWithPorts(storage, fs);
    expect(deletion.deleted).toBe(true);
    expect(deletion.fallbackSkin).toEqual({
      kind: "stock",
      id: "silver",
      name: "2000s Silver Chrome",
    });
    expect(fs.files.size).toBe(0);
    expect(fs.dirs.has("file:///app/Documents/skins/pack-delete-2")).toBe(false);
    expect(storage.map.has(IMPORTED_SKIN_STORAGE_KEY)).toBe(false);
    expect(storage.map.has(STOCK_SKIN_STORAGE_KEY)).toBe(true);
    expect(await loadSkinChoice(storage)).toBe("silver");

    // If user already chose SVG before deleting a stored pack, preserve SVG choice.
    await importSkinPackBytesWithPorts(zip, {
      fs,
      storage,
      packId: "pack-delete-3",
    });
    await selectBuiltInSkinWithStorage("svg", storage);
    const keepSvg = await deleteImportedSkinWithPorts(storage, fs);
    expect(keepSvg.deleted).toBe(true);
    expect(keepSvg.fallbackSkin).toBeNull();
    expect(await loadSkinChoice(storage)).toBe("svg");
    expect(fs.files.size).toBe(0);
  });
});

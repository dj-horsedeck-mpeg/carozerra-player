import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { KeyValueStore } from "@carozerra/core";
import { encodeLkd } from "@carozerra/faceplate";
import {
  DEFAULT_DESKTOP_STORE_SKIN,
  DESKTOP_CUSTOM_SKINS_KEY,
  DESKTOP_CUSTOM_SKIN_ID_KEY,
  DESKTOP_CUSTOM_SKIN_KEY,
  DESKTOP_SKIN_KEY,
  DESKTOP_STOCK_SKINS,
  getDesktopSkinLabel,
  resolveDesktopSkin,
} from "../shared/stock-skins.js";
import {
  DesktopSkinStore,
  importDesktopSkinZipBytes,
  resolveSafeSkinFilePath,
  validateDesktopSkinImageBytes,
} from "../main/custom-skins.js";

function memoryKv(initial: Record<string, unknown> = {}): KeyValueStore {
  const map = new Map<string, unknown>(Object.entries(initial));
  return {
    get: <T>(k: string) => (map.has(k) ? (map.get(k) as T) : null),
    set: <T>(k: string, v: T) => {
      map.set(k, v);
    },
    del: (k: string) => {
      map.delete(k);
    },
  };
}

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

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

function buildTestZip(
  entries: Array<{ name: string; data: Uint8Array; deflate?: boolean }>
): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.data);
    const method = entry.deflate ? 8 : 0;
    const comp = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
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

describe("desktop stock skin resolution", () => {
  it("defaults store builds to 2000s Silver Chrome", () => {
    expect(DEFAULT_DESKTOP_STORE_SKIN).toBe("silver");
    expect(DESKTOP_STOCK_SKINS.map((s) => s.id)).toEqual([
      "silver",
      "gunmetal",
      "svg",
    ]);
    const resolved = resolveDesktopSkin(memoryKv(), "store", null);
    expect(resolved).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
  });

  it("supports Stealth Gunmetal and Minimal Vector (SVG) fallback", () => {
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "gunmetal" }), "store")
    ).toEqual({
      selection: "gunmetal",
      label: "Stealth Gunmetal",
      url: "./skins/carozerra-gunmetal.webp",
    });
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "svg" }), "store")
    ).toEqual({
      selection: "svg",
      label: "Minimal Vector (SVG)",
      url: null,
    });
    expect(getDesktopSkinLabel("svg")).toBe("Minimal Vector (SVG)");
  });

  it("supports custom skin URLs and falls back cleanly if custom data is absent", () => {
    const dataUrl = "data:image/webp;base64,UklGRg==";
    expect(
      resolveDesktopSkin(
        memoryKv({
          [DESKTOP_SKIN_KEY]: "custom",
          [DESKTOP_CUSTOM_SKIN_KEY]: dataUrl,
        }),
        "store"
      )
    ).toEqual({
      selection: "custom",
      label: "Custom Imported Skin",
      url: dataUrl,
    });

    // Legacy custom skin without explicit choice stays active
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_CUSTOM_SKIN_KEY]: dataUrl }), "store")
        .selection
    ).toBe("custom");

    // Missing custom image falls back to 2000s Silver Chrome in store builds
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "custom" }), "store")
    ).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
  });

  it("preserves personal default skin when no explicit choice is saved", () => {
    const personalUrl = "data:image/png;base64,iVBORw0KGgo=";
    expect(resolveDesktopSkin(memoryKv(), "personal", personalUrl)).toEqual({
      selection: "custom",
      label: "Custom Imported Skin",
      url: personalUrl,
    });
    expect(
      resolveDesktopSkin(
        memoryKv({ [DESKTOP_SKIN_KEY]: "silver" }),
        "personal",
        personalUrl
      )
    ).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
    expect(
      resolveDesktopSkin(
        memoryKv({ [DESKTOP_SKIN_KEY]: "personal" }),
        "personal",
        personalUrl
      )
    ).toEqual({
      selection: "personal",
      label: "Personal Staged Skin",
      url: personalUrl,
    });
  });
});

describe("desktop userData/skins library store", () => {
  it("adds, lists, selects, persists, and deletes custom skins cleanly", () => {
    const root = createTempDir("carozerra-desktop-skins-");
    const skinsDir = path.join(root, "skins");
    const kv = memoryKv();
    const store = new DesktopSkinStore(skinsDir, kv);

    const first = store.saveBytes(validPngBytes(), "Midnight_Blue.png");
    const second = store.saveBytes(validWebpBytes(), "Brushed-Gold.webp");

    expect(first.label).toBe("Midnight Blue");
    expect(second.label).toBe("Brushed Gold");
    expect(fs.existsSync(path.join(skinsDir, first.fileName))).toBe(true);
    expect(fs.existsSync(path.join(skinsDir, second.fileName))).toBe(true);
    expect(kv.get<string>(DESKTOP_SKIN_KEY)).toBe("custom");
    expect(kv.get<string>(DESKTOP_CUSTOM_SKIN_ID_KEY)).toBe(second.id);

    const listed = store.list();
    expect(listed).toHaveLength(2);
    expect(resolveDesktopSkin(kv, "store", null, listed)).toEqual({
      selection: "custom",
      customId: second.id,
      label: "Brushed Gold",
      url: second.dataUrl,
    });

    // Switch back to built-in skin without deleting saved custom skins
    kv.set(DESKTOP_SKIN_KEY, "gunmetal");
    expect(resolveDesktopSkin(kv, "store", null, listed).selection).toBe("gunmetal");

    // Re-select first saved custom skin
    kv.set(DESKTOP_SKIN_KEY, "custom");
    kv.set(DESKTOP_CUSTOM_SKIN_ID_KEY, first.id);
    expect(resolveDesktopSkin(kv, "store", null, listed).customId).toBe(first.id);

    // Deleting active custom skin removes its file from disk and reverts to default Silver Chrome
    const delActive = store.delete(first.id);
    expect(delActive).toEqual({ deleted: true, nextSelection: "silver" });
    expect(fs.existsSync(path.join(skinsDir, first.fileName))).toBe(false);
    expect(fs.existsSync(path.join(skinsDir, second.fileName))).toBe(true);
    expect(resolveDesktopSkin(kv, "store", null, store.list()).selection).toBe("silver");

    // Deleting remaining inactive custom skin cleans disk cleanly and leaves gunmetal/silver intact
    const delInactive = store.delete(second.id);
    expect(delInactive).toEqual({ deleted: true, nextSelection: null });
    expect(store.list()).toHaveLength(0);
    expect(fs.readdirSync(skinsDir)).toEqual([]);
  });

  it("migrates legacy ui:customSkin data URLs into userData/skins/", () => {
    const root = createTempDir("carozerra-desktop-migrate-");
    const skinsDir = path.join(root, "skins");
    const pngUrl = `data:image/png;base64,${Buffer.from(validPngBytes()).toString("base64")}`;
    const kv = memoryKv({
      [DESKTOP_SKIN_KEY]: "custom",
      [DESKTOP_CUSTOM_SKIN_KEY]: pngUrl,
    });
    const store = new DesktopSkinStore(skinsDir, kv);
    const migrated = store.migrateLegacyDataUrl();
    expect(migrated).not.toBeNull();
    expect(kv.get(DESKTOP_CUSTOM_SKIN_KEY)).toBeNull();
    expect(kv.get(DESKTOP_CUSTOM_SKIN_ID_KEY)).toBe(migrated!.id);
    expect(store.list()).toHaveLength(1);
  });

  it("rejects invalid/corrupt images and path traversal attempts", () => {
    const root = createTempDir("carozerra-desktop-sec-");
    const skinsDir = path.join(root, "skins");
    const outsideFile = path.join(root, "outside.png");
    fs.writeFileSync(outsideFile, validPngBytes());

    const kv = memoryKv({
      [DESKTOP_CUSTOM_SKINS_KEY]: [
        {
          id: "bad1",
          label: "Evil",
          fileName: "../outside.png",
          mime: "image/png",
          createdAt: Date.now(),
        },
      ],
    });
    const store = new DesktopSkinStore(skinsDir, kv);

    expect(() =>
      validateDesktopSkinImageBytes(Buffer.from("<svg><script/></svg>"))
    ).toThrow(/Unsupported skin image format/);
    expect(() =>
      store.saveBytes(Buffer.from("not an image at all"), "bad.png")
    ).toThrow(/Unsupported skin image format/);
    expect(() =>
      store.saveDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "svg")
    ).toThrow(/PNG, JPEG, or WebP/);

    expect(() => resolveSafeSkinFilePath(skinsDir, "../outside.png")).toThrow(
      /Unsafe skin filename/
    );
    expect(() => resolveSafeSkinFilePath(skinsDir, "C:\\evil.png")).toThrow(
      /Unsafe skin filename/
    );
    expect(() => store.delete("../bad")).toThrow(/Invalid custom skin identifier/);
    expect(store.listMeta()).toEqual([]);
    expect(fs.existsSync(outsideFile)).toBe(true);
  });

  it("imports a .zip skin pack safely into userData/skins and custom-clips", () => {
    const root = createTempDir("carozerra-desktop-zip-");
    const skinsDir = path.join(root, "skins");
    const clipsDir = path.join(root, "custom-clips");
    const kv = memoryKv();
    const store = new DesktopSkinStore(skinsDir, kv);

    const frame = new Uint8ClampedArray(256 * 64 * 4);
    frame[1] = 200;
    frame[3] = 255;
    const lkdBytes = encodeLkd([frame], 256, 64, "pack.bmp");

    const zip = buildTestZip([
      {
        name: "manifest.json",
        data: Buffer.from(
          JSON.stringify({
            name: "Retro Carbon Pack",
            faceplate: "faceplate.webp",
            clips: ["clips/carbon.lkd"],
          })
        ),
      },
      { name: "faceplate.webp", data: validWebpBytes(), deflate: true },
      { name: "clips/carbon.lkd", data: lkdBytes },
    ]);

    const res = importDesktopSkinZipBytes(zip, store, {
      customClipsDir: clipsDir,
    });
    expect(res.skin?.label).toBe("Retro Carbon Pack");
    expect(res.clips).toHaveLength(1);
    expect(res.clips[0]!.name).toBe("carbon.lkd");
    expect(fs.existsSync(path.join(clipsDir, "carbon.lkd"))).toBe(true);
    expect(store.list()).toHaveLength(1);

    // Reject zip-slip traversal
    const badZip = buildTestZip([
      { name: "../escape.png", data: validPngBytes() },
    ]);
    expect(() => importDesktopSkinZipBytes(badZip, store)).toThrow(/Unsafe archive path/);
  });
});

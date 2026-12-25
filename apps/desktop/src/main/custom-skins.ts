import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KeyValueStore } from "@carozerra/core";
import {
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  normalizeSafeZipPath,
  safeUnzip,
  type SafeUnzipEntry,
} from "@carozerra/faceplate";
import {
  DEFAULT_DESKTOP_STORE_SKIN,
  DESKTOP_CUSTOM_SKINS_KEY,
  DESKTOP_CUSTOM_SKIN_ID_KEY,
  DESKTOP_CUSTOM_SKIN_KEY,
  DESKTOP_SKIN_KEY,
  type DesktopBuiltInSkinId,
  type DesktopCustomSkinMime,
  type SavedCustomSkinItem,
  type SavedCustomSkinMeta,
} from "../shared/stock-skins.js";

export const MAX_DESKTOP_CUSTOM_SKIN_BYTES = 10 * 1024 * 1024;

export interface ValidatedDesktopSkinImage {
  readonly mime: DesktopCustomSkinMime;
  readonly ext: "png" | "jpg" | "webp";
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/i;
const SAFE_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}\.(?:png|jpe?g|webp)$/i;
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i;

/** Validate PNG, JPEG, or WebP magic bytes and size limits; reject SVG/HTML/executables. */
export function validateDesktopSkinImageBytes(
  bytes: Uint8Array,
  maxBytes = MAX_DESKTOP_CUSTOM_SKIN_BYTES
): ValidatedDesktopSkinImage {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
    throw new Error("Skin image is too small to be a valid PNG, JPEG, or WebP.");
  }
  if (bytes.length > maxBytes) {
    throw new Error(
      `Skin image is too large (${bytes.length} bytes; limit ${maxBytes}).`
    );
  }
  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  if (isPng) return { mime: "image/png", ext: "png" };

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }

  const isWebp =
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
  if (isWebp) return { mime: "image/webp", ext: "webp" };

  throw new Error("Unsupported skin image format (use PNG, JPEG, or WebP).");
}

export function sanitizeDesktopSkinLabel(
  raw: string,
  fallback = "Custom Skin"
): string {
  const base = String(raw ?? "")
    .replace(/[\\/]/g, "/")
    .split("/")
    .pop() ?? "";
  const stripped = base
    .replace(/\.(?:png|jpe?g|webp|zip|carozerra-skin)$/i, "")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return fallback;
  return stripped.length > 64 ? stripped.slice(0, 64).trim() : stripped;
}

export function resolveSafeSkinFilePath(
  skinsDir: string,
  fileName: string
): string {
  if (
    typeof fileName !== "string" ||
    !fileName ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..") ||
    fileName.includes(":") ||
    fileName.includes("\0") ||
    !SAFE_FILENAME_RE.test(fileName)
  ) {
    throw new Error(`Unsafe skin filename: "${String(fileName ?? "")}".`);
  }
  const root = path.resolve(skinsDir);
  const target = path.resolve(root, fileName);
  if (path.dirname(target) !== root || path.basename(target) !== fileName) {
    throw new Error(`Skin path escapes skins directory: "${fileName}".`);
  }
  return target;
}

function isSafeMetaEntry(entry: unknown): entry is SavedCustomSkinMeta {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as Partial<SavedCustomSkinMeta>;
  return (
    typeof rec.id === "string" &&
    SAFE_ID_RE.test(rec.id) &&
    typeof rec.label === "string" &&
    rec.label.trim().length > 0 &&
    typeof rec.fileName === "string" &&
    SAFE_FILENAME_RE.test(rec.fileName) &&
    (rec.mime === "image/png" ||
      rec.mime === "image/jpeg" ||
      rec.mime === "image/webp") &&
    typeof rec.createdAt === "number" &&
    Number.isFinite(rec.createdAt)
  );
}

/**
 * Persistent library of user-imported custom faceplate images stored under
 * `userData/skins/`, indexed in `kv-store.json` (`ui:customSkins`).
 */
export class DesktopSkinStore {
  readonly skinsDir: string;

  constructor(
    skinsDir: string,
    private readonly kv: Pick<KeyValueStore, "get" | "set" | "del">
  ) {
    this.skinsDir = path.resolve(skinsDir);
  }

  listMeta(): SavedCustomSkinMeta[] {
    const raw = this.kv.get<unknown>(DESKTOP_CUSTOM_SKINS_KEY);
    if (!Array.isArray(raw)) return [];
    const valid: SavedCustomSkinMeta[] = [];
    const seenIds = new Set<string>();
    for (const entry of raw) {
      if (!isSafeMetaEntry(entry) || seenIds.has(entry.id)) continue;
      try {
        const full = resolveSafeSkinFilePath(this.skinsDir, entry.fileName);
        if (!fs.existsSync(full)) continue;
        seenIds.add(entry.id);
        valid.push(entry);
      } catch {
        // Ignore unsafe or missing entries.
      }
    }
    return valid;
  }

  list(): SavedCustomSkinItem[] {
    const out: SavedCustomSkinItem[] = [];
    for (const meta of this.listMeta()) {
      try {
        const full = resolveSafeSkinFilePath(this.skinsDir, meta.fileName);
        const bytes = new Uint8Array(fs.readFileSync(full));
        const info = validateDesktopSkinImageBytes(bytes);
        const dataUrl = `data:${info.mime};base64,${Buffer.from(bytes).toString("base64")}`;
        out.push({ ...meta, mime: info.mime, dataUrl });
      } catch {
        // Skip unreadable or corrupt skin file.
      }
    }
    return out;
  }

  saveBytes(
    bytes: Uint8Array,
    rawLabel: string,
    options: { activate?: boolean } = {}
  ): SavedCustomSkinItem {
    const info = validateDesktopSkinImageBytes(bytes);
    const id = `custom-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const fileName = `${id}.${info.ext}`;
    const label = sanitizeDesktopSkinLabel(rawLabel);

    fs.mkdirSync(this.skinsDir, { recursive: true });
    const targetPath = resolveSafeSkinFilePath(this.skinsDir, fileName);
    const tempPath = path.join(this.skinsDir, `.tmp-${fileName}`);

    try {
      fs.writeFileSync(tempPath, bytes);
      fs.renameSync(tempPath, targetPath);
    } catch (err) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const meta: SavedCustomSkinMeta = {
      id,
      label,
      fileName,
      mime: info.mime,
      createdAt: Date.now(),
    };
    const existing = this.listMeta();
    this.kv.set(DESKTOP_CUSTOM_SKINS_KEY, [...existing, meta]);

    if (options.activate !== false) {
      this.kv.set(DESKTOP_SKIN_KEY, "custom");
      this.kv.set(DESKTOP_CUSTOM_SKIN_ID_KEY, id);
    }

    const dataUrl = `data:${info.mime};base64,${Buffer.from(bytes).toString("base64")}`;
    return { ...meta, dataUrl };
  }

  saveDataUrl(
    dataUrl: string,
    rawLabel = "Custom Skin",
    options: { activate?: boolean } = {}
  ): SavedCustomSkinItem {
    const match = DATA_URL_RE.exec(String(dataUrl ?? "").trim());
    if (!match) {
      throw new Error("Custom skin must be a PNG, JPEG, or WebP image.");
    }
    const base64 = match[2]!;
    if (base64.length > Math.ceil((MAX_DESKTOP_CUSTOM_SKIN_BYTES * 4) / 3) + 8) {
      throw new Error("Skin image exceeds the 10 MiB limit.");
    }
    const bytes = new Uint8Array(Buffer.from(base64, "base64"));
    return this.saveBytes(bytes, rawLabel, options);
  }

  delete(id: string): {
    readonly deleted: boolean;
    readonly nextSelection: DesktopBuiltInSkinId | null;
  } {
    if (typeof id !== "string" || !SAFE_ID_RE.test(id)) {
      throw new Error("Invalid custom skin identifier.");
    }
    const existing = this.listMeta();
    const targetMeta = existing.find((entry) => entry.id === id);
    if (!targetMeta) {
      return { deleted: false, nextSelection: null };
    }

    const filePath = resolveSafeSkinFilePath(this.skinsDir, targetMeta.fileName);
    fs.rmSync(filePath, { force: true });

    const remaining = existing.filter((entry) => entry.id !== id);
    this.kv.set(DESKTOP_CUSTOM_SKINS_KEY, remaining);

    const activeChoice = this.kv.get<string>(DESKTOP_SKIN_KEY);
    const activeCustomId = this.kv.get<string>(DESKTOP_CUSTOM_SKIN_ID_KEY);
    if (activeChoice === "custom" && activeCustomId === id) {
      this.kv.set(DESKTOP_SKIN_KEY, DEFAULT_DESKTOP_STORE_SKIN);
      this.kv.del(DESKTOP_CUSTOM_SKIN_ID_KEY);
      return { deleted: true, nextSelection: DEFAULT_DESKTOP_STORE_SKIN };
    }
    if (activeCustomId === id) {
      this.kv.del(DESKTOP_CUSTOM_SKIN_ID_KEY);
    }
    return { deleted: true, nextSelection: null };
  }

  migrateLegacyDataUrl(): SavedCustomSkinItem | null {
    const legacy = this.kv.get<string>(DESKTOP_CUSTOM_SKIN_KEY);
    if (!legacy || typeof legacy !== "string") return null;
    if (this.listMeta().length > 0) {
      this.kv.del(DESKTOP_CUSTOM_SKIN_KEY);
      return null;
    }
    try {
      const wasActive = this.kv.get<string>(DESKTOP_SKIN_KEY) === "custom";
      const migrated = this.saveDataUrl(legacy, "Custom Skin", {
        activate: wasActive,
      });
      this.kv.del(DESKTOP_CUSTOM_SKIN_KEY);
      return migrated;
    } catch {
      this.kv.del(DESKTOP_CUSTOM_SKIN_KEY);
      return null;
    }
  }
}

const RASTER_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const LKD_EXT_RE = /\.lkd$/i;
const MAX_ZIP_PACK_BYTES = 25 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

function stripSingleRootDir(entries: readonly SafeUnzipEntry[]): {
  readonly rootName: string | null;
  readonly entries: readonly SafeUnzipEntry[];
} {
  if (!entries.length) return { rootName: null, entries };
  const slash = entries[0]!.path.indexOf("/");
  if (slash <= 0) return { rootName: null, entries };
  const root = entries[0]!.path.slice(0, slash);
  const prefix = `${root}/`;
  if (!entries.every((e) => e.path.startsWith(prefix))) {
    return { rootName: null, entries };
  }
  return {
    rootName: root,
    entries: entries.map((e) => ({
      path: e.path.slice(prefix.length),
      bytes: e.bytes,
    })),
  };
}

export function importDesktopSkinZipBytes(
  zipBytes: Uint8Array,
  skinStore: DesktopSkinStore,
  options: {
    readonly suggestedLabel?: string;
    readonly customClipsDir?: string;
  } = {}
): {
  readonly skin: SavedCustomSkinItem | null;
  readonly clips: Array<{ name: string; bytes: Uint8Array }>;
} {
  const rawEntries = safeUnzip(zipBytes, {
    maxZipBytes: MAX_ZIP_PACK_BYTES,
    maxEntries: DEFAULT_MAX_ZIP_ENTRIES,
    maxFileBytes: MAX_DESKTOP_CUSTOM_SKIN_BYTES,
    maxTotalUncompressedBytes: DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
    shouldExtract: (p) =>
      p.split("/").pop()?.toLowerCase() === "manifest.json" ||
      RASTER_EXT_RE.test(p) ||
      LKD_EXT_RE.test(p),
    maxBytesForPath: (p) =>
      p.split("/").pop()?.toLowerCase() === "manifest.json"
        ? MAX_MANIFEST_BYTES
        : MAX_DESKTOP_CUSTOM_SKIN_BYTES,
  });

  const { rootName, entries } = stripSingleRootDir(rawEntries);
  const byPath = new Map<string, SafeUnzipEntry>();
  const byLower = new Map<string, SafeUnzipEntry>();
  for (const entry of entries) {
    byPath.set(entry.path, entry);
    byLower.set(entry.path.toLowerCase(), entry);
  }

  let packLabel = sanitizeDesktopSkinLabel(
    rootName ?? options.suggestedLabel ?? "Custom Skin Pack"
  );
  const manifestEntry = byPath.get("manifest.json") ?? byLower.get("manifest.json");
  let selectedImage: SafeUnzipEntry | null = null;
  let selectedClips: SafeUnzipEntry[] = [];

  const rasters = entries
    .filter((e) => RASTER_EXT_RE.test(e.path))
    .sort((a, b) => {
      const pref = (p: string) =>
        /^(?:faceplate|skin|bezel|background)$/i.test(
          (p.split("/").pop() ?? "").replace(/\.[^.]+$/, "")
        )
          ? 1
          : 0;
      const diff = pref(b.path) - pref(a.path);
      if (diff !== 0) return diff;
      return a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path);
    });
  const lkdFiles = entries
    .filter((e) => LKD_EXT_RE.test(e.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  if (manifestEntry) {
    const manifest = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(manifestEntry.bytes)
    ) as Record<string, unknown>;
    if (typeof manifest.name === "string" && manifest.name.trim()) {
      packLabel = sanitizeDesktopSkinLabel(manifest.name, packLabel);
    }
    if (typeof manifest.faceplate === "string" && manifest.faceplate.trim()) {
      const norm = normalizeSafeZipPath(manifest.faceplate).path;
      const match = byPath.get(norm) ?? byLower.get(norm.toLowerCase());
      if (!match) {
        throw new Error(`Manifest faceplate "${manifest.faceplate}" not found in archive.`);
      }
      selectedImage = match;
    } else if (manifest.faceplate === undefined) {
      selectedImage = rasters[0] ?? null;
    }
    if (Array.isArray(manifest.clips)) {
      for (const item of manifest.clips) {
        if (typeof item !== "string" || !item.trim()) continue;
        const norm = normalizeSafeZipPath(item).path;
        const match = byPath.get(norm) ?? byLower.get(norm.toLowerCase());
        if (match && LKD_EXT_RE.test(match.path)) {
          selectedClips.push(match);
        }
      }
    } else {
      selectedClips = lkdFiles;
    }
  } else {
    selectedImage = rasters[0] ?? null;
    selectedClips = lkdFiles;
  }

  let savedSkin: SavedCustomSkinItem | null = null;
  if (selectedImage) {
    savedSkin = skinStore.saveBytes(selectedImage.bytes, packLabel, {
      activate: true,
    });
  }

  const clips: Array<{ name: string; bytes: Uint8Array }> = [];
  const seenClips = new Set<string>();
  for (const clipEntry of selectedClips) {
    const baseName = path.posix.basename(clipEntry.path);
    if (!baseName || !LKD_EXT_RE.test(baseName) || seenClips.has(baseName.toLowerCase())) {
      continue;
    }
    seenClips.add(baseName.toLowerCase());
    if (options.customClipsDir) {
      fs.mkdirSync(options.customClipsDir, { recursive: true });
      fs.writeFileSync(path.join(options.customClipsDir, baseName), clipEntry.bytes);
    }
    clips.push({ name: baseName, bytes: clipEntry.bytes });
  }

  if (!savedSkin && clips.length === 0) {
    throw new Error("Skin pack archive contains no valid PNG/JPEG/WebP faceplate or .lkd clips.");
  }

  return { skin: savedSkin, clips };
}

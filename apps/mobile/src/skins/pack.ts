import {
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  hasZipSignature,
  normalizeSafeZipPath,
  safeUnzip,
  type LkdClip,
  type SafeUnzipEntry,
} from "@carozerra/faceplate/mobile";

import {
  MAX_LKD_INPUT_BYTES,
  decodeOelClip,
} from "../dashboard/frames";
import {
  DEFAULT_BUILT_IN_SKIN,
  getStockSkinLabel,
  loadSkinChoice,
  saveSkinChoice,
  type BuiltInSkinId,
  type SkinChoiceStorage,
} from "./stock";
import {
  MAX_SKIN_IMAGE_BYTES,
  validateSkinImageBytes,
  validateSkinName,
  type SkinImageResult,
} from "./validate";

export const MAX_SKIN_PACK_DOWNLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_SKIN_PACK_ENTRIES = DEFAULT_MAX_ZIP_ENTRIES;
export const MAX_SKIN_PACK_UNCOMPRESSED_BYTES = DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
export const MAX_SKIN_MANIFEST_BYTES = 64 * 1024;
export const SKIN_PACK_DOWNLOAD_TIMEOUT_MS = 30_000;
export const IMPORTED_SKIN_STORAGE_KEY = "carozerra.mobile.skin.v1";

const MAX_REDIRECTS = 2;
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const LKD_EXT_RE = /\.lkd$/i;

export interface SkinPackClipAsset {
  readonly name: string;
  readonly fileName: string;
  readonly uri: string;
  readonly clip: LkdClip;
}

export interface ImportedSkinPackAsset {
  readonly kind: "pack";
  readonly packId: string;
  readonly name: string;
  readonly directoryUri: string;
  readonly imageUri: string | null;
  readonly imageName: string | null;
  readonly clips: readonly SkinPackClipAsset[];
  readonly activeClipIndex: number;
}

export type SkinAsset =
  | { readonly kind: "stock"; readonly id: BuiltInSkinId; readonly name: string }
  | { readonly kind: "image"; readonly name: string; readonly uri: string }
  | { readonly kind: "lkd"; readonly name: string; readonly clip: LkdClip }
  | ImportedSkinPackAsset;

export interface SkinPackFsPort {
  readonly skinsRootUri: string;
  ensureDir(dirUri: string): Promise<void>;
  writeFile(fileUri: string, bytes: Uint8Array): Promise<void>;
  readFile(fileUri: string): Promise<Uint8Array>;
  readPrefix(fileUri: string, length: number): Promise<Uint8Array>;
  getFileSize(fileUri: string): Promise<number | null>;
  moveDir(fromUri: string, toUri: string): Promise<void>;
  removeDir(dirUri: string): Promise<void>;
  removeFile(fileUri: string): Promise<void>;
  exists(uri: string): Promise<boolean>;
  listDir?(dirUri: string): Promise<readonly string[]>;
}

export interface SkinPackFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly url?: string;
  readonly headers?: { get(name: string): string | null };
  readonly body?: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?(reason?: unknown): Promise<void>;
    };
  } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type SkinPackFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  }
) => Promise<SkinPackFetchResponse>;

export interface ValidateSkinPackUrlOptions {
  readonly allowPrivateLan?: boolean;
}

export interface DownloadSkinPackOptions extends ValidateSkinPackUrlOptions {
  readonly fetch?: SkinPackFetchLike;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

export interface ParsedSkinPackClip {
  readonly name: string;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly clip: LkdClip;
}

export interface ParsedSkinPackImage {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly info: SkinImageResult;
}

export interface ParsedSkinPack {
  readonly name: string;
  readonly image: ParsedSkinPackImage | null;
  readonly clips: readonly ParsedSkinPackClip[];
}

interface StoredPackClipMeta {
  readonly name: string;
  readonly file: string;
}

interface StoredPackMetadata {
  readonly version: 1;
  readonly packId: string;
  readonly name: string;
  readonly imageFile: string | null;
  readonly imageName: string | null;
  readonly clips: readonly StoredPackClipMeta[];
  readonly activeClipIndex?: number;
}

export type ImportedSkinPointer =
  | {
      readonly version: 1;
      readonly kind: "image" | "lkd";
      readonly name: string;
      readonly uri: string;
    }
  | {
      readonly version: 2;
      readonly kind: "pack";
      readonly packId: string;
      readonly name: string;
      readonly directoryUri: string;
    };

function trimTrailingSlashes(uri: string): string {
  return String(uri ?? "").replace(/\/+$/, "");
}

function joinUri(base: string, ...parts: string[]): string {
  const cleanBase = trimTrailingSlashes(base);
  const cleanParts = parts
    .map((part) => String(part ?? "").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  return cleanParts.length ? `${cleanBase}/${cleanParts.join("/")}` : cleanBase;
}

function sanitizePackDisplayName(raw: string, fallback = "Imported Skin Pack"): string {
  const cleaned = String(raw ?? "")
    .replace(/[\\/]/g, " ")
    .replace(/\.(?:zip|carozerra-skin)$/i, "")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 64 ? cleaned.slice(0, 64).trim() : cleaned;
}

function createPackId(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `pack-${Date.now().toString(36)}-${hex}`;
}

function isSafePackId(packId: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{3,79}$/i.test(packId);
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::" ||
    host === "::1"
  ) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (isPrivateIpv4(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isPrivateIpv4(dotted)) return true;
    }
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

/**
 * Validate a user-supplied skin pack URL. Only HTTPS is accepted; plain HTTP,
 * credentials, loopback, and private/link-local hosts are rejected by default.
 */
export function validateSkinPackUrl(
  rawUrl: string,
  options: ValidateSkinPackUrlOptions = {}
): string {
  const value = String(rawUrl ?? "").trim();
  if (!value) {
    throw new Error("Skin pack URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Skin pack URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Skin pack URL must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Skin pack URL must not contain embedded credentials.");
  }
  if (!options.allowPrivateLan && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      "Skin pack URL cannot target localhost or a private network address."
    );
  }
  return parsed.toString();
}

const ALLOWED_ZIP_MIME_TYPES = new Set([
  "application/zip",
  "application/x-zip",
  "application/x-zip-compressed",
  "application/octet-stream",
  "binary/octet-stream",
  "application/carozerra-skin",
  "application/vnd.carozerra.skin+zip",
]);

function validateZipResponseHeaders(
  response: SkinPackFetchResponse,
  maxBytes: number
): void {
  const contentLengthRaw = response.headers?.get("content-length");
  if (contentLengthRaw) {
    const contentLength = Number(contentLengthRaw.trim());
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(
        `Skin pack exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit.`
      );
    }
  }
  const contentTypeRaw = response.headers?.get("content-type");
  if (contentTypeRaw) {
    const mediaType = contentTypeRaw.split(";")[0]!.trim().toLowerCase();
    if (mediaType && !ALLOWED_ZIP_MIME_TYPES.has(mediaType)) {
      throw new Error(
        `URL did not return a ZIP skin pack (${mediaType}).`
      );
    }
  }
}

async function readBoundedResponseBytes(
  response: SkinPackFetchResponse,
  maxBytes: number
): Promise<Uint8Array> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel?.("Skin pack exceeds size limit.").catch(() => {});
          throw new Error(
            `Skin pack exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit.`
          );
        }
        chunks.push(value);
      }
    } finally {
      if (total > maxBytes) {
        await reader.cancel?.().catch(() => {});
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Skin pack exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB download limit.`
    );
  }
  return new Uint8Array(buffer);
}

/**
 * Download a skin pack `.zip` from a validated HTTPS URL. Rejects plain HTTP,
 * private/loopback targets, cross-origin redirects, non-ZIP payloads, and
 * responses exceeding `maxBytes` (25 MiB default).
 */
export async function downloadSkinPackFromUrl(
  rawUrl: string,
  options: DownloadSkinPackOptions = {}
): Promise<{ readonly bytes: Uint8Array; readonly suggestedName: string }> {
  const maxBytes = options.maxBytes ?? MAX_SKIN_PACK_DOWNLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? SKIN_PACK_DOWNLOAD_TIMEOUT_MS;
  const fetchImpl: SkinPackFetchLike =
    options.fetch ??
    ((input, init) =>
      (globalThis.fetch as unknown as SkinPackFetchLike)(input, init));

  let currentUrl = validateSkinPackUrl(rawUrl, options);
  let redirectsLeft = MAX_REDIRECTS;

  for (;;) {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          reject(new Error("Skin pack download timed out."));
        }, timeoutMs);
      });

      const response = await Promise.race([
        fetchImpl(currentUrl, {
          method: "GET",
          headers: {
            Accept: "application/zip, application/octet-stream, */*",
          },
          redirect: "manual",
          signal: controller?.signal,
        }),
        timeout,
      ]);

      const currentOrigin = new URL(currentUrl).origin;
      if (response.url) {
        let finalOrigin: string;
        try {
          finalOrigin = new URL(response.url).origin;
        } catch {
          throw new Error("Invalid redirect response URL.");
        }
        if (finalOrigin !== currentOrigin) {
          throw new Error("Cross-origin redirect blocked.");
        }
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get("location") ?? null;
        if (!location) {
          throw new Error(
            `Download redirect (HTTP ${response.status}) is missing a Location header.`
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error("Invalid redirect URL.");
        }
        if (nextUrl.origin !== currentOrigin) {
          throw new Error("Cross-origin redirect blocked.");
        }
        if (redirectsLeft <= 0) {
          throw new Error("Too many redirects while downloading skin pack.");
        }
        currentUrl = validateSkinPackUrl(nextUrl.toString(), options);
        redirectsLeft -= 1;
        continue;
      }

      if (!response.ok) {
        throw new Error(`Skin pack download failed (HTTP ${response.status}).`);
      }

      validateZipResponseHeaders(response, maxBytes);
      const bytes = await readBoundedResponseBytes(response, maxBytes);
      if (!hasZipSignature(bytes)) {
        throw new Error("Downloaded file is not a valid ZIP archive.");
      }

      const pathPart = new URL(currentUrl).pathname.split("/").pop() ?? "";
      const suggestedName = sanitizePackDisplayName(
        pathPart || "skin-pack",
        "Imported Skin Pack"
      );
      return { bytes, suggestedName };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function isManifestPath(entryPath: string): boolean {
  return entryPath.split("/").pop()?.toLowerCase() === "manifest.json";
}

function isSupportedSkinZipPath(entryPath: string): boolean {
  return (
    isManifestPath(entryPath) ||
    RASTER_EXT_RE.test(entryPath) ||
    LKD_EXT_RE.test(entryPath)
  );
}

function maxBytesForSkinZipPath(entryPath: string): number {
  if (isManifestPath(entryPath)) return MAX_SKIN_MANIFEST_BYTES;
  if (RASTER_EXT_RE.test(entryPath)) return MAX_SKIN_IMAGE_BYTES;
  return MAX_LKD_INPUT_BYTES;
}

function stripCommonRootDir(entries: readonly SafeUnzipEntry[]): {
  readonly rootName: string | null;
  readonly entries: readonly SafeUnzipEntry[];
} {
  if (!entries.length) return { rootName: null, entries };
  const firstSlash = entries[0]!.path.indexOf("/");
  if (firstSlash <= 0) return { rootName: null, entries };
  const candidate = entries[0]!.path.slice(0, firstSlash);
  const prefix = `${candidate}/`;
  if (!entries.every((entry) => entry.path.startsWith(prefix))) {
    return { rootName: null, entries };
  }
  return {
    rootName: candidate,
    entries: entries.map((entry) => ({
      path: entry.path.slice(prefix.length),
      bytes: entry.bytes,
    })),
  };
}

function pathDepth(entryPath: string): number {
  return entryPath.split("/").length;
}

function baseNameWithoutExt(entryPath: string): string {
  const file = entryPath.split("/").pop() ?? entryPath;
  const dot = file.lastIndexOf(".");
  return (dot > 0 ? file.slice(0, dot) : file).toLowerCase();
}

function isPreferredFaceplateName(entryPath: string): boolean {
  const stem = baseNameWithoutExt(entryPath);
  return (
    stem === "faceplate" ||
    stem === "skin" ||
    stem === "bezel" ||
    stem === "background"
  );
}

function resolveManifestEntry(
  rawRef: string,
  byPath: Map<string, SafeUnzipEntry>,
  byLowerPath: Map<string, SafeUnzipEntry>,
  kindLabel: string
): SafeUnzipEntry {
  const normalized = normalizeSafeZipPath(rawRef);
  if (normalized.isDirectory || !normalized.path) {
    throw new Error(`Manifest ${kindLabel} path "${rawRef}" must point to a file.`);
  }
  const exact = byPath.get(normalized.path) ?? byLowerPath.get(normalized.path.toLowerCase());
  if (!exact) {
    throw new Error(
      `Manifest references missing or unsupported ${kindLabel} "${rawRef}".`
    );
  }
  return exact;
}

function toSafeClipFileName(rawPath: string, index: number): string {
  const rawBase = rawPath.split("/").pop() ?? `clip-${index + 1}.lkd`;
  const validated = validateSkinName(rawBase);
  const stem = validated.replace(/\.lkd$/i, "") || `clip-${index + 1}`;
  return `${String(index + 1).padStart(3, "0")}-${stem}.lkd`;
}

function toClipDisplayName(rawPath: string): string {
  const rawBase = rawPath.split("/").pop() ?? "clip.lkd";
  return validateSkinName(rawBase);
}

function parseManifestJson(bytes: Uint8Array): Record<string, unknown> {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Skin pack manifest.json is not valid UTF-8.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new Error("Skin pack manifest.json is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Skin pack manifest.json must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Unpack and validate a skin pack `.zip` archive in memory before any disk writes.
 */
export function parseSkinPackZip(
  zipBytes: Uint8Array,
  options: { readonly suggestedName?: string } = {}
): ParsedSkinPack {
  const extracted = safeUnzip(zipBytes, {
    maxZipBytes: MAX_SKIN_PACK_DOWNLOAD_BYTES,
    maxEntries: MAX_SKIN_PACK_ENTRIES,
    maxFileBytes: MAX_LKD_INPUT_BYTES,
    maxTotalUncompressedBytes: MAX_SKIN_PACK_UNCOMPRESSED_BYTES,
    shouldExtract: isSupportedSkinZipPath,
    maxBytesForPath: maxBytesForSkinZipPath,
  });

  const { rootName, entries } = stripCommonRootDir(extracted);
  const byPath = new Map<string, SafeUnzipEntry>();
  const byLowerPath = new Map<string, SafeUnzipEntry>();
  for (const entry of entries) {
    byPath.set(entry.path, entry);
    byLowerPath.set(entry.path.toLowerCase(), entry);
  }

  const manifestEntry =
    byPath.get("manifest.json") ?? byLowerPath.get("manifest.json") ?? null;

  const rasterEntries = entries
    .filter((entry) => RASTER_EXT_RE.test(entry.path))
    .sort((a, b) => {
      const prefDiff =
        Number(isPreferredFaceplateName(b.path)) -
        Number(isPreferredFaceplateName(a.path));
      if (prefDiff !== 0) return prefDiff;
      const depthDiff = pathDepth(a.path) - pathDepth(b.path);
      if (depthDiff !== 0) return depthDiff;
      return a.path.localeCompare(b.path);
    });

  const lkdEntries = entries
    .filter((entry) => LKD_EXT_RE.test(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  let packName = sanitizePackDisplayName(
    rootName ?? options.suggestedName ?? "Imported Skin Pack"
  );
  let selectedImageEntry: SafeUnzipEntry | null = null;
  let selectedClipEntries: SafeUnzipEntry[] = [];

  if (manifestEntry) {
    const manifest = parseManifestJson(manifestEntry.bytes);
    if ("version" in manifest && manifest.version !== 1) {
      throw new Error(
        `Unsupported skin pack manifest version (${String(manifest.version)}).`
      );
    }
    if ("name" in manifest && manifest.name !== undefined) {
      if (typeof manifest.name !== "string" || !manifest.name.trim()) {
        throw new Error("Skin pack manifest.json has an invalid \"name\" field.");
      }
      packName = sanitizePackDisplayName(manifest.name, packName);
    }

    if ("faceplate" in manifest) {
      if (manifest.faceplate === null) {
        selectedImageEntry = null;
      } else if (
        typeof manifest.faceplate === "string" &&
        manifest.faceplate.trim().length > 0
      ) {
        const entry = resolveManifestEntry(
          manifest.faceplate,
          byPath,
          byLowerPath,
          "faceplate"
        );
        if (!RASTER_EXT_RE.test(entry.path)) {
          throw new Error(
            `Manifest faceplate "${manifest.faceplate}" must be PNG, JPEG, or WebP.`
          );
        }
        selectedImageEntry = entry;
      } else {
        throw new Error(
          "Skin pack manifest.json has an invalid \"faceplate\" field."
        );
      }
    } else {
      selectedImageEntry = rasterEntries[0] ?? null;
    }

    if ("clips" in manifest) {
      if (!Array.isArray(manifest.clips)) {
        throw new Error("Skin pack manifest.json \"clips\" must be an array.");
      }
      if (manifest.clips.length > MAX_SKIN_PACK_ENTRIES) {
        throw new Error("Skin pack manifest.json lists too many clips.");
      }
      const seenClips = new Set<string>();
      for (const rawClip of manifest.clips) {
        if (typeof rawClip !== "string" || !rawClip.trim()) {
          throw new Error("Skin pack manifest.json clip entries must be strings.");
        }
        const entry = resolveManifestEntry(rawClip, byPath, byLowerPath, "clip");
        if (!LKD_EXT_RE.test(entry.path)) {
          throw new Error(`Manifest clip "${rawClip}" must be a .lkd file.`);
        }
        if (!seenClips.has(entry.path)) {
          seenClips.add(entry.path);
          selectedClipEntries.push(entry);
        }
      }
    } else {
      selectedClipEntries = lkdEntries;
    }
  } else {
    // Auto-detection mode: validate every raster candidate so corrupt files fail closed.
    for (const candidate of rasterEntries) {
      validateSkinImageBytes(candidate.bytes, MAX_SKIN_IMAGE_BYTES);
    }
    selectedImageEntry = rasterEntries[0] ?? null;
    selectedClipEntries = lkdEntries;
  }

  let image: ParsedSkinPackImage | null = null;
  if (selectedImageEntry) {
    const info = validateSkinImageBytes(
      selectedImageEntry.bytes,
      MAX_SKIN_IMAGE_BYTES
    );
    image = {
      name: validateSkinName(selectedImageEntry.path),
      bytes: selectedImageEntry.bytes,
      info,
    };
  }

  const clips: ParsedSkinPackClip[] = selectedClipEntries.map((entry, index) => {
    const clip = decodeOelClip(entry.bytes, { maxInputBytes: MAX_LKD_INPUT_BYTES });
    const name = toClipDisplayName(entry.path);
    return {
      name,
      fileName: toSafeClipFileName(entry.path, index),
      bytes: entry.bytes,
      clip: { ...clip, name },
    };
  });

  if (!image && clips.length === 0) {
    throw new Error(
      "Skin pack contains no valid faceplate image or .lkd clips."
    );
  }

  return { name: packName, image, clips };
}

export function createStockSkinAsset(
  id: BuiltInSkinId = DEFAULT_BUILT_IN_SKIN
): SkinAsset {
  return {
    kind: "stock",
    id,
    name: getStockSkinLabel(id),
  };
}

export async function selectBuiltInSkinWithStorage(
  id: BuiltInSkinId,
  storage: SkinChoiceStorage
): Promise<SkinAsset> {
  await saveSkinChoice(id, storage);
  return createStockSkinAsset(id);
}

export function parseImportedSkinPointer(raw: string | null): ImportedSkinPointer | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ImportedSkinPointer>;
    if (
      parsed.version === 1 &&
      (parsed.kind === "image" || parsed.kind === "lkd") &&
      typeof parsed.uri === "string" &&
      parsed.uri.startsWith("file://") &&
      typeof parsed.name === "string"
    ) {
      return {
        version: 1,
        kind: parsed.kind,
        name: validateSkinName(parsed.name),
        uri: parsed.uri,
      };
    }
    if (
      parsed.version === 2 &&
      parsed.kind === "pack" &&
      typeof parsed.packId === "string" &&
      isSafePackId(parsed.packId) &&
      typeof parsed.name === "string" &&
      typeof parsed.directoryUri === "string" &&
      parsed.directoryUri.length > 0
    ) {
      return {
        version: 2,
        kind: "pack",
        packId: parsed.packId,
        name: sanitizePackDisplayName(parsed.name),
        directoryUri: trimTrailingSlashes(parsed.directoryUri),
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function cleanupPreviousSkinPointer(
  previous: ImportedSkinPointer | null,
  fs: SkinPackFsPort,
  keepPackId?: string
): Promise<void> {
  if (!previous) return;
  const skinsRoot = trimTrailingSlashes(fs.skinsRootUri);
  if (previous.version === 2) {
    if (keepPackId && previous.packId === keepPackId) return;
    if (!isSafePackId(previous.packId)) return;
    const expectedDir = joinUri(skinsRoot, previous.packId);
    await fs.removeDir(expectedDir).catch(() => {});
    return;
  }
  if (previous.uri.startsWith(`${skinsRoot}/`)) {
    await fs.removeFile(previous.uri).catch(() => {});
  }
}

/**
 * Validate a skin pack `.zip`, write all files atomically into
 * `Paths.document/skins/<packId>/`, activate it, and remove any previous pack.
 */
export async function importSkinPackBytesWithPorts(
  zipBytes: Uint8Array,
  deps: {
    readonly fs: SkinPackFsPort;
    readonly storage: SkinChoiceStorage;
    readonly suggestedName?: string;
    readonly packId?: string;
  }
): Promise<ImportedSkinPackAsset> {
  const parsed = parseSkinPackZip(zipBytes, {
    suggestedName: deps.suggestedName,
  });
  const packId = deps.packId ? String(deps.packId) : createPackId();
  if (!isSafePackId(packId)) {
    throw new Error("Invalid skin pack identifier.");
  }

  const skinsRoot = trimTrailingSlashes(deps.fs.skinsRootUri);
  const stagingDir = joinUri(skinsRoot, `.staging-${packId}`);
  const finalDir = joinUri(skinsRoot, packId);

  await deps.fs.ensureDir(skinsRoot);
  await deps.fs.removeDir(stagingDir).catch(() => {});
  await deps.fs.ensureDir(stagingDir);

  const imageFile = parsed.image
    ? `faceplate.${parsed.image.info.extension}`
    : null;

  try {
    if (parsed.image && imageFile) {
      await deps.fs.writeFile(
        joinUri(stagingDir, imageFile),
        parsed.image.bytes
      );
    }

    const storedClips: StoredPackClipMeta[] = [];
    if (parsed.clips.length > 0) {
      const clipsDir = joinUri(stagingDir, "clips");
      await deps.fs.ensureDir(clipsDir);
      for (const item of parsed.clips) {
        const relFile = `clips/${item.fileName}`;
        await deps.fs.writeFile(joinUri(stagingDir, relFile), item.bytes);
        storedClips.push({ name: item.name, file: relFile });
      }
    }

    const metadata: StoredPackMetadata = {
      version: 1,
      packId,
      name: parsed.name,
      imageFile,
      imageName: parsed.image?.name ?? null,
      clips: storedClips,
      activeClipIndex: 0,
    };
    const metaBytes = new TextEncoder().encode(JSON.stringify(metadata, null, 2));
    await deps.fs.writeFile(joinUri(stagingDir, "pack.json"), metaBytes);

    if (await deps.fs.exists(finalDir)) {
      await deps.fs.removeDir(finalDir);
    }
    await deps.fs.moveDir(stagingDir, finalDir);
  } catch (err) {
    await deps.fs.removeDir(stagingDir).catch(() => {});
    throw err;
  }

  const previousRaw = await deps.storage
    .getItem(IMPORTED_SKIN_STORAGE_KEY)
    .catch(() => null);
  const previous = parseImportedSkinPointer(previousRaw);

  const pointer: ImportedSkinPointer = {
    version: 2,
    kind: "pack",
    packId,
    name: parsed.name,
    directoryUri: finalDir,
  };
  await deps.storage.setItem(
    IMPORTED_SKIN_STORAGE_KEY,
    JSON.stringify(pointer)
  );
  await saveSkinChoice("custom", deps.storage);
  await cleanupPreviousSkinPointer(previous, deps.fs, packId);

  return {
    kind: "pack",
    packId,
    name: parsed.name,
    directoryUri: finalDir,
    imageUri: imageFile ? joinUri(finalDir, imageFile) : null,
    imageName: parsed.image?.name ?? null,
    clips: parsed.clips.map((item) => ({
      name: item.name,
      fileName: item.fileName,
      uri: joinUri(finalDir, "clips", item.fileName),
      clip: item.clip,
    })),
    activeClipIndex: 0,
  };
}

export async function importSkinPackFromUrlWithPorts(
  rawUrl: string,
  deps: DownloadSkinPackOptions & {
    readonly fs: SkinPackFsPort;
    readonly storage: SkinChoiceStorage;
    readonly packId?: string;
  }
): Promise<ImportedSkinPackAsset> {
  const { bytes, suggestedName } = await downloadSkinPackFromUrl(rawUrl, deps);
  return importSkinPackBytesWithPorts(bytes, {
    fs: deps.fs,
    storage: deps.storage,
    suggestedName,
    packId: deps.packId,
  });
}

function isSafePackRelativeFile(relPath: string): boolean {
  try {
    const normalized = normalizeSafeZipPath(relPath);
    return !normalized.isDirectory && normalized.path.length > 0;
  } catch {
    return false;
  }
}

/** Reload an imported skin (pack v2 or legacy v1) after re-validating bytes. */
export async function loadImportedSkinWithPorts(
  storage: SkinChoiceStorage,
  fs: SkinPackFsPort
): Promise<SkinAsset | null> {
  const raw = await storage.getItem(IMPORTED_SKIN_STORAGE_KEY).catch(() => null);
  const pointer = parseImportedSkinPointer(raw);
  if (!pointer) {
    if (raw) await storage.removeItem?.(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
    return null;
  }

  try {
    if (pointer.version === 1) {
      const size = await fs.getFileSize(pointer.uri);
      if (pointer.kind === "image") {
        if (size !== null && size > MAX_SKIN_IMAGE_BYTES) {
          throw new Error("Skin image exceeds the 6 MB limit.");
        }
        const header = await fs.readPrefix(pointer.uri, 32);
        const validation = validateSkinImageBytes(header);
        return {
          kind: "image",
          name: validateSkinName(`${pointer.name}.${validation.extension}`),
          uri: pointer.uri,
        };
      }
      if (size !== null && size > MAX_LKD_INPUT_BYTES) {
        throw new Error("Clip exceeds the 8 MB limit.");
      }
      const bytes = await fs.readFile(pointer.uri);
      const clip = decodeOelClip(bytes, { maxInputBytes: MAX_LKD_INPUT_BYTES });
      return { kind: "lkd", name: pointer.name, clip };
    }

    const dirUri = joinUri(fs.skinsRootUri, pointer.packId);
    const metaBytes = await fs.readFile(joinUri(dirUri, "pack.json"));
    const meta = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(metaBytes)
    ) as Partial<StoredPackMetadata>;

    if (
      meta.version !== 1 ||
      typeof meta.name !== "string" ||
      !Array.isArray(meta.clips)
    ) {
      throw new Error("Invalid stored skin pack metadata.");
    }

    let imageUri: string | null = null;
    if (meta.imageFile !== null && meta.imageFile !== undefined) {
      if (
        typeof meta.imageFile !== "string" ||
        !isSafePackRelativeFile(meta.imageFile)
      ) {
        throw new Error("Invalid stored faceplate path.");
      }
      const candidateUri = joinUri(dirUri, meta.imageFile);
      const size = await fs.getFileSize(candidateUri);
      if (size !== null && size > MAX_SKIN_IMAGE_BYTES) {
        throw new Error("Stored faceplate exceeds the 6 MB limit.");
      }
      const header = await fs.readPrefix(candidateUri, 32);
      validateSkinImageBytes(header, MAX_SKIN_IMAGE_BYTES);
      imageUri = candidateUri;
    }

    const clips: SkinPackClipAsset[] = [];
    for (const item of meta.clips) {
      if (
        !item ||
        typeof item.file !== "string" ||
        typeof item.name !== "string" ||
        !isSafePackRelativeFile(item.file)
      ) {
        throw new Error("Invalid stored clip entry.");
      }
      const clipUri = joinUri(dirUri, item.file);
      const size = await fs.getFileSize(clipUri);
      if (size !== null && size > MAX_LKD_INPUT_BYTES) {
        throw new Error("Stored clip exceeds the 8 MB limit.");
      }
      const clipBytes = await fs.readFile(clipUri);
      const clipName = validateSkinName(item.name);
      const decoded = decodeOelClip(clipBytes, {
        maxInputBytes: MAX_LKD_INPUT_BYTES,
      });
      clips.push({
        name: clipName,
        fileName: item.file.split("/").pop() ?? clipName,
        uri: clipUri,
        clip: { ...decoded, name: clipName },
      });
    }

    if (!imageUri && clips.length === 0) {
      throw new Error("Stored skin pack is empty.");
    }

    const rawIndex =
      typeof meta.activeClipIndex === "number" &&
      Number.isInteger(meta.activeClipIndex) &&
      meta.activeClipIndex >= 0 &&
      meta.activeClipIndex < clips.length
        ? meta.activeClipIndex
        : 0;

    return {
      kind: "pack",
      packId: pointer.packId,
      name: sanitizePackDisplayName(meta.name),
      directoryUri: dirUri,
      imageUri,
      imageName: typeof meta.imageName === "string" ? meta.imageName : null,
      clips,
      activeClipIndex: rawIndex,
    };
  } catch {
    await storage.removeItem?.(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
    return null;
  }
}

export async function updatePackClipIndexWithPorts(
  pack: ImportedSkinPackAsset,
  nextIndex: number,
  fs: SkinPackFsPort
): Promise<ImportedSkinPackAsset> {
  if (!pack.clips.length) return pack;
  const normalized =
    ((Math.trunc(nextIndex) % pack.clips.length) + pack.clips.length) %
    pack.clips.length;
  const dirUri = joinUri(fs.skinsRootUri, pack.packId);
  try {
    const metaUri = joinUri(dirUri, "pack.json");
    const raw = await fs.readFile(metaUri);
    const meta = JSON.parse(new TextDecoder().decode(raw)) as StoredPackMetadata;
    const updated: StoredPackMetadata = { ...meta, activeClipIndex: normalized };
    await fs.writeFile(
      metaUri,
      new TextEncoder().encode(JSON.stringify(updated, null, 2))
    );
  } catch {
    // Best-effort persistence of active clip index; in-memory state still updates.
  }
  return { ...pack, activeClipIndex: normalized };
}

/**
 * Delete the imported skin pack (and any legacy imported skin files) from disk
 * and clear the stored pointer. If the active choice was `"custom"`, reset it
 * to the default built-in skin (`2000s Silver Chrome`).
 */
export async function deleteImportedSkinWithPorts(
  storage: SkinChoiceStorage,
  fs: SkinPackFsPort
): Promise<{ readonly deleted: boolean; readonly fallbackSkin: SkinAsset | null }> {
  const raw = await storage.getItem(IMPORTED_SKIN_STORAGE_KEY).catch(() => null);
  const pointer = parseImportedSkinPointer(raw);
  let deleted = false;

  if (pointer) {
    await cleanupPreviousSkinPointer(pointer, fs);
    deleted = true;
  }

  if (fs.listDir) {
    const entries = await fs.listDir(fs.skinsRootUri).catch(() => []);
    for (const name of entries) {
      if (name.startsWith("pack-") || name.startsWith(".staging-")) {
        await fs.removeDir(joinUri(fs.skinsRootUri, name)).catch(() => {});
        deleted = true;
      }
    }
  }

  await storage.removeItem?.(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
  const choice = await loadSkinChoice(storage);
  if (choice === "custom") {
    await saveSkinChoice(DEFAULT_BUILT_IN_SKIN, storage);
    return { deleted, fallbackSkin: createStockSkinAsset(DEFAULT_BUILT_IN_SKIN) };
  }
  return { deleted, fallbackSkin: null };
}

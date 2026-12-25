/**
 * Framework-free offline file layout, resumable transfer orchestration and
 * pre-commit audio identity/integrity verification.
 *
 * No native module is imported here: callers inject an `OfflineFsPort`
 * (the app runtime supplies the expo-file-system + backup-exclusion adapter).
 */

export interface AudioDownloadRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface DownloadProgress {
  bytes: number;
  expectedBytes: number;
}

export interface DownloadResult {
  status: number;
  bytes?: number;
  md5?: string;
}

export interface DownloadTaskHandle {
  readonly result: Promise<DownloadResult | undefined>;
  cancel(): void;
}

export interface OfflineFsPort {
  listCacheFiles(root: string): Promise<{ uri: string; size: number; modified: number }[]>;
  downloadResumable(options: {
    url: string;
    headers?: Record<string, string>;
    fileUri: string;
    onProgress?: (progress: DownloadProgress) => void;
  }): DownloadTaskHandle;
  getInfo(uri: string): Promise<{ exists: boolean; size: number }>;
  readPrefix(uri: string, length: number): Promise<Uint8Array>;
  move(fromUri: string, toUri: string): Promise<void>;
  remove(uri: string): Promise<void>;
  makeDirectory(uri: string): Promise<void>;
  /** Must set and read back isExcludedFromBackup=true; rejects on failure. */
  ensureBackupExcluded(dirUri: string): Promise<void>;
}

export type OfflinePlatform = "ios" | "android" | "other";

export interface OfflineFileStoreOptions {
  cacheLimitBytes?: number;
  fs: OfflineFsPort;
  /** e.g. `file:///.../Documents` — no trailing slash required. */
  documentRoot: string;
  /** e.g. `file:///.../Caches` */
  cacheRoot: string;
  platform?: OfflinePlatform;
}

export interface AudioIdentityExpectation {
  title?: string;
  artists?: readonly string[];
}

export interface VerifyAudioOptions {
  expectedBytes?: number;
  expectedFormat?: string;
  identity?: AudioIdentityExpectation;
}

export interface VerifiedAudio {
  format: string;
  identity: { title?: string; artist?: string };
}

export class OfflineCancelledError extends Error {
  readonly name = "OfflineCancelledError";
  constructor() {
    super("Download cancelled.");
  }
}

const MAX_PREFIX_BYTES = 131_072;
const ALLOWED_EXTENSIONS = [
  "mp3",
  "m4a",
  "aac",
  "flac",
  "wav",
  "ogg",
  "opus",
  "aif",
  "aiff",
];

function trimTrailingSlash(value: string): string {
  return String(value ?? "").replace(/\/+$/, "");
}

function joinUri(root: string, path: string): string {
  return `${trimTrailingSlash(root)}/${path.replace(/^\/+/, "")}`;
}

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x27d4eb2d;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x165667b1) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Opaque, credential-free directory partition for a server. */
export function serverPartition(serverId: string): string {
  const id = String(serverId ?? "").trim();
  if (!id) throw new Error("Server id is required for offline storage.");
  return `server-${hashString(id)}`;
}

/** Opaque, credential-free file key for a track occurrence/track id. */
export function opaqueTrackKey(trackId: string): string {
  const id = String(trackId ?? "").trim();
  if (!id) throw new Error("Track id is required for offline storage.");
  return hashString(id);
}

export function normalizeAudioFormat(raw: string | null | undefined): string | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\./, "")
    .replace("audio/", "");
  const map: Record<string, string> = {
    mpeg: "mp3",
    mp3: "mp3",
    mp4: "m4a",
    m4a: "m4a",
    "x-m4a": "m4a",
    aac: "aac",
    flac: "flac",
    "x-flac": "flac",
    wav: "wav",
    "x-wav": "wav",
    wave: "wav",
    ogg: "ogg",
    oga: "ogg",
    opus: "opus",
    aif: "aiff",
    aiff: "aiff",
    "x-aiff": "aiff",
  };
  return map[value] ?? null;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    const index = offset + i;
    if (index >= bytes.length) break;
    out += String.fromCharCode(bytes[index]!);
  }
  return out;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readSyncSafe(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! & 0x7f) << 21) |
    ((bytes[offset + 1]! & 0x7f) << 14) |
    ((bytes[offset + 2]! & 0x7f) << 7) |
    (bytes[offset + 3]! & 0x7f)
  );
}

function decodeTextPayload(payload: Uint8Array): string {
  if (!payload.length) return "";
  const encoding = payload[0]!;
  const body = payload.subarray(1);
  if (encoding === 1 || encoding === 2) {
    let out = "";
    for (let i = 0; i + 1 < body.length; i += 2) {
      if (body[i] === 0 && body[i + 1] === 0) break;
      const code =
        encoding === 1
          ? body[i]! | (body[i + 1]! << 8)
          : (body[i]! << 8) | body[i + 1]!;
      out += String.fromCharCode(code);
    }
    return out.replace(/\0+$/g, "").trim();
  }
  if (encoding === 3) {
    let out = "";
    for (let i = 0; i < body.length; i++) out += String.fromCharCode(body[i]!);
    return out.replace(/\0+$/g, "").trim();
  }
  return ascii(body, 0, body.length).replace(/\0+$/g, "").trim();
}

function parseId3Identity(prefix: Uint8Array): {
  title?: string;
  artist?: string;
} {
  if (ascii(prefix, 0, 3) !== "ID3" || prefix.length < 10) return {};
  const major = prefix[3]!;
  const flags = prefix[5]!;
  const tagSize = readSyncSafe(prefix, 6);
  let cursor = 10;
  if (flags & 0x40) {
    if (cursor + 4 > prefix.length) return {};
    const extSize = readU32BE(prefix, cursor);
    cursor += extSize;
  }
  const end = Math.min(prefix.length, 10 + tagSize);
  const result: { title?: string; artist?: string } = {};
  while (cursor + 10 <= end) {
    const frameId = ascii(prefix, cursor, 4);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
    const frameSize =
      major >= 4
        ? readSyncSafe(prefix, cursor + 4)
        : readU32BE(prefix, cursor + 4);
    if (frameSize <= 0 || cursor + 10 + frameSize > prefix.length) break;
    const payload = prefix.subarray(cursor + 10, cursor + 10 + frameSize);
    if (frameId === "TIT2" && result.title === undefined) {
      result.title = decodeTextPayload(payload);
    } else if (frameId === "TPE1" && result.artist === undefined) {
      result.artist = decodeTextPayload(payload);
    }
    cursor += 10 + frameSize;
  }
  return result;
}

function parseFlacIdentity(prefix: Uint8Array): {
  title?: string;
  artist?: string;
} {
  if (ascii(prefix, 0, 4) !== "fLaC") return {};
  let cursor = 4;
  const result: { title?: string; artist?: string } = {};
  while (cursor + 4 <= prefix.length) {
    const header = prefix[cursor]!;
    const isLast = Boolean(header & 0x80);
    const type = header & 0x7f;
    const length =
      (prefix[cursor + 1]! << 16) |
      (prefix[cursor + 2]! << 8) |
      prefix[cursor + 3]!;
    cursor += 4;
    if (cursor + length > prefix.length) break;
    if (type === 4) {
      const block = prefix.subarray(cursor, cursor + length);
      if (block.length >= 8) {
        const vendorLen = readU32LE(block, 0);
        let pos = 4 + vendorLen;
        if (pos + 4 <= block.length) {
          const count = readU32LE(block, pos);
          pos += 4;
          for (let i = 0; i < count && pos + 4 <= block.length; i++) {
            const len = readU32LE(block, pos);
            pos += 4;
            if (pos + len > block.length) break;
            const comment = ascii(block, pos, len);
            pos += len;
            const eq = comment.indexOf("=");
            if (eq <= 0) continue;
            const key = comment.slice(0, eq).toUpperCase();
            const value = comment.slice(eq + 1).trim();
            if (key === "TITLE" && !result.title) result.title = value;
            if (key === "ARTIST" && !result.artist) result.artist = value;
          }
        }
      }
    }
    cursor += length;
    if (isLast) break;
  }
  return result;
}

function sniffFormat(
  prefix: Uint8Array,
  expectedFormat?: string | null
): string | null {
  if (prefix.length < 4) return null;
  const head3 = ascii(prefix, 0, 3);
  const head4 = ascii(prefix, 0, 4);
  if (head3 === "ID3") return "mp3";
  if (head4 === "fLaC") return "flac";
  if (head4 === "OggS") return "ogg";
  if (head4 === "RIFF" && ascii(prefix, 8, 4) === "WAVE") return "wav";
  if (head4 === "FORM" && /^AIF[FC]$/.test(ascii(prefix, 8, 4))) return "aiff";
  if (prefix.length >= 12 && ascii(prefix, 4, 4) === "ftyp") {
    const brand = ascii(prefix, 8, 4).toLowerCase();
    return brand.startsWith("m4a") || brand === "mp42" || brand === "isom"
      ? "m4a"
      : "m4a";
  }
  // ADTS AAC sync: 12-bit sync, layer bits 00 (0xF0 mask on second byte).
  const expected = normalizeAudioFormat(expectedFormat);
  if (
    prefix[0] === 0xff &&
    (prefix[1]! & 0xf6) === 0xf0 &&
    expected === "aac"
  ) {
    return "aac";
  }
  // MPEG audio frame sync (MP3): 11 set bits with non-zero version/layer.
  if (prefix[0] === 0xff && (prefix[1]! & 0xe0) === 0xe0) return "mp3";
  return null;
}

function normalizeIdentityText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function identityMatches(expected: string, actual: string): boolean {
  const a = normalizeIdentityText(expected);
  const b = normalizeIdentityText(actual);
  if (!a || !b) return true;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Validate downloaded bytes before any atomic rename / tag step. This never
 * writes metadata; it only rejects corrupt partials, wrong containers and
 * embedded-tag identity conflicts.
 */
export function verifyAudioIntegrity(
  prefix: Uint8Array,
  totalBytes: number,
  options: VerifyAudioOptions = {}
): VerifiedAudio {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw new Error("Downloaded audio is empty.");
  }
  if (
    options.expectedBytes !== undefined &&
    totalBytes !== options.expectedBytes
  ) {
    throw new Error(
      `Downloaded audio size mismatch (expected ${options.expectedBytes}, got ${totalBytes}).`
    );
  }
  if (prefix.length < 4) {
    throw new Error("Downloaded audio header is truncated.");
  }

  const expected = normalizeAudioFormat(options.expectedFormat);
  const sniffed = sniffFormat(prefix, expected);
  if (!sniffed) {
    throw new Error("Downloaded file is not a recognized audio container.");
  }
  if (expected) {
    const compatible =
      sniffed === expected ||
      (expected === "aac" && sniffed === "m4a") ||
      (expected === "m4a" && sniffed === "aac");
    if (!compatible) {
      throw new Error(
        `Downloaded audio container mismatch (expected ${expected}, got ${sniffed}).`
      );
    }
  }
  if (sniffed === "mp3" && ascii(prefix, 0, 3) === "ID3") {
    const tagSize = readSyncSafe(prefix, 6);
    if (10 + tagSize > totalBytes) {
      throw new Error("Downloaded MP3 has a truncated ID3 tag.");
    }
  }
  if (sniffed === "flac") {
    if (prefix.length < 8 || (prefix[4]! & 0x7f) !== 0) {
      throw new Error("Downloaded FLAC is missing STREAMINFO.");
    }
  }

  const parsed =
    sniffed === "mp3"
      ? parseId3Identity(prefix)
      : sniffed === "flac"
        ? parseFlacIdentity(prefix)
        : {};
  const identity: AudioIdentityExpectation = options.identity ?? {};
  if (identity.title && parsed.title && !identityMatches(identity.title, parsed.title)) {
    throw new Error(
      `Downloaded audio identity mismatch (title expected "${identity.title}", got "${parsed.title}").`
    );
  }
  if (identity.artists?.length && parsed.artist) {
    const artistOk = identity.artists.some((artist) =>
      identityMatches(artist, parsed.artist!)
    );
    if (!artistOk) {
      throw new Error(
        `Downloaded audio identity mismatch (artist expected "${identity.artists.join(", ")}", got "${parsed.artist}").`
      );
    }
  }
  return { format: sniffed, identity: parsed };
}

function parseExpectedIdentity(track?: {
  title?: string;
  artists?: readonly string[];
}): AudioIdentityExpectation | undefined {
  if (!track) return undefined;
  return { title: track.title, artists: track.artists };
}

function validateRelativePath(relativePath: string): string {
  const path = String(relativePath ?? "").trim().replace(/^\/+/, "");
  if (
    !path ||
    path.includes("..") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("://") ||
    !/^[A-Za-z0-9._/-]+$/.test(path)
  ) {
    throw new Error("Invalid offline relative path.");
  }
  return path;
}

export interface SavedDownloadRequest {
  serverId: string;
  trackId: string;
  request: AudioDownloadRequest;
  expectedBytes?: number;
  expectedFormat?: string;
  identity?: AudioIdentityExpectation;
  onProgress?: (progress: DownloadProgress) => void;
  onTask?: (task: DownloadTaskHandle) => void;
  isCancelled?: () => boolean;
}

export interface DownloadedAudio {
  relativePath: string;
  uri: string;
  bytes: number;
  format: string;
}

export interface CachedAudio {
  uri: string;
  bytes: number;
  format: string;
}

export class OfflineFileStore {
  private readonly cacheLimit: number;
  private readonly recent = new Map<string, number>();
  private cacheTail = Promise.resolve();
  private readonly fs: OfflineFsPort;
  private readonly documentRoot: string;
  private readonly cacheRoot: string;
  private readonly platform: OfflinePlatform;

  constructor(options: OfflineFileStoreOptions) {
    this.cacheLimit = options.cacheLimitBytes ?? 500 * 1024 * 1024;
    this.fs = options.fs;
    this.documentRoot = trimTrailingSlash(options.documentRoot);
    this.cacheRoot = trimTrailingSlash(options.cacheRoot);
    this.platform = options.platform ?? "other";
  }

  savedDirUri(serverId: string): string {
    return joinUri(
      this.documentRoot,
      `saved-library/${serverPartition(serverId)}`
    );
  }

  cacheDirUri(serverId: string): string {
    return joinUri(this.cacheRoot, `audio-cache/${serverPartition(serverId)}`);
  }

  relativeSavedPath(
    serverId: string,
    trackId: string,
    format: string
  ): string {
    const ext = normalizeAudioFormat(format) ?? "audio";
    return `saved-library/${serverPartition(serverId)}/${opaqueTrackKey(trackId)}.${ext}`;
  }

  resolveSavedRelative(relativePath: string): string {
    const path = validateRelativePath(relativePath);
    if (!path.startsWith("saved-library/")) {
      throw new Error("Saved audio must live under saved-library/.");
    }
    return joinUri(this.documentRoot, path);
  }

  resolveCacheRelative(relativePath: string): string {
    const path = validateRelativePath(relativePath);
    if (!path.startsWith("audio-cache/")) {
      throw new Error("Cached audio must live under audio-cache/.");
    }
    return joinUri(this.cacheRoot, path);
  }

  partialUri(dirUri: string, trackId: string, suffix = "part"): string {
    return `${dirUri}/${opaqueTrackKey(trackId)}.${suffix}.part`;
  }

  /** Prepare saved-library/server before writing; fail closed on iOS backup exclusion failure. */
  async prepareSavedDir(serverId: string): Promise<string> {
    const dir = this.savedDirUri(serverId);
    await this.fs.makeDirectory(dir);
    if (this.platform === "ios") {
      await this.fs.ensureBackupExcluded(dir);
    }
    return dir;
  }

  async downloadSaved(
    request: SavedDownloadRequest
  ): Promise<DownloadedAudio> {
    const dir = await this.prepareSavedDir(request.serverId);
    const partUri = this.partialUri(dir, request.trackId);
    if (request.isCancelled?.()) throw new OfflineCancelledError();

    const handle = this.fs.downloadResumable({
      url: request.request.url,
      headers: request.request.headers,
      fileUri: partUri,
      onProgress: request.onProgress,
    });
    request.onTask?.(handle);

    try {
      const result = await handle.result;
      if (request.isCancelled?.()) throw new OfflineCancelledError();
      if (!result || result.status < 200 || result.status >= 300) {
        throw new Error(
          `Download failed (HTTP ${result?.status ?? "no response"}).`
        );
      }

      const info = await this.fs.getInfo(partUri);
      if (!info.exists || info.size <= 0) {
        throw new Error("Downloaded audio file is missing or empty.");
      }
      const expectedBytes =
        request.expectedBytes ??
        (result.bytes !== undefined && result.bytes > 0 ? result.bytes : undefined);
      if (expectedBytes !== undefined && info.size !== expectedBytes) {
        throw new Error(
          `Downloaded audio size mismatch (expected ${expectedBytes}, got ${info.size}).`
        );
      }

      const prefix = await this.fs.readPrefix(
        partUri,
        Math.min(MAX_PREFIX_BYTES, info.size)
      );
      const verified = verifyAudioIntegrity(prefix, info.size, {
        expectedBytes,
        expectedFormat: request.expectedFormat,
        identity: request.identity,
      });

      const relativePath = this.relativeSavedPath(
        request.serverId,
        request.trackId,
        verified.format
      );
      const finalUri = this.resolveSavedRelative(relativePath);
      const existing = await this.fs.getInfo(finalUri);
      if (existing.exists) await this.fs.remove(finalUri);
      await this.fs.move(partUri, finalUri);
      return {
        relativePath,
        uri: finalUri,
        bytes: info.size,
        format: verified.format,
      };
    } catch (err) {
      await this.fs.remove(partUri).catch(() => {});
      throw err;
    }
  }

  // Serialize admission across servers. Reconcile with disk after restart or OS eviction.
  private commitCache(part: string, uri: string, size: number, cancelled?: () => boolean) {
    const commit = this.cacheTail.then(async () => {
      if (cancelled?.()) throw new OfflineCancelledError();
      if (size > this.cacheLimit) throw new Error("Track exceeds cache budget.");
      const files = await this.fs.listCacheFiles(joinUri(this.cacheRoot, "audio-cache"));
      const used = (f: typeof files[number]) => this.recent.get(f.uri) ?? f.modified;
      let total = files.reduce((sum, f) => sum + f.size, size);
      for (const file of files.sort((a, b) => used(a) - used(b))) {
        if (file.uri !== uri && total <= this.cacheLimit) continue;
        await this.fs.remove(file.uri);
        this.recent.delete(file.uri);
        total -= file.size;
      }
      if (cancelled?.()) throw new OfflineCancelledError();
      await this.fs.move(part, uri);
      this.recent.set(uri, Date.now());
    });
    this.cacheTail = commit.catch(() => {});
    return commit;
  }

  async downloadCache(
    request: Omit<SavedDownloadRequest, "relativePath">
  ): Promise<CachedAudio> {
    const dir = this.cacheDirUri(request.serverId);
    if ((request.expectedBytes ?? 0) > this.cacheLimit) throw new Error("Track exceeds cache budget.");
    await this.fs.makeDirectory(dir);
    const partUri = this.partialUri(dir, request.trackId);
    if (request.isCancelled?.()) throw new OfflineCancelledError();

    let oversized = false;
    const handle = this.fs.downloadResumable({
      url: request.request.url,
      headers: request.request.headers,
      fileUri: partUri,
      onProgress: (progress) => {
        if (Math.max(progress.bytes, progress.expectedBytes) > this.cacheLimit) {
          oversized = true;
          queueMicrotask(() => handle.cancel());
        } else request.onProgress?.(progress);
      },
    });
    request.onTask?.(handle);

    try {
      const result = await handle.result;
      if (oversized) throw new Error("Track exceeds cache budget.");
      if (request.isCancelled?.()) throw new OfflineCancelledError();
      if (!result || result.status < 200 || result.status >= 300) {
        throw new Error(
          `Download failed (HTTP ${result?.status ?? "no response"}).`
        );
      }
      const info = await this.fs.getInfo(partUri);
      if (!info.exists || info.size <= 0) {
        throw new Error("Cached audio file is missing or empty.");
      }
      const expectedBytes =
        request.expectedBytes ??
        (result.bytes !== undefined && result.bytes > 0 ? result.bytes : undefined);
      if (expectedBytes !== undefined && info.size !== expectedBytes) {
        throw new Error(
          `Cached audio size mismatch (expected ${expectedBytes}, got ${info.size}).`
        );
      }
      const prefix = await this.fs.readPrefix(
        partUri,
        Math.min(MAX_PREFIX_BYTES, info.size)
      );
      const verified = verifyAudioIntegrity(prefix, info.size, {
        expectedBytes,
        expectedFormat: request.expectedFormat,
        identity: request.identity,
      });
      const finalUri = `${dir}/${opaqueTrackKey(request.trackId)}.${verified.format}`;
      await this.commitCache(partUri, finalUri, info.size, request.isCancelled);
      return { uri: finalUri, bytes: info.size, format: verified.format };
    } catch (err) {
      await this.fs.remove(partUri).catch(() => {});
      throw err;
    }
  }

  /** Prefer a verified explicitly-saved file; returns null if missing/corrupt. */
  async findVerifiedSaved(relativePath: string | null): Promise<string | null> {
    if (!relativePath) return null;
    try {
      const uri = this.resolveSavedRelative(relativePath);
      const info = await this.fs.getInfo(uri);
      if (!info.exists || info.size <= 0) return null;
      const prefix = await this.fs.readPrefix(
        uri,
        Math.min(MAX_PREFIX_BYTES, info.size)
      );
      const ext = relativePath.split(".").pop() ?? "";
      const verified = verifyAudioIntegrity(prefix, info.size, {
        expectedFormat: ext,
      });
      return verified.format ? uri : null;
    } catch {
      return null;
    }
  }

  async findVerifiedCache(
    serverId: string,
    trackId: string,
    preferredFormat?: string
  ): Promise<string | null> {
    const dir = this.cacheDirUri(serverId);
    const key = opaqueTrackKey(trackId);
    const ext = normalizeAudioFormat(preferredFormat);
    const candidates = [
      ...(ext ? [ext] : []),
      ...ALLOWED_EXTENSIONS.filter((candidate) => candidate !== ext),
    ];
    for (const candidate of candidates) {
      const uri = `${dir}/${key}.${candidate}`;
      try {
        const info = await this.fs.getInfo(uri);
        if (!info.exists || info.size <= 0) continue;
        const prefix = await this.fs.readPrefix(
          uri,
          Math.min(MAX_PREFIX_BYTES, info.size)
        );
        verifyAudioIntegrity(prefix, info.size, { expectedFormat: candidate });
        this.recent.set(uri, Date.now());
        return uri;
      } catch {
        // Try the next container extension.
      }
    }
    return null;
  }

  async removeRelative(relativePath: string): Promise<void> {
    try {
      if (relativePath.startsWith("saved-library/")) {
        await this.fs.remove(this.resolveSavedRelative(relativePath));
      } else if (relativePath.startsWith("audio-cache/")) {
        await this.fs.remove(this.resolveCacheRelative(relativePath));
      }
    } catch {
      // Best-effort cleanup of stale relative paths.
    }
  }

  async purgeCache(serverId: string): Promise<void> {
    const dir = this.cacheDirUri(serverId);
    for (const uri of this.recent.keys()) if (uri.startsWith(`${dir}/`)) this.recent.delete(uri);
    await this.fs.remove(this.cacheDirUri(serverId));
  }

  async purgeSaved(serverId: string): Promise<void> {
    await this.fs.remove(this.savedDirUri(serverId));
  }
}

export function expectedIdentityFromTrack(track?: {
  title?: string;
  artists?: readonly string[];
}): AudioIdentityExpectation | undefined {
  return parseExpectedIdentity(track);
}

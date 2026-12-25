import { unzipSync, type UnzipFileInfo } from "fflate";

export const DEFAULT_MAX_ZIP_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_ENTRIES = 128;
export const DEFAULT_MAX_ZIP_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export class SafeUnzipError extends Error {
  readonly code:
    | "INVALID_ZIP"
    | "ZIP_SLIP"
    | "TOO_MANY_ENTRIES"
    | "FILE_TOO_LARGE"
    | "TOTAL_TOO_LARGE"
    | "ARCHIVE_TOO_LARGE"
    | "UNSUPPORTED_COMPRESSION"
    | "SIZE_MISMATCH";

  constructor(
    code: SafeUnzipError["code"],
    message: string
  ) {
    super(message);
    this.name = "SafeUnzipError";
    this.code = code;
  }
}

export interface SafeUnzipEntry {
  /** Normalized POSIX relative path inside the archive (forward slashes only). */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SafeUnzipOptions {
  readonly maxZipBytes?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  /** Optional per-path uncompressed byte ceiling (still bounded by maxFileBytes). */
  readonly maxBytesForPath?: (normalizedPath: string) => number;
  /** Optional predicate; return false to skip inflating unsupported non-junk files. */
  readonly shouldExtract?: (normalizedPath: string) => boolean;
}

const IGNORED_BASENAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

/**
 * Validate a ZIP entry path against zip-slip / path traversal and normalize
 * harmless leading `./` prefixes. Rejects `..`, backslashes, leading `/`,
 * drive letters, colons, empty segments, and control characters.
 */
export function normalizeSafeZipPath(rawName: string): {
  path: string;
  isDirectory: boolean;
} {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new SafeUnzipError("ZIP_SLIP", "Archive contains an empty entry path.");
  }
  for (let i = 0; i < rawName.length; i++) {
    const code = rawName.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new SafeUnzipError(
        "ZIP_SLIP",
        "Archive entry path contains control characters."
      );
    }
  }
  if (rawName.includes("\\")) {
    throw new SafeUnzipError(
      "ZIP_SLIP",
      `Unsafe archive path (backslash not allowed): "${rawName}".`
    );
  }
  if (rawName.startsWith("/")) {
    throw new SafeUnzipError(
      "ZIP_SLIP",
      `Unsafe archive path (absolute path not allowed): "${rawName}".`
    );
  }
  if (/^[A-Za-z]:/.test(rawName) || rawName.includes(":")) {
    throw new SafeUnzipError(
      "ZIP_SLIP",
      `Unsafe archive path (drive letter or colon not allowed): "${rawName}".`
    );
  }

  const isDirectory = rawName.endsWith("/");
  let trimmed = isDirectory ? rawName.slice(0, -1) : rawName;
  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  if (!trimmed || (isDirectory && trimmed === ".")) {
    if (isDirectory) return { path: "", isDirectory: true };
    throw new SafeUnzipError("ZIP_SLIP", "Archive contains an empty entry path.");
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new SafeUnzipError(
        "ZIP_SLIP",
        `Unsafe archive path (path traversal): "${rawName}".`
      );
    }
  }

  return { path: segments.join("/"), isDirectory };
}

export function isIgnoredZipJunkPath(normalizedPath: string): boolean {
  if (!normalizedPath) return true;
  const segments = normalizedPath.split("/");
  if (segments.some((seg) => seg.toUpperCase() === "__MACOSX")) return true;
  const base = segments[segments.length - 1] ?? "";
  const lower = base.toLowerCase();
  if (IGNORED_BASENAMES.has(lower)) return true;
  if (base.startsWith("._")) return true;
  if (
    lower === "readme" ||
    lower.startsWith("readme.") ||
    lower === "license" ||
    lower.startsWith("license.") ||
    lower.endsWith(".md") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".rst")
  ) {
    return true;
  }
  return false;
}

export function hasZipSignature(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  const b2 = bytes[2];
  const b3 = bytes[3];
  return (
    (b2 === 0x03 && b3 === 0x04) ||
    (b2 === 0x05 && b3 === 0x06) ||
    (b2 === 0x07 && b3 === 0x08)
  );
}

/**
 * Safely unpack a ZIP archive using `fflate` with strict pre-inflation guards:
 * - ZIP magic & total input size limit
 * - Zip-slip / path traversal rejection across ALL entries
 * - Total entry count limit (including ignored junk entries)
 * - Overlapping-entry compressed byte check
 * - Per-file & total uncompressed size limits enforced BEFORE inflation
 */
export function safeUnzip(
  zipBytes: Uint8Array,
  options: SafeUnzipOptions = {}
): SafeUnzipEntry[] {
  const maxZipBytes = options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_ZIP_FILE_BYTES;
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;

  if (!(zipBytes instanceof Uint8Array)) {
    throw new SafeUnzipError("INVALID_ZIP", "Archive input must be a byte array.");
  }
  if (zipBytes.length > maxZipBytes) {
    throw new SafeUnzipError(
      "ARCHIVE_TOO_LARGE",
      `Archive exceeds the ${maxZipBytes}-byte limit (${zipBytes.length} bytes).`
    );
  }
  if (!hasZipSignature(zipBytes)) {
    throw new SafeUnzipError("INVALID_ZIP", "File is not a valid ZIP archive.");
  }

  let entryCount = 0;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  const expectedByRawName = new Map<
    string,
    { path: string; expectedSize: number }
  >();
  const seenNormalized = new Set<string>();

  const filter = (info: UnzipFileInfo): boolean => {
    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new SafeUnzipError(
        "TOO_MANY_ENTRIES",
        `Archive exceeds the maximum of ${maxEntries} entries.`
      );
    }

    const { path, isDirectory } = normalizeSafeZipPath(info.name);
    if (isDirectory) return false;

    const compressedSize = info.size;
    const originalSize = info.originalSize;
    if (
      typeof compressedSize !== "number" ||
      !Number.isFinite(compressedSize) ||
      compressedSize < 0 ||
      typeof originalSize !== "number" ||
      !Number.isFinite(originalSize) ||
      originalSize < 0
    ) {
      throw new SafeUnzipError(
        "INVALID_ZIP",
        `Archive entry "${path}" is missing valid size metadata.`
      );
    }
    totalCompressed += compressedSize;
    if (totalCompressed > zipBytes.length) {
      throw new SafeUnzipError(
        "ARCHIVE_TOO_LARGE",
        "Archive compressed entry sizes exceed the archive size."
      );
    }

    if (isIgnoredZipJunkPath(path)) return false;
    if (options.shouldExtract && !options.shouldExtract(path)) return false;

    if (info.compression !== 0 && info.compression !== 8) {
      throw new SafeUnzipError(
        "UNSUPPORTED_COMPRESSION",
        `Archive entry "${path}" uses unsupported compression method ${info.compression}.`
      );
    }

    if (seenNormalized.has(path)) {
      throw new SafeUnzipError(
        "INVALID_ZIP",
        `Archive contains duplicate entry "${path}".`
      );
    }
    seenNormalized.add(path);

    const perPathLimit = options.maxBytesForPath
      ? Math.min(maxFileBytes, options.maxBytesForPath(path))
      : maxFileBytes;
    if (compressedSize > perPathLimit + 65_536) {
      throw new SafeUnzipError(
        "FILE_TOO_LARGE",
        `Archive entry "${path}" compressed payload exceeds limits (${compressedSize} bytes).`
      );
    }
    if (originalSize > perPathLimit) {
      throw new SafeUnzipError(
        "FILE_TOO_LARGE",
        `Archive entry "${path}" exceeds the ${perPathLimit}-byte limit (${originalSize} bytes).`
      );
    }

    totalUncompressed += originalSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new SafeUnzipError(
        "TOTAL_TOO_LARGE",
        `Archive total uncompressed size exceeds ${maxTotalUncompressedBytes} bytes.`
      );
    }

    expectedByRawName.set(info.name, { path, expectedSize: originalSize });
    return true;
  };

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(zipBytes, { filter });
  } catch (err) {
    if (err instanceof SafeUnzipError) throw err;
    throw new SafeUnzipError(
      "INVALID_ZIP",
      err instanceof Error ? err.message : "Could not read ZIP archive."
    );
  }

  const entries: SafeUnzipEntry[] = [];
  let actualTotal = 0;
  for (const [rawName, bytes] of Object.entries(unzipped)) {
    const meta = expectedByRawName.get(rawName);
    if (!meta) continue;
    if (bytes.length !== meta.expectedSize) {
      throw new SafeUnzipError(
        "SIZE_MISMATCH",
        `Archive entry "${meta.path}" size mismatch (header ${meta.expectedSize}, inflated ${bytes.length}).`
      );
    }
    actualTotal += bytes.length;
    if (actualTotal > maxTotalUncompressedBytes) {
      throw new SafeUnzipError(
        "TOTAL_TOO_LARGE",
        `Archive total uncompressed size exceeds ${maxTotalUncompressedBytes} bytes.`
      );
    }
    entries.push({ path: meta.path, bytes });
  }

  return entries;
}

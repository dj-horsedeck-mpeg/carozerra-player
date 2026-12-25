export const MAX_SKIN_IMAGE_BYTES = 6 * 1024 * 1024;

export type SkinImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface SkinImageResult {
  readonly mime: SkinImageMime;
  readonly extension: "png" | "jpg" | "webp";
}

/** Strict local raster format check; SVG/HTML/script formats are rejected. */
export function validateSkinImageBytes(
  bytes: Uint8Array,
  maxBytes = MAX_SKIN_IMAGE_BYTES
): SkinImageResult {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
    throw new Error("Skin image is too small to be a valid PNG, JPEG or WebP.");
  }
  if (bytes.length > maxBytes) {
    throw new Error(
      `Skin image is too large (${bytes.length} bytes; limit ${maxBytes}).`
    );
  }
  const png =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  if (png) return { mime: "image/png", extension: "png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", extension: "jpg" };
  }
  const webp =
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
  if (webp) return { mime: "image/webp", extension: "webp" };
  throw new Error("Unsupported skin image format (use PNG, JPEG or WebP).");
}

export function validateSkinName(name: string): string {
  const base = String(name ?? "")
    .replace(/[\\/]/g, "/")
    .split("/")
    .pop()
    ?.replace(/[^A-Za-z0-9._ -]/g, "_")
    .trim();
  if (!base || base === "." || base === ".." || base.length > 80) {
    return "skin";
  }
  return base;
}

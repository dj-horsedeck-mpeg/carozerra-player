import AsyncStorage from "@react-native-async-storage/async-storage";
import { Asset } from "expo-asset";
import { getDocumentAsync } from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import bundledAssets from "mobile-skin-assets";
import type { LkdClip } from "@carozerra/faceplate/mobile";

import {
  MAX_LKD_INPUT_BYTES,
  decodeOelClip,
} from "../dashboard/frames";

export const MAX_SKIN_IMAGE_BYTES = 6 * 1024 * 1024;
export const IMPORTED_SKIN_STORAGE_KEY = "carozerra.mobile.skin.v1";

export type SkinImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface SkinImageResult {
  readonly mime: SkinImageMime;
  readonly extension: "png" | "jpg" | "webp";
}

export type SkinAsset =
  | { readonly kind: "image"; readonly name: string; readonly uri: string }
  | { readonly kind: "lkd"; readonly name: string; readonly clip: LkdClip };

function decodeBase64(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(
    Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
  );
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Map<string, number>();
  for (let i = 0; i < alphabet.length; i++) {
    lookup.set(alphabet[i]!, i);
  }
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const ch of clean) {
    if (ch === "=") break;
    const value = lookup.get(ch);
    if (value === undefined) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (offset < out.length) out[offset++] = (buffer >> bits) & 0xff;
    }
  }
  return offset === out.length ? out : out.slice(0, offset);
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

async function readFilePrefix(uri: string, length: number): Promise<Uint8Array> {
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: "base64",
    position: 0,
    length,
  });
  return decodeBase64(base64);
}

async function readFileBytes(
  uri: string,
  maxBytes: number
): Promise<Uint8Array> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists && "size" in info && typeof info.size === "number") {
      if (info.size > maxBytes) {
        throw new Error(
          `File is too large (${info.size} bytes; limit ${maxBytes}).`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && /too large/i.test(err.message)) throw err;
  }
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: "base64",
  });
  if (base64.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new Error("File exceeds the validated size limit.");
  }
  return decodeBase64(base64);
}

async function validateImageUri(uri: string): Promise<SkinImageResult> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists && "size" in info && typeof info.size === "number") {
      if (info.size > MAX_SKIN_IMAGE_BYTES) {
        throw new Error("Skin image exceeds the 6 MB limit.");
      }
    }
  } catch (err) {
    if (err instanceof Error && /exceeds/.test(err.message)) throw err;
  }
  const header = await readFilePrefix(uri, 32);
  return validateSkinImageBytes(header);
}

async function copyToDocuments(
  uri: string,
  extension: string
): Promise<string> {
  const root = FileSystem.documentDirectory;
  if (!root) return uri;
  const dir = `${root.replace(/\/+$/, "")}/skins`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const suffix = Math.random().toString(36).slice(2, 10);
  const target = `${dir}/${Date.now()}-${suffix}.${extension}`;
  await FileSystem.copyAsync({ from: uri, to: target });
  return target;
}

/** Load validated local raster skins / clips from the personal opt-in bundle. */
export async function loadBundledSkins(): Promise<readonly SkinAsset[]> {
  const out: SkinAsset[] = [];
  const ids = Array.isArray(bundledAssets) ? bundledAssets : [];
  for (const assetId of ids) {
    try {
      const asset = Asset.fromModule(assetId);
      await asset.downloadAsync();
      if (!asset.localUri) continue;
      const extension = String(asset.type ?? "").toLowerCase();
      const name = validateSkinName(
        `${asset.name ?? "skin"}${extension ? `.${extension}` : ""}`
      );
      if (extension === "lkd") {
        const bytes = await readFileBytes(asset.localUri, MAX_LKD_INPUT_BYTES);
        const clip = decodeOelClip(bytes);
        out.push({ kind: "lkd", name, clip });
      } else if (["png", "jpg", "jpeg", "webp"].includes(extension)) {
        await validateImageUri(asset.localUri);
        out.push({ kind: "image", name, uri: asset.localUri });
      }
    } catch {
      // Ignore invalid or oversized local assets; fall back to the SVG bezel.
    }
  }
  return out;
}

interface ImportedSkinPointer {
  version: 1;
  kind: "image" | "lkd";
  name: string;
  uri: string;
}

async function saveImportedPointer(pointer: ImportedSkinPointer): Promise<void> {
  await AsyncStorage.setItem(IMPORTED_SKIN_STORAGE_KEY, JSON.stringify(pointer));
}

/** Load a previously imported user skin after re-validating its bytes. */
export async function loadImportedSkin(): Promise<SkinAsset | null> {
  const raw = await AsyncStorage.getItem(IMPORTED_SKIN_STORAGE_KEY).catch(
    () => null
  );
  if (!raw) return null;
  let pointer: ImportedSkinPointer | null = null;
  try {
    const parsed = JSON.parse(raw) as Partial<ImportedSkinPointer>;
    if (
      parsed.version === 1 &&
      (parsed.kind === "image" || parsed.kind === "lkd") &&
      typeof parsed.uri === "string" &&
      parsed.uri.startsWith("file://") &&
      typeof parsed.name === "string"
    ) {
      pointer = {
        version: 1,
        kind: parsed.kind,
        name: validateSkinName(parsed.name),
        uri: parsed.uri,
      };
    }
  } catch {
    pointer = null;
  }
  if (!pointer) {
    await AsyncStorage.removeItem(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
    return null;
  }
  try {
    if (pointer.kind === "image") {
      const validation = await validateImageUri(pointer.uri);
      return {
        kind: "image",
        name: validateSkinName(
          `${pointer.name}.${validation.extension}`
        ),
        uri: pointer.uri,
      };
    }
    const bytes = await readFileBytes(pointer.uri, MAX_LKD_INPUT_BYTES);
    const clip = decodeOelClip(bytes);
    return { kind: "lkd", name: pointer.name, clip };
  } catch {
    await AsyncStorage.removeItem(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
    return null;
  }
}

export async function clearImportedSkin(): Promise<void> {
  await AsyncStorage.removeItem(IMPORTED_SKIN_STORAGE_KEY).catch(() => {});
}

/** Runtime import of a user-selected raster faceplate skin. */
export async function pickSkinImage(): Promise<SkinAsset | null> {
  const result = await getDocumentAsync({
    type: "image/*",
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled || !result.assets?.length) return null;
  const picked = result.assets[0]!;
  const validation = await validateImageUri(picked.uri);
  const name = validateSkinName(picked.name ?? `skin.${validation.extension}`);
  const uri = await copyToDocuments(picked.uri, validation.extension);
  await saveImportedPointer({ version: 1, kind: "image", name, uri });
  return { kind: "image", name, uri };
}

/**
 * Runtime import of a user-selected `.lkd` clip as data only. Bytes are
 * validated/decoded; nothing is executed and no tag/file metadata is modified.
 */
export async function pickLkdClip(): Promise<SkinAsset | null> {
  const result = await getDocumentAsync({
    type: ["application/octet-stream", "application/x-lkd", "*/*"],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled || !result.assets?.length) return null;
  const picked = result.assets[0]!;
  const name = validateSkinName(picked.name ?? "clip.lkd");
  if (!name.toLowerCase().endsWith(".lkd")) {
    throw new Error("Choose a .lkd clip file.");
  }
  const bytes = await readFileBytes(picked.uri, MAX_LKD_INPUT_BYTES);
  const clip = decodeOelClip(bytes);
  const uri = await copyToDocuments(picked.uri, "lkd");
  await saveImportedPointer({ version: 1, kind: "lkd", name, uri });
  return { kind: "lkd", name, clip };
}

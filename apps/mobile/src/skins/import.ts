import AsyncStorage from "@react-native-async-storage/async-storage";
import { Asset } from "expo-asset";
import { getDocumentAsync } from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as FileSystem from "expo-file-system/legacy";
import bundledAssets from "mobile-skin-assets";

import {
  MAX_LKD_INPUT_BYTES,
  decodeOelClip,
} from "../dashboard/frames";
import {
  IMPORTED_SKIN_STORAGE_KEY,
  MAX_SKIN_PACK_DOWNLOAD_BYTES,
  createStockSkinAsset,
  deleteImportedSkinWithPorts,
  importSkinPackBytesWithPorts,
  importSkinPackFromUrlWithPorts,
  loadImportedSkinWithPorts,
  updatePackClipIndexWithPorts,
  type ImportedSkinPackAsset,
  type SkinAsset,
  type SkinPackFsPort,
} from "./pack";
import {
  DEFAULT_BUILT_IN_SKIN,
  loadSkinChoice as loadSkinChoiceFromStorage,
  saveSkinChoice as saveSkinChoiceToStorage,
  type BuiltInSkinId,
  type MobileSkinChoice,
  type SkinChoiceStorage,
} from "./stock";
import {
  MAX_SKIN_IMAGE_BYTES,
  validateSkinImageBytes,
  validateSkinName,
  type SkinImageResult,
} from "./validate";

export {
  DEFAULT_BUILT_IN_SKIN,
  STOCK_SKINS,
  STOCK_SKIN_STORAGE_KEY,
  getStockSkinDescriptor,
  getStockSkinLabel,
  isBuiltInSkinId,
  isMobileSkinChoice,
  parseStoredSkinChoice,
  type BuiltInSkinId,
  type MobileSkinChoice,
  type SkinChoiceStorage,
  type StockSkinDescriptor,
} from "./stock";

export {
  MAX_SKIN_IMAGE_BYTES,
  validateSkinImageBytes,
  validateSkinName,
  type SkinImageMime,
  type SkinImageResult,
} from "./validate";

export {
  IMPORTED_SKIN_STORAGE_KEY,
  MAX_SKIN_MANIFEST_BYTES,
  MAX_SKIN_PACK_DOWNLOAD_BYTES,
  MAX_SKIN_PACK_ENTRIES,
  MAX_SKIN_PACK_UNCOMPRESSED_BYTES,
  SKIN_PACK_DOWNLOAD_TIMEOUT_MS,
  createStockSkinAsset,
  deleteImportedSkinWithPorts,
  downloadSkinPackFromUrl,
  importSkinPackBytesWithPorts,
  importSkinPackFromUrlWithPorts,
  loadImportedSkinWithPorts,
  parseImportedSkinPointer,
  parseSkinPackZip,
  updatePackClipIndexWithPorts,
  validateSkinPackUrl,
  type DownloadSkinPackOptions,
  type ImportedSkinPackAsset,
  type ImportedSkinPointer,
  type ParsedSkinPack,
  type ParsedSkinPackClip,
  type ParsedSkinPackImage,
  type SkinAsset,
  type SkinPackClipAsset,
  type SkinPackFetchLike,
  type SkinPackFetchResponse,
  type SkinPackFsPort,
  type ValidateSkinPackUrlOptions,
} from "./pack";

export async function loadSkinChoice(
  storage: SkinChoiceStorage = AsyncStorage
): Promise<MobileSkinChoice> {
  return loadSkinChoiceFromStorage(storage);
}

export async function saveSkinChoice(
  choice: MobileSkinChoice,
  storage: SkinChoiceStorage = AsyncStorage
): Promise<void> {
  return saveSkinChoiceToStorage(choice, storage);
}

export function getSkinChoiceForAsset(skin: SkinAsset | null): MobileSkinChoice {
  if (!skin) return "svg";
  if (skin.kind === "stock") return skin.id;
  return "custom";
}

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

function trimTrailingSlashes(uri: string): string {
  return String(uri ?? "").replace(/\/+$/, "");
}

function createExpoSkinPackFsPort(): SkinPackFsPort {
  const skinsDir = new Directory(Paths.document, "skins");
  const skinsRootUri = trimTrailingSlashes(skinsDir.uri);

  return {
    skinsRootUri,
    async ensureDir(dirUri) {
      new Directory(dirUri).create({ intermediates: true, idempotent: true });
    },
    async writeFile(fileUri, bytes) {
      const file = new File(fileUri);
      file.create({ intermediates: true, overwrite: true });
      file.write(bytes);
    },
    async readFile(fileUri) {
      return new File(fileUri).bytes();
    },
    async readPrefix(fileUri, length) {
      const base64 = await FileSystem.readAsStringAsync(fileUri, {
        encoding: "base64",
        position: 0,
        length,
      });
      return decodeBase64(base64);
    },
    async getFileSize(fileUri) {
      try {
        const info = new File(fileUri).info();
        if (!info.exists) return null;
        return typeof info.size === "number" ? info.size : null;
      } catch {
        return null;
      }
    },
    async moveDir(fromUri, toUri) {
      const cleanFrom = trimTrailingSlashes(fromUri);
      const cleanTo = trimTrailingSlashes(toUri);
      const fromParent = cleanFrom.slice(0, cleanFrom.lastIndexOf("/"));
      const toParent = cleanTo.slice(0, cleanTo.lastIndexOf("/"));
      const toName = cleanTo.slice(cleanTo.lastIndexOf("/") + 1);
      if (fromParent === toParent && toName) {
        new Directory(cleanFrom).rename(toName);
        return;
      }
      await FileSystem.moveAsync({ from: cleanFrom, to: cleanTo });
    },
    async removeDir(dirUri) {
      try {
        const dir = new Directory(dirUri);
        if (dir.exists) dir.delete();
      } catch {
        await FileSystem.deleteAsync(dirUri, { idempotent: true }).catch(() => {});
      }
    },
    async removeFile(fileUri) {
      try {
        const file = new File(fileUri);
        if (file.exists) file.delete();
      } catch {
        await FileSystem.deleteAsync(fileUri, { idempotent: true }).catch(() => {});
      }
    },
    async exists(uri) {
      try {
        return Paths.info(uri).exists;
      } catch {
        return false;
      }
    },
    async listDir(dirUri) {
      try {
        const dir = new Directory(dirUri);
        if (!dir.exists) return [];
        return dir.list().map((entry) => entry.name);
      } catch {
        return [];
      }
    },
  };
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
  const dir = trimTrailingSlashes(new Directory(Paths.document, "skins").uri);
  new Directory(dir).create({ intermediates: true, idempotent: true });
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

async function saveLegacyPointer(pointer: {
  version: 1;
  kind: "image" | "lkd";
  name: string;
  uri: string;
}): Promise<void> {
  await AsyncStorage.setItem(IMPORTED_SKIN_STORAGE_KEY, JSON.stringify(pointer));
}

/** Load a previously imported user skin or pack after re-validating its bytes. */
export async function loadImportedSkin(): Promise<SkinAsset | null> {
  return loadImportedSkinWithPorts(AsyncStorage, createExpoSkinPackFsPort());
}

export async function clearImportedSkin(): Promise<void> {
  await deleteImportedSkinWithPorts(AsyncStorage, createExpoSkinPackFsPort());
}

export async function deleteImportedSkinPack(): Promise<{
  readonly deleted: boolean;
  readonly fallbackSkin: SkinAsset | null;
}> {
  return deleteImportedSkinWithPorts(AsyncStorage, createExpoSkinPackFsPort());
}

export async function selectBuiltInSkin(
  id: BuiltInSkinId,
  storage: SkinChoiceStorage = AsyncStorage
): Promise<SkinAsset> {
  await saveSkinChoiceToStorage(id, storage);
  return createStockSkinAsset(id);
}

export async function loadSelectedSkin(
  storage: SkinChoiceStorage = AsyncStorage,
  loadCustom: () => Promise<SkinAsset | null> = loadImportedSkin
): Promise<SkinAsset> {
  const choice = await loadSkinChoiceFromStorage(storage);
  if (choice === "custom") {
    const imported = await loadCustom().catch(() => null);
    if (imported) return imported;
    await saveSkinChoiceToStorage(DEFAULT_BUILT_IN_SKIN, storage).catch(() => {});
    return createStockSkinAsset(DEFAULT_BUILT_IN_SKIN);
  }
  return createStockSkinAsset(choice);
}

export async function resetSkinToDefault(
  storage: SkinChoiceStorage = AsyncStorage
): Promise<SkinAsset> {
  await clearImportedSkin();
  await saveSkinChoiceToStorage(DEFAULT_BUILT_IN_SKIN, storage);
  return createStockSkinAsset(DEFAULT_BUILT_IN_SKIN);
}

export async function selectPackClip(
  pack: ImportedSkinPackAsset,
  nextIndex: number
): Promise<ImportedSkinPackAsset> {
  return updatePackClipIndexWithPorts(
    pack,
    nextIndex,
    createExpoSkinPackFsPort()
  );
}

/** Pick and import a local `.zip` or `.carozerra-skin` pack in one step. */
export async function pickSkinPackZip(): Promise<ImportedSkinPackAsset | null> {
  const result = await getDocumentAsync({
    type: [
      "application/zip",
      "application/x-zip-compressed",
      "application/octet-stream",
      "*/*",
    ],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled || !result.assets?.length) return null;
  const picked = result.assets[0]!;
  if (
    typeof picked.size === "number" &&
    picked.size > MAX_SKIN_PACK_DOWNLOAD_BYTES
  ) {
    throw new Error(
      `Skin pack exceeds the ${Math.round(MAX_SKIN_PACK_DOWNLOAD_BYTES / (1024 * 1024))} MiB limit.`
    );
  }
  const bytes = await readFileBytes(picked.uri, MAX_SKIN_PACK_DOWNLOAD_BYTES);
  return importSkinPackBytesWithPorts(bytes, {
    fs: createExpoSkinPackFsPort(),
    storage: AsyncStorage,
    suggestedName: picked.name ?? "skin-pack",
  });
}

/** Download and import a skin pack `.zip` from a validated HTTPS URL. */
export async function importSkinPackFromUrl(
  url: string
): Promise<ImportedSkinPackAsset> {
  return importSkinPackFromUrlWithPorts(url, {
    fs: createExpoSkinPackFsPort(),
    storage: AsyncStorage,
  });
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
  await saveLegacyPointer({ version: 1, kind: "image", name, uri });
  await saveSkinChoice("custom").catch(() => {});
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
  await saveLegacyPointer({ version: 1, kind: "lkd", name, uri });
  await saveSkinChoice("custom").catch(() => {});
  return { kind: "lkd", name, clip };
}

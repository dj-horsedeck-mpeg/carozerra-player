import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  BuildFlavor,
  ItunesDiscoveryResult,
  LocalLibrarySnapshot,
  LyricsPayload,
} from "@carozerra/core";
import type {
  DesktopBuiltInSkinId,
  SavedCustomSkinItem,
} from "../shared/stock-skins.js";

declare const __BUILD_FLAVOR__: "store" | "personal";

export interface PickedClipPayload {
  name: string;
  bytes: Uint8Array;
}

export interface PersonalAssetsInfo {
  skinDataUrl: string | null;
  clipFiles: string[];
}

export interface EnvDefaultsPayload {
  spotifyClientId: string;
  spotifyRedirectUri: string;
  appleMusicDeveloperToken: string;
}

export interface SaveImportedPlaylistPayload {
  id?: string;
  name: string;
  trackIds: string[];
  matchedCount: number;
  missingCount: number;
}

export interface SubsonicFetchPayload {
  ok: boolean;
  status: number;
  body: string;
}

export interface CarozerraDesktopBridge {
  getFlavor(): Promise<BuildFlavor>;
  isSelftest(): Promise<boolean>;
  getEnvDefaults(): Promise<EnvDefaultsPayload>;
  openExternal(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  quit(): Promise<void>;
  moveWindow(dx: number, dy: number): void;
  setDrawerHeight(drawerPx: number): Promise<void>;
  onMenuAction(cb: (action: string) => void): void;
  onSdkDiagnostic(cb: (line: string) => void): void;
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, val: unknown): Promise<void>;
  kvDel(key: string): Promise<void>;
  oauthSpotifyPkce(authUrl: string): Promise<{ code: string; redirectUri: string }>;
  subsonicFetch(
    url: string,
    headers?: Record<string, string>,
    timeoutMs?: number
  ): Promise<SubsonicFetchPayload>;
  localList(): Promise<LocalLibrarySnapshot>;
  localRescan(): Promise<LocalLibrarySnapshot>;
  localDetectItunes(): Promise<ItunesDiscoveryResult>;
  localPickItunesXml(): Promise<LocalLibrarySnapshot>;
  localPickFolder(): Promise<LocalLibrarySnapshot>;
  localPickFiles(): Promise<LocalLibrarySnapshot>;
  localAddPaths(paths: string[]): Promise<LocalLibrarySnapshot>;
  localRemoveFolder(dir: string): Promise<LocalLibrarySnapshot>;
  localSaveImportedPlaylist(payload: SaveImportedPlaylistPayload): Promise<LocalLibrarySnapshot>;
  localDeleteImportedPlaylist(playlistId: string): Promise<LocalLibrarySnapshot>;
  localLyrics(trackId: string): Promise<LyricsPayload | null>;
  clipsListCustom(): Promise<PickedClipPayload[]>;
  clipsPickFiles(): Promise<PickedClipPayload[]>;
  clipsPickFolder(): Promise<PickedClipPayload[]>;
  clipsSaveDropped(items: Array<{ name: string; bytes: Uint8Array }>): Promise<PickedClipPayload[]>;
  skinPickCustom(): Promise<string | null>;
  skinsListCustom(): Promise<SavedCustomSkinItem[]>;
  skinsImport(): Promise<{
    skin: SavedCustomSkinItem | null;
    clips: PickedClipPayload[];
  } | null>;
  skinsSaveCustom(dataUrl: string, label?: string): Promise<SavedCustomSkinItem>;
  skinsDeleteCustom(id: string): Promise<{
    deleted: boolean;
    nextSelection: DesktopBuiltInSkinId | null;
  }>;
  pickSkinAndClipsFolder(): Promise<{
    folderPath: string | null;
    skinDataUrl: string | null;
    clips: PickedClipPayload[];
  }>;
  downloadPioneerPack(): Promise<{
    skinDataUrl: string | null;
    clips: PickedClipPayload[];
  }>;
  getFilePath(file: File): string;
  spwCall?: (fn: string, args?: unknown[]) => Promise<unknown>;
  ytmCall?: (fn: string, args?: unknown[]) => Promise<unknown>;
  personalAssetsInfo?: () => Promise<PersonalAssetsInfo>;
  personalReadClip?: (filename: string) => Promise<Uint8Array | null>;
}

const bridge: CarozerraDesktopBridge = {
  getFlavor: () => ipcRenderer.invoke("app:flavor"),
  isSelftest: () => ipcRenderer.invoke("app:is-selftest"),
  getEnvDefaults: () => ipcRenderer.invoke("app:env-defaults"),
  openExternal: (url) => ipcRenderer.invoke("app:open-external", url),
  copyText: (text) => ipcRenderer.invoke("app:copy-text", text),
  quit: () => ipcRenderer.invoke("app:quit"),
  moveWindow: (dx, dy) => ipcRenderer.send("window:move", dx, dy),
  setDrawerHeight: (px) => ipcRenderer.invoke("window:set-drawer-height", px),
  onMenuAction: (cb) => {
    ipcRenderer.on("app:menu-action", (_ev, action: string) => cb(action));
  },
  onSdkDiagnostic: (cb) => {
    ipcRenderer.on("app:sdk-diagnostic", (_ev, line: string) => cb(line));
  },
  kvGet: (k) => ipcRenderer.invoke("kv:get", k),
  kvSet: (k, v) => ipcRenderer.invoke("kv:set", k, v),
  kvDel: (k) => ipcRenderer.invoke("kv:del", k),
  oauthSpotifyPkce: (url) => ipcRenderer.invoke("oauth:spotify-pkce", url),
  subsonicFetch: (url, headers, timeoutMs) =>
    ipcRenderer.invoke("subsonic:fetch", { url, headers, timeoutMs }),
  localList: () => ipcRenderer.invoke("local:list"),
  localRescan: () => ipcRenderer.invoke("local:rescan"),
  localDetectItunes: () => ipcRenderer.invoke("local:detect-itunes"),
  localPickItunesXml: () => ipcRenderer.invoke("local:pick-itunes-xml"),
  localPickFolder: () => ipcRenderer.invoke("local:pick-folder"),
  localPickFiles: () => ipcRenderer.invoke("local:pick-files"),
  localAddPaths: (paths) => ipcRenderer.invoke("local:add-paths", paths),
  localRemoveFolder: (dir) => ipcRenderer.invoke("local:remove-folder", dir),
  localSaveImportedPlaylist: (payload) =>
    ipcRenderer.invoke("local:save-imported-playlist", payload),
  localDeleteImportedPlaylist: (id) =>
    ipcRenderer.invoke("local:delete-imported-playlist", id),
  localLyrics: (trackId) => ipcRenderer.invoke("local:lyrics", trackId),
  clipsListCustom: () => ipcRenderer.invoke("clips:list-custom"),
  clipsPickFiles: () => ipcRenderer.invoke("clips:pick-files"),
  clipsPickFolder: () => ipcRenderer.invoke("clips:pick-folder"),
  clipsSaveDropped: (items) => ipcRenderer.invoke("clips:save-dropped", items),
  skinPickCustom: () => ipcRenderer.invoke("skin:pick-custom"),
  skinsListCustom: () => ipcRenderer.invoke("skins:list-custom"),
  skinsImport: () => ipcRenderer.invoke("skins:import"),
  skinsSaveCustom: (dataUrl: string, label?: string) =>
    ipcRenderer.invoke("skins:save-custom", { dataUrl, label }),
  skinsDeleteCustom: (id: string) =>
    ipcRenderer.invoke("skins:delete-custom", id),
  pickSkinAndClipsFolder: () => ipcRenderer.invoke("skin-and-clips:pick-folder"),
  downloadPioneerPack: () => ipcRenderer.invoke("skin-and-clips:download-pack"),
  getFilePath: (file) => webUtils.getPathForFile(file),
};

if (__BUILD_FLAVOR__ === "personal") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { attachPersonalPreload } = require("./personal/attach-personal.js") as typeof import("./personal/attach-personal.js");
  attachPersonalPreload(bridge);
}

contextBridge.exposeInMainWorld("carozerraDesktop", bridge);

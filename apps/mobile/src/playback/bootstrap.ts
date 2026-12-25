import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import * as Crypto from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  ProviderRegistry,
  QueueEngine,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  excludeDirectoryFromBackup,
  isBackupExclusionAvailable,
} from "../../modules/backup-exclusion/index";
import {
  MobileLibraryCatalog,
  type AlbumSection,
} from "../library/catalog";
import {
  MobileLocalLibrary,
  type LocalFilePort,
  type StoredLocalTrack,
} from "../library/local";
import {
  OfflineFileStore,
  expectedIdentityFromTrack,
  type DownloadTaskHandle,
  type OfflineFsPort,
} from "../offline/files";
import { OfflineQueue, type OfflineQueueRecord } from "../offline/queue";
import {
  loadServerProfile,
  saveServerProfile,
  clearServerProfile,
  getLogoutRevision,
  createSecureStorePort,
  saveLanPin,
  SecureStoreUnavailableError,
  type AsyncStoragePort,
  type SecureStorePort,
} from "../server/persistence";
import {
  buildServerProfile,
  type ServerFormInput,
  type ServerProfile,
  type StreamBitrate,
} from "../server/profile";
import {
  connectMobileServer,
  createSafeFetch,
  describeMobileServerError,
  testServerConnection,
  type MobileServerSession,
  type MobileCryptoPort,
} from "../server/subsonic";
import {
  PlaybackController,
  type BrowseItem,
  type PlaybackCatalogPort,
} from "./controller";
import { createAsyncPlaybackPersistence } from "./persistence";
import { createExpoAudioPort, type ExpoAudioPort } from "./expoAudio";
import {
  registerResolverProviders,
  type PlaybackSource,
} from "./queueAdapter";

const MAX_CACHED_TRACKS = 1500;
const IOS_INCOMPATIBLE = new Set(["ogg", "opus", "wma", "ape", "wv", "dsf"]);

export type ConnectionStatus =
  | "local-only"
  | "connecting"
  | "connected"
  | "error";

export interface MobileRuntimeSnapshot {
  readonly initialized: boolean;
  readonly busy: boolean;
  readonly connection: ConnectionStatus;
  readonly message: string | null;
  readonly serverId: string | null;
  readonly serverUrl: string | null;
  readonly serverLabel: string | null;
  readonly canSaveDownloads: boolean;
  readonly offline: readonly OfflineQueueRecord[];
  readonly localRevision: number;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

function hostLabel(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(String(url ?? ""));
  return match?.[1] ?? String(url ?? "");
}

function decodeBase64(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(
    Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
  );
  const lookup = new Int16Array(128).fill(-1);
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) {
    lookup[alphabet.charCodeAt(i)] = i;
  }
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code === 61) break; // '='
    const value = code < 128 ? lookup[code]! : -1;
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (offset < out.length) out[offset++] = (buffer >> bits) & 0xff;
    }
  }
  return offset === out.length ? out : out.slice(0, offset);
}

function createLegacyOfflineFsPort(platform: "ios" | "android" | "other"): OfflineFsPort {
  return {
    async listCacheFiles(root) {
      const files = [];
      for (const folder of await FileSystem.readDirectoryAsync(root)) {
        if (!folder.startsWith("server-")) continue;
        const dir = `${root}/${folder}`;
        for (const name of await FileSystem.readDirectoryAsync(dir)) {
          if (name.endsWith(".part")) continue;
          const uri = `${dir}/${name}`;
          const info = await FileSystem.getInfoAsync(uri);
          if (info.exists && !info.isDirectory) {
            files.push({ uri, size: info.size, modified: info.modificationTime * 1000 });
          }
        }
      }
      return files;
    },
    downloadResumable(options): DownloadTaskHandle {
      let cancelled = false;
      const resumable = FileSystem.createDownloadResumable(
        options.url,
        options.fileUri,
        {
          ...(options.headers ? { headers: options.headers } : {}),
          sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
        },
        (progress) => {
          if (cancelled) return;
          options.onProgress?.({
            bytes: Math.max(0, progress.totalBytesWritten),
            expectedBytes:
              progress.totalBytesExpectedToWrite > 0
                ? progress.totalBytesExpectedToWrite
                : 0,
          });
        }
      );
      const result = resumable
        .downloadAsync()
        .then((res) => {
          if (!res || cancelled) return undefined;
          return {
            status: res.status,
            ...(res.md5 ? { md5: res.md5 } : {}),
          };
        });
      return {
        result,
        cancel: () => {
          cancelled = true;
          void resumable.cancelAsync().catch(() => {});
        },
      };
    },
    async getInfo(uri) {
      try {
        const info = await FileSystem.getInfoAsync(uri);
        if (!info.exists) return { exists: false, size: 0 };
        const size =
          "size" in info && typeof info.size === "number" ? info.size : 0;
        return { exists: true, size };
      } catch {
        return { exists: false, size: 0 };
      }
    },
    async readPrefix(uri, length) {
      const base64 = await FileSystem.readAsStringAsync(uri, {
        encoding: "base64",
        position: 0,
        length,
      });
      return decodeBase64(base64);
    },
    async move(fromUri, toUri) {
      await FileSystem.moveAsync({ from: fromUri, to: toUri });
    },
    async remove(uri) {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    },
    async makeDirectory(uri) {
      await FileSystem.makeDirectoryAsync(uri, { intermediates: true });
    },
    async ensureBackupExcluded(dirUri) {
      if (platform !== "ios") return;
      await excludeDirectoryFromBackup(dirUri);
    },
  };
}

/**
 * Single app runtime bootstrapped once outside React. Owns the one native
 * audio player, the playback controller, server session, unified catalog,
 * local imported audio and the foreground offline queue.
 */
export class MobileRuntime {
  readonly controller: PlaybackController;
  readonly catalog: MobileLibraryCatalog;
  readonly localLibrary: MobileLocalLibrary;
  readonly offlineQueue: OfflineQueue;

  private readonly storage: AsyncStoragePort;
  private readonly secure: SecureStorePort;
  private readonly platform: "ios" | "android" | "other";
  private readonly audio: ExpoAudioPort;
  private readonly localProvider: ReturnType<MobileLocalLibrary["createProvider"]>;
  private readonly offlineFiles: OfflineFileStore;
  private readonly trackCache = new Map<string, UnifiedTrack>();
  private session: MobileServerSession | null = null;
  private connectPromise: Promise<void> | null = null;
  private profileReady: Promise<void> = Promise.resolve();
  private keychainLocked = false;
  private lastPlaybackError: string | null = null;
  private artworkOccurrence: string | null = null;
  private artworkTask: FileSystem.DownloadResumable | null = null;
  private artworkFile: string | null = null;
  private readonly unsubscribeNetwork: () => void;
  private initPromise: Promise<void> | null = null;
  private localRevision = 0;
  private readonly listeners = new Set<() => void>();
  private state: MobileRuntimeSnapshot;
  private readonly canSaveDownloads: boolean;

  constructor() {
    this.platform =
      Platform.OS === "ios"
        ? "ios"
        : Platform.OS === "android"
          ? "android"
          : "other";
    this.storage = {
      getItem: (key) => AsyncStorage.getItem(key),
      setItem: (key, value) => AsyncStorage.setItem(key, value),
      removeItem: (key) => AsyncStorage.removeItem(key),
    };
    this.secure = createSecureStorePort(SecureStore);
    this.canSaveDownloads =
      this.platform !== "ios" || isBackupExclusionAvailable();

    const documentRoot = FileSystem.documentDirectory;
    const cacheRoot = FileSystem.cacheDirectory;
    if (!documentRoot || !cacheRoot) {
      throw new Error("App file storage is unavailable on this device.");
    }
    const documentBase = documentRoot.replace(/\/+$/, "");
    const cacheBase = cacheRoot.replace(/\/+$/, "");

    const localFiles: LocalFilePort = {
      async pickAudio() {
        const result = await getDocumentAsync({
          type: "audio/*",
          copyToCacheDirectory: true,
          multiple: false,
        });
        if (result.canceled || !result.assets?.length) return null;
        const asset = result.assets[0]!;
        return {
          uri: asset.uri,
          name: asset.name ?? null,
          mimeType: asset.mimeType ?? null,
          size: typeof asset.size === "number" ? asset.size : null,
        };
      },
      async copyToAppStorage(sourceUri, relativePath) {
        const target = `${documentBase}/${relativePath}`;
        const parent = target.slice(0, target.lastIndexOf("/"));
        await FileSystem.makeDirectoryAsync(parent, { intermediates: true });
        await FileSystem.copyAsync({ from: sourceUri, to: target });
      },
      resolveUri(relativePath) {
        return `${documentBase}/${relativePath}`;
      },
      async deleteFile(relativePath) {
        await FileSystem.deleteAsync(`${documentBase}/${relativePath}`, {
          idempotent: true,
        });
      },
    };

    this.localLibrary = new MobileLocalLibrary({
      storage: this.storage,
      files: localFiles,
      idFactory: () => `loc-${Crypto.randomUUID()}`,
    });
    this.localProvider = this.localLibrary.createProvider();
    this.catalog = new MobileLibraryCatalog({ local: this.localProvider });

    const fsPort = createLegacyOfflineFsPort(this.platform);
    this.offlineFiles = new OfflineFileStore({
      fs: fsPort,
      documentRoot: documentBase,
      cacheRoot: cacheBase,
      platform: this.platform,
    });

    this.audio = createExpoAudioPort();
    const playbackPersistence = createAsyncPlaybackPersistence(this.storage);

    const registry = new ProviderRegistry("store");
    registerResolverProviders(registry, (track) => this.resolveSource(track));
    const queueEngine = new QueueEngine(registry, Math.random);
    const catalogPort: PlaybackCatalogPort = {
      browse: (parentId, offset, limit) =>
        this.browseCatalog(parentId, offset, limit),
      search: (query) => this.searchCatalog(query),
    };

    this.controller = new PlaybackController({
      queueEngine,
      audio: this.audio,
      resolveSource: (track) => this.resolveSource(track),
      catalog: catalogPort,
      random: Math.random,
      persistence: playbackPersistence,
      onPrepare: (source, track) => this.handleLookahead(source, track),
    });

    this.offlineQueue = new OfflineQueue({
      storage: this.storage,
      files: this.offlineFiles,
      resolveRequest: (job) => this.resolveOfflineRequest(job),
    });

    this.state = {
      initialized: false,
      busy: false,
      connection: "local-only",
      message: null,
      serverId: null,
      serverUrl: null,
      serverLabel: null,
      canSaveDownloads: this.canSaveDownloads,
      offline: [],
      localRevision: 0,
    };
    this.offlineQueue.subscribe((records) => {
      this.update({ offline: records });
    });
    this.unsubscribeNetwork = NetInfo.addEventListener((state) => {
      this.session?.invalidateBase();
      if (state.type !== "wifi" || !state.isConnected || state.details?.isConnectionExpensive !== false) {
        this.offlineQueue.cancelPrefetches();
      }
    });
    this.controller.subscribe(() => {
      const { error, current, buffering } = this.controller.getSnapshot();
      if (!buffering && (current?.id ?? null) !== this.artworkOccurrence) {
        this.artworkOccurrence = current?.id ?? null;
        this.clearArtwork();
        if (current && this.session && current.track.source === "subsonic") {
          void this.loadArtwork(this.session, current.id, current.track).catch(() => {});
        }
      }
      if (error && error !== this.lastPlaybackError) this.session?.invalidateBase();
      this.lastPlaybackError = error;
    });
  }

  private clearArtwork() {
    void this.artworkTask?.cancelAsync().catch(() => {});
    this.artworkTask = null;
    if (this.artworkFile) void FileSystem.deleteAsync(this.artworkFile, { idempotent: true }).catch(() => {});
    this.artworkFile = null;
  }

  private async loadArtwork(session: MobileServerSession, occurrence: string, track: UnifiedTrack) {
    const id = track.playbackRef.coverArtId ?? track.playbackRef.subsonicId;
    if (!id || !FileSystem.cacheDirectory) return;
    const url = await session.source.getCoverArtUrl(String(id), 300);
    const current = () => this.session === session && this.controller.getSnapshot().currentId === occurrence;
    if (!current()) return;
    const file = `${FileSystem.cacheDirectory}cover-${Crypto.randomUUID()}.jpg`;
    const task = FileSystem.createDownloadResumable(url, file, { sessionType: FileSystem.FileSystemSessionType.FOREGROUND });
    this.artworkTask = task;
    try {
      const result = await task.downloadAsync();
      if (result?.status !== 200 || !current() || this.artworkTask !== task) return;
      this.artworkFile = file;
      this.controller.updateArtwork(occurrence, file);
    } finally {
      if (this.artworkTask === task) this.artworkTask = null;
      if (this.artworkFile !== file) await FileSystem.deleteAsync(file, { idempotent: true });
    }
  }

  getState = (): MobileRuntimeSnapshot => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribePlayback = (listener: () => void): (() => void) =>
    this.controller.subscribe(listener);

  getPlaybackSnapshot = () => this.controller.getSnapshot();

  private update(patch: Partial<MobileRuntimeSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // A screen listener error must not stop runtime state updates.
      }
    }
  }

  private persistenceDeps() {
    return { storage: this.storage, secure: this.secure };
  }

  private serverDeps() {
    const crypto: MobileCryptoPort = {
      getRandomBytes: (byteCount) => Crypto.getRandomBytes(byteCount),
    };
    return {
      fetch: createSafeFetch(),
      crypto,
      platform: this.platform,
    };
  }

  /** Validate and start the single runtime exactly once. */
  init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.runInit();
    return this.initPromise;
  }

  private async runInit(): Promise<void> {
    this.update({ connection: "connecting", message: "Starting Carozerra…" });
    try {
      await this.audio.configure();
    } catch {
      // Audio configuration errors surface at play time.
    }
    try {
      await this.localProvider.refresh(false);
    } catch {
      // Local library remains empty until the user imports audio.
    }
    this.startConnect();
    await this.offlineQueue.start().catch(() => {});
    // Restore alongside the network connect; only stream URLs wait for it.
    const restored = this.controller
      .restore((trackId) => this.lookupTrack(trackId))
      .catch(() => false);
    this.update({ initialized: true, busy: false });
    await Promise.all([this.connectPromise, restored]);
    this.rememberTracks(
      this.controller.getSnapshot().entries.map((entry) => entry.track)
    );
  }

  private startConnect(): void {
    let ready!: () => void;
    this.profileReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    this.connectPromise = this.restoreSavedServer(ready).finally(ready);
  }

  /** Call when the app returns to the foreground; the network may have changed. */
  handleAppActive(): void {
    this.session?.invalidateBase();
    if (this.keychainLocked && !this.state.busy) this.startConnect();
  }

  /** Flush the playback position before the OS may suspend the app. */
  handleAppBackground(): void {
    void this.controller.persistNow();
  }

  private async restoreSavedServer(profileLoaded: () => void): Promise<void> {
    const revision = getLogoutRevision();
    let profile: ServerProfile | null = null;
    this.keychainLocked = false;
    try {
      profile = await loadServerProfile(this.persistenceDeps());
    } catch (err) {
      if (revision !== getLogoutRevision()) return;
      if (err instanceof SecureStoreUnavailableError) {
        this.keychainLocked = true;
        this.update({
          connection: "error",
          message: err.message,
          serverId: err.pointer.id,
          serverUrl: err.pointer.url,
          serverLabel: hostLabel(err.pointer.url),
        });
        return;
      }
    }
    if (revision !== getLogoutRevision()) return;
    if (!profile) {
      this.update({
        connection: "local-only",
        message: "Local files only. Connect to an OpenSubsonic server in Settings.",
      });
      return;
    }
    const label = hostLabel(profile.pointer.url);
    this.update({
      connection: "connecting",
      message: `Connecting to ${label}…`,
      serverId: profile.pointer.id,
      serverUrl: profile.pointer.url,
      serverLabel: label,
    });
    profileLoaded();
    try {
      const session = await connectMobileServer(profile, this.serverDeps());
      if (revision !== getLogoutRevision()) return session.dispose();
      await saveLanPin(this.storage, session.pointer).catch(() => {});
      if (revision !== getLogoutRevision()) return session.dispose();
      this.session = session;
      this.catalog.setSubsonicSource(session.source);
      this.catalog.invalidate();
      this.controller.notifySourceChanged();
      this.update({
        connection: "connected",
        message: `${session.identity.openSubsonic ? "OpenSubsonic" : "Subsonic"} ${
          session.identity.version
        } on ${hostLabel(session.source.getBaseUrl())}`,
      });
    } catch (err) {
      if (revision !== getLogoutRevision()) return;
      this.session = null;
      this.catalog.setSubsonicSource(null);
      this.catalog.invalidate();
      this.update({
        connection: "error",
        message: `Local files only. Could not reconnect to ${label}: ${describeMobileServerError(
          err
        )}`,
      });
    }
  }

  private rememberTracks(tracks: readonly UnifiedTrack[]): void {
    for (const track of tracks) {
      if (!track || typeof track.id !== "string") continue;
      this.trackCache.delete(track.id);
      this.trackCache.set(track.id, track);
      if (this.trackCache.size > MAX_CACHED_TRACKS) {
        const oldest = this.trackCache.keys().next().value;
        if (typeof oldest === "string") this.trackCache.delete(oldest);
      }
    }
  }

  private async lookupTrack(trackId: string): Promise<UnifiedTrack | null> {
    const cached = this.trackCache.get(trackId);
    if (cached) return cached;
    if (trackId.startsWith("file:")) {
      try {
        const page = await this.localProvider.getPlaylistTracks("local:all");
        const found = page.items.find((track) => track.id === trackId);
        if (found) this.rememberTracks([found]);
        return found ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }

  private async resolveSource(track: UnifiedTrack): Promise<PlaybackSource> {
    if (track.source === "local") {
      const streamUrl = String(track.playbackRef.streamUrl ?? "");
      if (
        !streamUrl ||
        !/^(file|content|ph|assets-library|asset):/i.test(streamUrl)
      ) {
        throw new Error("Local audio file is no longer available.");
      }
      return { uri: streamUrl };
    }
    if (track.source === "subsonic") {
      await this.profileReady;
      const serverId = this.session?.pointer.id ?? this.state.serverId;
      if (serverId) {
        const quality = this.session?.pointer.bitrate ?? "original";
        const offline = await this.offlineQueue
          .resolveOfflineUri(serverId, track.id, this.expectedDownloadFormat(track, quality), quality)
          .catch(() => null);
        if (offline) return { uri: offline.uri };
      }
      if (!this.session) await this.connectPromise;
      if (!this.session) {
        throw new Error(
          "Connect to your music server or save this track for offline use."
        );
      }
      const req = await this.session.resolveFreshStream(track);
      return {
        uri: req.url,
        ...(req.headers ? { headers: req.headers } : {}),
      };
    }
    throw new Error("This music source is not available on mobile.");
  }

  private expectedDownloadFormat(
    track: UnifiedTrack,
    quality: StreamBitrate
  ): string | undefined {
    if (quality !== "original") return "mp3";
    const ext = String(track.playbackRef.suffix ?? track.format ?? "")
      .toLowerCase()
      .replace(/^\./, "")
      .split("/")
      .pop();
    if (this.platform === "ios" && ext && IOS_INCOMPATIBLE.has(ext)) {
      return "mp3";
    }
    return ext || undefined;
  }

  private async handleLookahead(source: PlaybackSource, track: UnifiedTrack): Promise<void> {
    const session = this.session;
    if (!session || track.source !== "subsonic") return;
    if (/^(file|content|ph|assets-library|asset):/i.test(source.uri)) return;
    if (!/^https?:\/\//i.test(source.uri)) return;
    const state = await NetInfo.fetch().catch(() => null);
    if (session !== this.session || state?.type !== "wifi" || !state.isConnected ||
        state.details?.isConnectionExpensive !== false) return;
    void this.offlineQueue
      .prefetchCache({
        quality: session.pointer.bitrate,
        serverId: session.pointer.id,
        trackId: track.id,
        request: { url: source.uri, ...(source.headers ? { headers: source.headers } : {}) },
        expectedFormat: this.expectedDownloadFormat(
          track,
          session.pointer.bitrate
        ),
        identity: expectedIdentityFromTrack(track),
      })
      .catch(() => {});
  }

  private async resolveOfflineRequest(job: {
    serverId: string;
    trackId: string;
    quality: StreamBitrate;
  }) {
    if (this.connectPromise) {
      await this.connectPromise.catch(() => {});
    }
    const session = this.session;
    if (!session || session.pointer.id !== job.serverId) {
      throw new Error(
        "Connect to your music server before downloading this track."
      );
    }
    const track = this.trackCache.get(job.trackId);
    if (!track) {
      throw new Error(
        "Track details are no longer available. Open the library and try again."
      );
    }
    const request = await session.resolveFreshStream(track, job.quality);
    return {
      request: {
        url: request.url,
        ...(request.headers ? { headers: request.headers } : {}),
      },
      expectedFormat: this.expectedDownloadFormat(track, job.quality),
      identity: expectedIdentityFromTrack(track),
    };
  }

  private localOnlyArtwork(raw: string | null | undefined): string | undefined {
    const value = String(raw ?? "").trim();
    if (!value) return undefined;
    if (/^(file|content|ph|assets-library|asset):/i.test(value)) return value;
    return undefined;
  }

  private async browseCatalog(
    parentId: string,
    offset: number,
    limit: number
  ): Promise<readonly BrowseItem[]> {
    const cursor = String(Math.max(0, Math.floor(offset) || 0));
    if (!parentId || parentId === "root") {
      return [
        { id: "playlists", title: "Playlists", subtitle: "Server and local collections", playable: false },
        { id: "albums", title: "Albums", subtitle: "Newest albums", playable: false },
        { id: "local", title: "Local files", subtitle: "Imported on this device", playable: false },
      ];
    }
    if (parentId === "playlists") {
      const page = await this.catalog.listPlaylistsPage(cursor, limit);
      return page.items.map((playlist) => ({
        id: `collection:${playlist.id}`,
        title: playlist.name,
        subtitle: playlist.subtitle ?? `${playlist.trackCount} songs`,
        playable: false,
        ...(this.localOnlyArtwork(playlist.artworkUrl)
          ? { artworkUri: this.localOnlyArtwork(playlist.artworkUrl) }
          : {}),
      }));
    }
    if (parentId === "albums") {
      const page = await this.catalog.listAlbumCollectionsPage(
        "newest",
        cursor,
        limit
      );
      return page.items.map((album) => ({
        id: `collection:${album.id}`,
        title: album.name,
        subtitle: album.subtitle ?? `${album.trackCount} songs`,
        playable: false,
      }));
    }
    if (parentId === "local") {
      const page = await this.catalog.listPlaylistsPage(cursor, limit);
      return page.items
        .filter((playlist) => playlist.source === "local")
        .map((playlist) => ({
          id: `collection:${playlist.id}`,
          title: playlist.name,
          subtitle: playlist.subtitle ?? `${playlist.trackCount} songs`,
          playable: false,
        }));
    }
    if (parentId.startsWith("collection:")) {
      const page = await this.catalog.getCollectionTracks(
        parentId.slice("collection:".length),
        cursor,
        limit
      );
      this.rememberTracks(page.items);
      return page.items.map((track) => ({
        id: `track:${track.id}`,
        title: track.title,
        subtitle: track.artists.join(", "),
        playable: track.playable,
        ...(this.localOnlyArtwork(track.artworkUrl)
          ? { artworkUri: this.localOnlyArtwork(track.artworkUrl) }
          : {}),
      }));
    }
    return [];
  }

  private async searchCatalog(query: string): Promise<readonly BrowseItem[]> {
    const result = await this.catalog.search(query, undefined, null, 50);
    this.rememberTracks(result.tracks.items);
    const tracks: BrowseItem[] = result.tracks.items.map((track) => ({
      id: `track:${track.id}`,
      title: track.title,
      subtitle: track.artists.join(", "),
      playable: track.playable,
      ...(this.localOnlyArtwork(track.artworkUrl)
        ? { artworkUri: this.localOnlyArtwork(track.artworkUrl) }
        : {}),
    }));
    const playlists: BrowseItem[] = result.playlists.items.map((playlist) => ({
      id: `collection:${playlist.id}`,
      title: playlist.name,
      subtitle: playlist.subtitle ?? `${playlist.trackCount} songs`,
      playable: false,
    }));
    return [...tracks, ...playlists];
  }

  // ---- Screens-facing operations -----------------------------------------

  listPlaylistsPage(cursor: string | null = null, limit = 50) {
    return this.catalog.listPlaylistsPage(cursor, limit);
  }

  listAlbumCollectionsPage(
    section: AlbumSection = "newest",
    cursor: string | null = null,
    limit = 25
  ) {
    return this.catalog.listAlbumCollectionsPage(section, cursor, limit);
  }

  async getCollectionTracks(
    collectionId: string,
    cursor: string | null = null,
    limit = 500
  ) {
    const page = await this.catalog.getCollectionTracks(
      collectionId,
      cursor,
      limit
    );
    this.rememberTracks(page.items);
    return page;
  }

  async searchLibrary(
    query: string,
    types?: Array<"track" | "album" | "artist" | "playlist">,
    cursor: string | null = null,
    limit = 50
  ) {
    const result = await this.catalog.search(query, types, cursor, limit);
    this.rememberTracks(result.tracks.items);
    return result;
  }

  rememberTrackList(tracks: readonly UnifiedTrack[]): void {
    this.rememberTracks(tracks);
  }

  async queueAndPlay(
    tracks: readonly UnifiedTrack[],
    start = 0
  ): Promise<void> {
    this.rememberTracks(tracks);
    await this.controller.dispatch({ type: "queue", tracks, start });
  }

  async testConnection(input: ServerFormInput): Promise<ConnectionTestResult> {
    try {
      const profile = buildServerProfile(input);
      const result = await testServerConnection(profile, this.serverDeps());
      return { ok: result.ok, message: result.message };
    } catch (err) {
      return { ok: false, message: describeMobileServerError(err) };
    }
  }

  async connect(input: ServerFormInput): Promise<ServerProfile> {
    if (this.state.busy) {
      throw new Error("Another server operation is already in progress.");
    }
    this.update({ busy: true });
    try {
      const profile = buildServerProfile(input);
      const session = await connectMobileServer(profile, this.serverDeps(), {
        confirming: true,
      });
      await saveServerProfile(this.persistenceDeps(), {
        ...profile,
        pointer: session.pointer,
      });
      this.keychainLocked = false;
      this.offlineQueue.cancelPrefetches();
      this.session?.dispose();
      const previousId = this.state.serverId;
      if (previousId && previousId !== profile.pointer.id) {
        await this.offlineQueue.purgeServer(previousId).catch(() => {});
      }
      this.session = session;
      this.catalog.setSubsonicSource(session.source);
      this.catalog.invalidate();
      this.controller.notifySourceChanged();
      this.update({
        busy: false,
        connection: "connected",
        message: `${session.identity.openSubsonic ? "OpenSubsonic" : "Subsonic"} ${
          session.identity.version
        } on ${hostLabel(session.source.getBaseUrl())}`,
        serverId: profile.pointer.id,
        serverUrl: profile.pointer.url,
        serverLabel: hostLabel(profile.pointer.url),
      });
      return profile;
    } catch (err) {
      const message = describeMobileServerError(err);
      this.update({ busy: false, message });
      throw new Error(message);
    }
  }

  async disconnect(): Promise<void> {
    if (this.state.busy) throw new Error("Another server operation is already in progress.");
    this.update({ busy: true });
    const oldId = this.session?.pointer.id ?? this.state.serverId;
    try {
      await clearServerProfile(this.persistenceDeps(), oldId);
      this.clearArtwork();
      this.session?.dispose();
      this.session = null;
      if (oldId) await this.offlineQueue.purgeServer(oldId).catch(() => {});
      this.keychainLocked = false;
      this.catalog.setSubsonicSource(null);
      this.catalog.invalidate();
      this.controller.notifySourceChanged();
      await this.controller.dispatch({ type: "stop" });
      await this.controller.dispatch({ type: "queue", tracks: [], start: 0 });
      this.update({
        busy: false,
        connection: "local-only",
        message: "Disconnected. Local files remain available.",
        serverId: null,
        serverUrl: null,
        serverLabel: null,
      });
    } catch (err) {
      this.update({ busy: false });
      throw new Error(describeMobileServerError(err));
    }
  }

  listStoredLocalTracks(): Promise<readonly StoredLocalTrack[]> {
    return this.localLibrary.listTracks();
  }

  async importLocalTrack(): Promise<StoredLocalTrack | null> {
    const imported = await this.localLibrary.importPicked();
    if (imported) {
      await this.localProvider.refresh(true).catch(() => {});
      this.localRevision += 1;
      this.update({ localRevision: this.localRevision });
    }
    return imported;
  }

  async removeLocalTrack(id: string): Promise<boolean> {
    const removed = await this.localLibrary.remove(id);
    if (removed) {
      await this.localProvider.refresh(true).catch(() => {});
      this.localRevision += 1;
      this.update({ localRevision: this.localRevision });
    }
    return removed;
  }

  async getLocalTracksPage(cursor: string | null = null, limit = 50) {
    const page = await this.catalog.getCollectionTracks(
      "local:all",
      cursor,
      limit
    );
    this.rememberTracks(page.items);
    return page;
  }

  async enqueueDownload(
    track: UnifiedTrack,
    quality?: StreamBitrate
  ): Promise<OfflineQueueRecord> {
    if (!this.canSaveDownloads) {
      throw new Error(
        Platform.OS === "ios"
          ? "Saved downloads need the Carozerra development build (iCloud backup exclusion module is unavailable here)."
          : "Saved downloads are unavailable on this device."
      );
    }
    const session = this.session;
    if (!session) {
      throw new Error("Connect to your music server before saving downloads.");
    }
    if (track.source !== "subsonic") {
      throw new Error("Only server tracks need a saved download.");
    }
    this.rememberTracks([track]);
    return this.offlineQueue.enqueue({
      serverId: session.pointer.id,
      trackId: track.id,
      quality: quality ?? session.pointer.bitrate,
    });
  }

  retryDownload(record: OfflineQueueRecord): Promise<boolean> {
    return this.offlineQueue.retry(record.serverId, record.trackId);
  }

  cancelDownload(record: OfflineQueueRecord): Promise<boolean> {
    return this.offlineQueue.cancel(record.serverId, record.trackId);
  }

  deleteDownload(record: OfflineQueueRecord): Promise<boolean> {
    return this.offlineQueue.delete(record.serverId, record.trackId);
  }

  async dispose(): Promise<void> {
    this.unsubscribeNetwork();
    this.clearArtwork();
    this.session?.dispose();
    this.session = null;
    await this.controller.dispose();
    await this.offlineQueue.dispose();
  }
}

let runtimeInstance: MobileRuntime | null = null;

/** Bootstrap once outside React; screens/hooks read this single instance. */
export function getMobileRuntime(): MobileRuntime {
  if (!runtimeInstance) runtimeInstance = new MobileRuntime();
  return runtimeInstance;
}

/** Bind runtime connection/status state to React via useSyncExternalStore. */
export function useMobileRuntimeState(
  runtime: MobileRuntime
): MobileRuntimeSnapshot {
  return useSyncExternalStore(
    runtime.subscribe,
    runtime.getState,
    runtime.getState
  );
}

/** Bind the single playback snapshot to portrait/dashboard consumers. */
export function usePlaybackSnapshot(
  runtime: MobileRuntime
): Readonly<import("./controller").PlaybackSnapshot> {
  return useSyncExternalStore(
    runtime.subscribePlayback,
    runtime.getPlaybackSnapshot,
    runtime.getPlaybackSnapshot
  );
}

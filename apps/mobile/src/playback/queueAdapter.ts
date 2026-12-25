import type {
  PlaybackAdapter,
  PlaybackAdapterEvents,
  PlaybackStatus,
  ProviderRegistry,
  ResolvedPlayback,
  SourceId,
  UnifiedTrack,
  MusicSourceProvider,
  ProviderCapabilities,
} from "@carozerra/core/mobile";

export interface PlaybackSource {
  uri: string;
  headers?: Record<string, string>;
}

export interface PlaybackAudioStatus {
  currentTime: number;
  duration: number;
  playing: boolean;
  buffering: boolean;
  isLoaded: boolean;
  didJustFinish: boolean;
}

export interface PlaybackAudioMetadata {
  title: string;
  artist: string;
  albumTitle: string;
  artworkUrl?: string;
}

export interface PlaybackAudioPort {
  configure?(): Promise<void>;
  replace(source: PlaybackSource): void;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number): Promise<void>;
  stop(): Promise<void>;
  preload?(source: PlaybackSource): Promise<void>;
  clearPreload?(): void;
  setVolume?(volume01: number): Promise<void> | void;
  setActiveForLockScreen(metadata: PlaybackAudioMetadata): Promise<void> | void;
  updateLockScreenMetadata(metadata: PlaybackAudioMetadata): void;
  clearLockScreenControls(): void;
  subscribeStatus(listener: (status: PlaybackAudioStatus) => void): () => void;
  dispose(): Promise<void>;
}

export interface PlaybackCatalogPort {
  browse(
    parentId: string,
    offset: number,
    limit: number
  ): Promise<readonly import("./controller").BrowseItem[]>;
  search(query: string): Promise<readonly import("./controller").BrowseItem[]>;
}

export const NATIVE_CALL_TIMEOUT_MS = 6_000;
export const LOAD_CONFIRM_TIMEOUT_MS = 15_000;
/** A loaded status this close to the start belongs to the newly replaced item. */
const FRESH_ITEM_POSITION_S = 1.5;
/** Status events from a replaced item cannot arrive later than this. */
const STALE_STATUS_WINDOW_MS = 2_000;

/** Reject instead of waiting forever on a native or network promise. */
export function withTimeout<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function sanitizePlaybackError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return message
    .replace(/([?&](?:u|t|s|p|apiKey|password|token)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/enc:[0-9a-f]+/gi, "enc:[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s"']*/gi, "$1?[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300) || "Playback error";
}

/** Only local, credential-free artwork URIs may be exposed to the lock screen. */
export function safeLockScreenArtwork(raw: string | null | undefined): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  if (/^(file|content|ph|assets-library|asset|data):/i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) return undefined;
      return url.toString();
    } catch {
      return undefined;
    }
  }
  // Local filesystem path without a scheme.
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/")) return value;
  return undefined;
}

export function buildLockScreenMetadata(
  track: UnifiedTrack,
  artworkOverride?: string | null
): PlaybackAudioMetadata {
  const artwork = safeLockScreenArtwork(artworkOverride ?? track.artworkUrl);
  const metadata: PlaybackAudioMetadata = {
    title: track.title || "Untitled",
    artist: track.artists.length ? track.artists.join(", ") : "Unknown Artist",
    albumTitle: track.album || "Unknown Album",
  };
  if (artwork) metadata.artworkUrl = artwork;
  return metadata;
}

export interface MobileQueueAdapterOptions {
  audio: PlaybackAudioPort;
  onEnded?: (generation: number) => void;
  onPrepare?: (source: PlaybackSource, track: UnifiedTrack) => void;
  onAudioStatus?: (status: PlaybackAudioStatus) => void;
  nativeTimeoutMs?: number;
  loadTimeoutMs?: number;
}

/**
 * Headless bridge between the core `PlaybackAdapter` contract and the single
 * Expo audio player. Stale load/finish callbacks are ignored per generation.
 */
export class MobileQueueAdapter implements PlaybackAdapter {
  readonly id = "mobile-expo-audio";
  private generation = 0;
  private active = false;
  private currentEvents: PlaybackAdapterEvents | null = null;
  private currentTrack: UnifiedTrack | null = null;
  private intendedPlaying = false;
  private loadConfirmed = false;
  private finishHandled = false;
  private started = false;
  private pausedStartOnce = false;
  private preloadedKey: string | null = null;
  private preloadedSource: PlaybackSource | null = null;
  private preloadTask: Promise<void> | null = null;
  private readonly unsubscribe: () => void;
  private pendingSeekSeconds: number | null = null;
  private replacedAt = 0;
  private confirmedDuration = 0;
  private previousDuration = 0;
  private sawUnloaded = false;
  private loadTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: MobileQueueAdapterOptions) {
    this.unsubscribe = options.audio.subscribeStatus((status) =>
      this.handleStatus(status)
    );
  }

  getGeneration(): number {
    return this.generation;
  }

  /** Mark the next play() as a paused restore (no audible blip). */
  setStartPausedOnce(enabled = true): void {
    this.pausedStartOnce = enabled;
  }

  dispose(): void {
    this.unsubscribe();
    this.clearLoadTimer();
    this.active = false;
    this.currentEvents = null;
    this.currentTrack = null;
    this.clearPreload();
  }

  supports(resolved: ResolvedPlayback): boolean {
    return resolved.kind === "stream-url";
  }

  async prepare(resolved: ResolvedPlayback, track: UnifiedTrack): Promise<void> {
    if (resolved.kind !== "stream-url") return;
    const source: PlaybackSource = {
      uri: resolved.url,
      ...(resolved.headers ? { headers: resolved.headers } : {}),
    };
    this.options.onPrepare?.(source, track);
    // Freshly signed stream URLs cannot reuse a native URL-keyed preload.
    if (track.source === "subsonic") return;
    const key = `${track.id}\u0000${source.uri}`;
    if (this.preloadedKey === key && this.preloadedSource) {
      if (this.preloadTask) await this.preloadTask.catch(() => {});
      return;
    }
    if (!this.options.audio.preload) return;
    this.clearPreload();
    this.preloadedKey = key;
    this.preloadedSource = source;
    const task = Promise.resolve()
      .then(() => this.options.audio.preload!(source))
      .catch(() => {
        if (this.preloadedKey === key) {
          this.preloadedKey = null;
          this.preloadedSource = null;
        }
      })
      .finally(() => {
        if (this.preloadTask === task) this.preloadTask = null;
      });
    this.preloadTask = task;
    await task;
  }

  /** Forget the in-flight load so its late callbacks are ignored. */
  abort(): void {
    this.generation += 1;
    this.active = false;
    this.currentEvents = null;
    this.currentTrack = null;
    this.pendingSeekSeconds = null;
    this.clearLoadTimer();
    void this.native(this.options.audio.pause()).catch(() => {});
  }

  private native<T>(task: Promise<T>): Promise<T> {
    return withTimeout(
      task,
      this.options.nativeTimeoutMs ?? NATIVE_CALL_TIMEOUT_MS,
      "The audio player did not respond."
    );
  }

  private clearLoadTimer(): void {
    this.clearPauseTimer();
    if (this.loadTimer !== null) clearTimeout(this.loadTimer);
    this.loadTimer = null;
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer !== null) clearTimeout(this.pauseTimer);
    this.pauseTimer = null;
  }

  /** Drop any warmed next-track source (seek, order change or server change). */
  clearPreload(): void {
    const had = Boolean(this.preloadedKey || this.preloadedSource);
    this.preloadedKey = null;
    this.preloadedSource = null;
    this.preloadTask = null;
    if (had) {
      try {
        this.options.audio.clearPreload?.();
      } catch {
        // Best-effort native cleanup.
      }
    }
  }

  /** Delayed artwork refresh; only affects the active lock-screen track. */
  updateLockScreenArtwork(trackId: string, artworkUrl: string | null): void {
    if (!this.active || !this.currentTrack || this.currentTrack.id !== trackId) {
      return;
    }
    const metadata = buildLockScreenMetadata(this.currentTrack, artworkUrl);
    try {
      this.options.audio.updateLockScreenMetadata(metadata);
    } catch {
      // Lock-screen metadata update is best-effort.
    }
  }

  async play(
    resolved: ResolvedPlayback,
    track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void> {
    if (resolved.kind !== "stream-url") {
      throw new Error(`Unsupported playback source: ${resolved.kind}`);
    }
    const generation = ++this.generation;
    // Only use duration as an identity hint if the previous metadata was accurate.
    const prior = (this.currentTrack?.durationMs ?? 0) / 1000;
    this.previousDuration = Math.abs(prior - this.confirmedDuration) <= 2 ? this.confirmedDuration : 0;
    this.confirmedDuration = 0;
    this.active = true;
    this.currentEvents = events;
    this.currentTrack = track;
    this.intendedPlaying = true;
    this.loadConfirmed = false;
    this.finishHandled = false;
    this.started = false;
    this.pendingSeekSeconds = null;
    this.sawUnloaded = false;
    this.clearLoadTimer();

    const source: PlaybackSource = {
      uri: resolved.url,
      ...(resolved.headers ? { headers: resolved.headers } : {}),
    };
    // The source consumed now is no longer a lookahead candidate; clear any
    // stale preload for a different track before replacing the player source.
    if (this.preloadedSource && this.preloadedSource.uri === source.uri) {
      this.preloadedKey = null;
      this.preloadedSource = null;
      this.preloadTask = null;
    } else if (this.preloadedKey || this.preloadedSource) {
      this.clearPreload();
    }
    try {
      this.options.audio.replace(source);
      this.replacedAt = Date.now();
      if (generation !== this.generation) return;
      this.loadTimer = setTimeout(() => {
        if (generation !== this.generation || this.loadConfirmed) return;
        this.intendedPlaying = false;
        this.currentEvents?.onStatus?.("error", "The track did not load in time.");
      }, this.options.loadTimeoutMs ?? LOAD_CONFIRM_TIMEOUT_MS);
      const metadata = buildLockScreenMetadata(track);
      await this.native(Promise.resolve(this.options.audio.setActiveForLockScreen(metadata)));
      if (generation !== this.generation) return;

      if (this.pausedStartOnce) {
        this.pausedStartOnce = false;
        this.intendedPlaying = false;
        await this.native(this.options.audio.pause());
        return;
      }
      await this.native(this.options.audio.play());
      if (generation !== this.generation) return;
      this.started = true;
    } catch (err) {
      if (generation === this.generation) {
        this.active = false;
        this.currentEvents = null;
        this.currentTrack = null;
        this.clearLoadTimer();
        events.onStatus?.("error", sanitizePlaybackError(err));
      }
      throw new Error(sanitizePlaybackError(err));
    }
  }

  async pause(): Promise<void> {
    this.clearPauseTimer();
    this.intendedPlaying = false;
    await this.native(this.options.audio.pause());
  }

  async resume(): Promise<void> {
    this.clearPauseTimer();
    if (!this.active) return;
    this.intendedPlaying = true;
    this.started = true;
    await this.native(this.options.audio.play());
  }

  async stop(): Promise<void> {
    this.active = false;
    this.intendedPlaying = false;
    this.loadConfirmed = false;
    this.finishHandled = false;
    this.started = false;
    this.generation += 1;
    this.currentEvents = null;
    this.currentTrack = null;
    this.pendingSeekSeconds = null;
    this.clearLoadTimer();
    this.clearPreload();
    await this.native(this.options.audio.pause());
    this.options.audio.clearLockScreenControls();
  }

  async seek(positionMs: number): Promise<void> {
    this.finishHandled = false;
    // A seek moves the lookahead window; any preloaded next source may be stale.
    this.clearPreload();
    const seconds = Math.max(0, positionMs / 1000);
    // Seeking an item that has not loaded can hang the native player.
    if (this.active && !this.loadConfirmed) {
      this.pendingSeekSeconds = seconds;
      return;
    }
    await this.native(this.options.audio.seek(seconds));
  }

  async setVolume(volume01: number): Promise<void> {
    await this.native(
      Promise.resolve(this.options.audio.setVolume?.(Math.max(0, Math.min(1, volume01))))
    );
  }

  private handleStatus(status: PlaybackAudioStatus): void {
    if (!this.active || !this.currentEvents) return;
    // Expo's status id identifies the player, not the item. A reset to zero can
    // still describe the previous item; reject its known duration during swap.
    const expected = this.confirmedDuration || (this.currentTrack?.durationMs ?? 0) / 1000;
    if (status.isLoaded && expected > 0 && this.previousDuration > 0 &&
        Math.abs(status.duration - this.previousDuration) < 0.25 &&
        Math.abs(status.duration - expected) > 2 &&
        Date.now() - this.replacedAt < STALE_STATUS_WINDOW_MS) return;
    if (status.playing || status.buffering || !status.isLoaded || status.didJustFinish) {
      this.clearPauseTimer();
    }
    this.options.onAudioStatus?.(status);
    if (!status.isLoaded) this.sawUnloaded = true;
    if (!this.loadConfirmed && status.isLoaded && !status.didJustFinish) {
      // Events still describing the replaced item must not confirm this load.
      this.loadConfirmed =
        this.sawUnloaded ||
        status.currentTime <= FRESH_ITEM_POSITION_S ||
        Date.now() - this.replacedAt >= STALE_STATUS_WINDOW_MS;
      if (this.loadConfirmed) {
        this.clearLoadTimer();
        const pending = this.pendingSeekSeconds;
        if (pending !== null) {
          this.pendingSeekSeconds = null;
          void this.native(this.options.audio.seek(pending)).catch(() => {});
          return;
        }
      }
    }

    if (status.didJustFinish) {
      // Ignore stale finish events until the current load is confirmed and
      // only ever advance once per loaded generation.
      if (!this.loadConfirmed || this.finishHandled) return;
      this.finishHandled = true;
      const events = this.currentEvents;
      if (Number.isFinite(status.duration) && status.duration > 0) {
        events.onProgress?.(
          Math.round(status.duration * 1000),
          Math.round(status.duration * 1000)
        );
      }
      this.options.onEnded?.(this.generation);
      events.onEnded?.();
      return;
    }

    if (this.started && this.loadConfirmed) {
      if (status.playing && !this.intendedPlaying) {
        this.intendedPlaying = true;
        this.currentEvents.onStatus?.("playing");
      } else if (
        !status.playing &&
        !status.buffering &&
        status.isLoaded &&
        this.intendedPlaying && this.pauseTimer === null
      ) {
        const generation = this.generation;
        this.pauseTimer = setTimeout(() => {
          this.pauseTimer = null;
          if (generation !== this.generation || !this.active || !this.intendedPlaying) return;
          this.intendedPlaying = false;
          this.currentEvents?.onStatus?.("paused");
        }, 300);
      }
    }

    if (this.loadConfirmed) {
      if (status.duration > 0) this.confirmedDuration = status.duration;
      this.currentEvents.onProgress?.(
        Math.round(Math.max(0, status.currentTime) * 1000),
        Math.round(Math.max(0, status.duration) * 1000)
      );
    }
  }
}

const STUB_CAPABILITIES: ProviderCapabilities = {
  compliance: "store-safe",
  canBrowsePlaylists: false,
  canEditPlaylists: false,
  canSearch: false,
  canStreamDirect: true,
  canRemoteControl: false,
  supportsOfflineCache: false,
};

/**
 * Provider shim so QueueEngine can resolve tracks through the injected mobile
 * source resolver without importing any Node/commercial providers.
 */
export function createResolverProvider(
  id: SourceId,
  resolveSource: (track: UnifiedTrack) => Promise<PlaybackSource>
): MusicSourceProvider {
  return {
    id,
    displayName: id === "local" ? "Local files" : "OpenSubsonic",
    capabilities: STUB_CAPABILITIES,
    async getAuthState() {
      return { connected: true };
    },
    async signIn() {
      return { connected: true };
    },
    async signOut() {
      // No-op: connection lifecycle is owned by the mobile server session.
    },
    async listPlaylists() {
      return { items: [], total: 0, nextCursor: null };
    },
    async getPlaylistTracks() {
      return { items: [], total: 0, nextCursor: null };
    },
    async search() {
      return {
        tracks: { items: [], total: 0, nextCursor: null },
        playlists: { items: [], total: 0, nextCursor: null },
      };
    },
    async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
      const source = await resolveSource(track);
      return {
        kind: "stream-url",
        url: source.uri,
        ...(source.headers ? { headers: source.headers } : {}),
      };
    },
  };
}

export function registerResolverProviders(
  registry: ProviderRegistry,
  resolveSource: (track: UnifiedTrack) => Promise<PlaybackSource>
): void {
  for (const id of ["local", "subsonic"] as const) {
    registry.register(createResolverProvider(id, resolveSource));
  }
}

export type { PlaybackStatus };

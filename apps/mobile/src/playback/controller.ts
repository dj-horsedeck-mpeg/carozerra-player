import type {
  QueueEngine,
  QueueStateSnapshot,
  UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  MobileQueueAdapter,
  sanitizePlaybackError,
  withTimeout,
  type PlaybackAudioPort,
  type PlaybackSource,
} from "./queueAdapter";

export interface PlaybackEntry {
  /** Stable occurrence ID; duplicate tracks always have distinct IDs. */
  readonly id: string;
  readonly track: UnifiedTrack;
}

export interface PlaybackActions {
  canPlay: boolean;
  canPause: boolean;
  canNext: boolean;
  canPrevious: boolean;
  canSeek: boolean;
  canToggleShuffle: boolean;
  canStop: boolean;
  canSelect: boolean;
  canQueue: boolean;
}

/**
 * Framework-free snapshot shared by phone portrait, landscape dashboard and
 * (in Phase 4) the native car session. Contains plain data only — never auth
 * credentials, tokens, headers or platform objects.
 */
export interface PlaybackSnapshot {
  readonly revision: number;
  readonly entries: readonly PlaybackEntry[];
  readonly currentId: string | null;
  /** The entry for `currentId`, so consumers need not search a large queue. */
  readonly current?: PlaybackEntry | null;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly position: number;
  readonly duration: number;
  readonly shuffle: boolean;
  readonly actions: Readonly<PlaybackActions>;
  readonly error: string | null;
}

export type Command =
  | { type: "play" | "pause" | "next" | "previous" | "stop" }
  | { type: "seek"; seconds: number }
  | { type: "shuffle"; enabled: boolean }
  | { type: "select"; id: string }
  | { type: "queue"; tracks: readonly UnifiedTrack[]; start: number };

export interface BrowseItem {
  /** Stable ID passed back to the catalog / controller. */
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly playable: boolean;
  /** Optional local artwork URI (no remote credentials). */
  readonly artworkUri?: string;
}

export interface PlaybackCatalogPort {
  browse(
    parentId: string,
    offset: number,
    limit: number
  ): Promise<readonly BrowseItem[]>;
  search(query: string): Promise<readonly BrowseItem[]>;
}

export interface MobilePlaybackController {
  getSnapshot(): Readonly<PlaybackSnapshot>;
  subscribe(listener: () => void): () => void;
  dispatch(command: Command): Promise<void>;
  browse(
    parentId: string,
    offset: number,
    limit: number
  ): Promise<readonly BrowseItem[]>;
  search(query: string): Promise<readonly BrowseItem[]>;
  dispose(): Promise<void>;
}

/**
 * Persisted playback resumption state: IDs/order, RDM, cursor, position and a
 * minimal record per server track. Never stream URLs or credentials.
 */
export interface PersistedPlaybackState {
  version: 1;
  occurrenceIds: string[];
  trackIds: string[];
  currentId: string | null;
  shuffle: boolean;
  cursor: number;
  positionSeconds: number;
  /** Enough to rebuild server tracks on a cold, offline start. */
  tracks?: PersistedTrackRecord[];
}

export interface PersistedTrackRecord {
  id: string;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  subsonicId: string;
  suffix?: string;
}

export type PersistedPlaybackPosition = Pick<
  PersistedPlaybackState,
  "currentId" | "cursor" | "shuffle" | "positionSeconds"
>;

export interface PlaybackPersistencePort {
  load(): Promise<PersistedPlaybackState | null>;
  save(state: PersistedPlaybackState): Promise<void>;
  /** Cheap update used while the queue itself is unchanged. */
  savePosition?(position: PersistedPlaybackPosition): Promise<void>;
  clear(): Promise<void>;
}

export type TrackLookup = (
  trackId: string
) => UnifiedTrack | null | undefined | Promise<UnifiedTrack | null | undefined>;

export interface PlaybackControllerDeps {
  queueEngine: QueueEngine;
  audio: PlaybackAudioPort;
  /** Live source resolver: fresh stream URL/headers or local URI. */
  resolveSource: (track: UnifiedTrack) => Promise<PlaybackSource>;
  catalog: PlaybackCatalogPort;
  random?: () => number;
  idFactory?: (track: UnifiedTrack, index: number) => string;
  persistence?: PlaybackPersistencePort;
  /** Called once when lookahead resolves the next source (e.g. cache prefetch). */
  onPrepare?: (source: PlaybackSource, track: UnifiedTrack) => void;
  /** Test seam; defaults to `Date.now`. */
  now?: () => number;
  /** Longest a command or load may take before it is abandoned. */
  commandTimeoutMs?: number;
  /** Quiet period before a skip/select starts loading. */
  skipDebounceMs?: number;
}

const CREDENTIAL_KEY = /token|password|passwd|secret|salt|api[-_]?key|auth|cookie|session/i;
const LOCAL_ARTWORK = /^(file|content|ph|assets-library|asset):/i;
/** Above primary (5 s) plus LAN (5 s) probe time. */
const COMMAND_TIMEOUT_MS = 12_000;
const SKIP_DEBOUNCE_MS = 150;
const POSITION_PERSIST_INTERVAL_MS = 5_000;
const TIMEOUT_MESSAGE = "Playback did not respond in time.";

type NavigationCommand = { type: "next" | "previous" } | { type: "select"; id: string };

function isNavigation(command: Command): command is NavigationCommand {
  return (
    command.type === "next" || command.type === "previous" || command.type === "select"
  );
}

function toTrackRecords(entries: readonly PlaybackEntry[]): PersistedTrackRecord[] {
  const records = new Map<string, PersistedTrackRecord>();
  for (const { track } of entries) {
    const subsonicId = String(track.playbackRef.subsonicId ?? "");
    if (track.source !== "subsonic" || !subsonicId) continue;
    const suffix = track.playbackRef.suffix ?? track.format;
    records.set(track.id, {
      id: track.id,
      title: track.title,
      artists: track.artists,
      album: track.album,
      durationMs: track.durationMs,
      subsonicId,
      ...(typeof suffix === "string" ? { suffix } : {}),
    });
  }
  return Array.from(records.values());
}

function fromTrackRecord(record: PersistedTrackRecord): UnifiedTrack {
  return {
    id: record.id,
    source: "subsonic",
    title: record.title,
    artists: record.artists,
    album: record.album,
    durationMs: record.durationMs,
    artworkUrl: null,
    playable: true,
    ...(record.suffix ? { format: record.suffix } : {}),
    playbackRef: {
      subsonicId: record.subsonicId,
      ...(record.suffix ? { suffix: record.suffix } : {}),
    },
  };
}

function stripCredentialedArtwork(raw: string | null | undefined): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (LOCAL_ARTWORK.test(value)) return value;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) return null;
      return url.toString();
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/")) return value;
  return null;
}

function sanitizePlaybackRef(
  ref: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ref)) {
    if (CREDENTIAL_KEY.test(key)) continue;
    if (typeof value === "string") {
      out[key] =
        key === "streamUrl" || key === "url"
          ? sanitizeStreamReference(value)
          : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    }
  }
  return out;
}

function sanitizeStreamReference(value: string): string | null {
  if (LOCAL_ARTWORK.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return null;
  return value.startsWith("/") ? value : null;
}

/** Plain-data copy of a track with credentialed URLs/queries removed. */
export function sanitizeSnapshotTrack(track: UnifiedTrack): UnifiedTrack {
  return {
    id: track.id,
    source: track.source,
    title: track.title,
    artists: Array.isArray(track.artists) ? track.artists.slice() : [],
    album: track.album,
    durationMs: Number.isFinite(track.durationMs) ? Math.max(0, track.durationMs) : 0,
    artworkUrl: stripCredentialedArtwork(track.artworkUrl),
    ...(track.isrc ? { isrc: track.isrc } : {}),
    playable: track.playable === true,
    ...(track.kbps !== undefined ? { kbps: track.kbps } : {}),
    ...(track.khz !== undefined ? { khz: track.khz } : {}),
    ...(track.format !== undefined ? { format: track.format } : {}),
    playbackRef: sanitizePlaybackRef(track.playbackRef ?? {}),
  };
}

export function sanitizeBrowseItem(item: BrowseItem): BrowseItem {
  const artwork = stripCredentialedArtwork(item.artworkUri);
  return {
    id: String(item.id),
    title: String(item.title || "Untitled"),
    subtitle: String(item.subtitle ?? ""),
    playable: item.playable === true,
    ...(artwork ? { artworkUri: artwork } : {}),
  };
}

function hashId(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function clampLimit(value: number, fallback: number, max: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, n));
}

interface InternalEntry extends PlaybackEntry {
  track: UnifiedTrack;
}

/**
 * Single playback owner for the mobile app. Framework-free; React binds via
 * `useSyncExternalStore`, and both portrait and landscape (plus the future car
 * bridge) read the same revisioned snapshot and dispatch serialized commands.
 */
export class PlaybackController implements MobilePlaybackController {
  private readonly queueEngine: QueueEngine;
  private readonly audio: PlaybackAudioPort;
  private readonly resolveSource: (track: UnifiedTrack) => Promise<PlaybackSource>;
  private readonly catalog: PlaybackCatalogPort;
  private readonly random: () => number;
  private readonly idFactory: (track: UnifiedTrack, index: number) => string;
  private readonly persistence?: PlaybackPersistencePort;
  private readonly now: () => number;
  private readonly adapter: MobileQueueAdapter;

  private entries: InternalEntry[] = [];
  private readonly knownTracks = new Map<string, UnifiedTrack>();
  private occurrenceSeq = 0;
  private revision = 0;
  private cachedSnapshot: Readonly<PlaybackSnapshot> | null = null;
  private cachedRevision = -1;
  private readonly listeners = new Set<() => void>();
  private unsubscribeEngine: (() => void) | null = null;
  private disposed = false;
  private commandChain: Promise<void> = Promise.resolve();
  private audioBuffering = false;
  private persistScheduled = false;
  private lastState: QueueStateSnapshot;
  private restoring = false;
  private readonly commandTimeoutMs: number;
  private readonly skipDebounceMs: number;
  /** Bumped by every new load so stale watchdogs and restores stand down. */
  private loadEpoch = 0;
  private pendingLoad: Promise<void> = Promise.resolve();
  private resume: { id: string; seconds: number } | null = null;
  private savedQueue: InternalEntry[] | null = null;
  /** Only a runtime that has held a queue may clear the saved one. */
  private ownsSavedState = false;
  private lastPersistKey = "";
  private lastPersistAt = 0;
  private loadingTimer: ReturnType<typeof setTimeout> | null = null;
  private loadingIndex = -1;

  constructor(deps: PlaybackControllerDeps) {
    this.queueEngine = deps.queueEngine;
    this.audio = deps.audio;
    this.resolveSource = deps.resolveSource;
    this.catalog = deps.catalog;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? (() => Date.now());
    this.persistence = deps.persistence;
    this.commandTimeoutMs = deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
    this.skipDebounceMs = deps.skipDebounceMs ?? SKIP_DEBOUNCE_MS;
    this.idFactory =
      deps.idFactory ??
      ((track, index) => {
        const salt = Math.floor(this.random() * 0xffffffff)
          .toString(16)
          .padStart(8, "0");
        return `occ-${String(++this.occurrenceSeq).padStart(6, "0")}-${index}-${hashId(
          `${track.source}:${track.id}`
        ).slice(0, 8)}-${salt}`;
      });

    this.adapter = new MobileQueueAdapter({
      audio: this.audio,
      ...(deps.onPrepare ? { onPrepare: deps.onPrepare } : {}),
      onAudioStatus: (status) => {
        const nextBuffering = status.buffering === true;
        if (nextBuffering !== this.audioBuffering) {
          this.audioBuffering = nextBuffering;
          this.bumpRevision();
        }
      },
    });
    this.queueEngine.registerAdapter(this.adapter);

    this.lastState = this.queueEngine.getState();
    this.unsubscribeEngine = this.queueEngine.subscribe((state) => {
      this.lastState = state;
      this.watchLoading(state);
      this.bumpRevision();
      this.schedulePersist();
    });
  }

  getSnapshot(): Readonly<PlaybackSnapshot> {
    if (this.cachedSnapshot && this.cachedRevision === this.revision) {
      return this.cachedSnapshot;
    }
    const status = this.lastState.status;
    const hasEntries = this.entries.length > 0;
    const currentIndex = this.lastState.currentIndex;
    const currentId =
      currentIndex >= 0 ? this.entries[currentIndex]?.id ?? null : null;
    const durationMs = Math.max(0, this.lastState.durationMs || 0);
    const positionMs = Math.max(0, this.lastState.positionMs || 0);
    const actions: PlaybackActions = {
      canPlay: hasEntries && status !== "playing" && status !== "loading",
      canPause: status === "playing" || status === "loading",
      canNext:
        hasEntries &&
        (this.entries.length > 1 ||
          this.lastState.shuffle ||
          this.lastState.repeat === "all"),
      canPrevious: hasEntries,
      canSeek: hasEntries && status !== "stopped",
      canToggleShuffle: hasEntries,
      canStop: status !== "stopped",
      canSelect: hasEntries,
      canQueue: true,
    };
    const snapshot: PlaybackSnapshot = {
      revision: this.revision,
      // Replaced (never mutated) on change, so the reference is stable.
      entries: this.entries,
      currentId,
      current: currentIndex >= 0 ? this.entries[currentIndex] ?? null : null,
      playing: status === "playing",
      buffering: status === "loading" || this.audioBuffering,
      position: positionMs / 1000,
      duration: durationMs / 1000,
      shuffle: this.lastState.shuffle,
      actions,
      error: this.lastState.error
        ? sanitizePlaybackError(this.lastState.error)
        : null,
    };
    this.cachedSnapshot = snapshot;
    this.cachedRevision = this.revision;
    return snapshot;
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private bumpRevision(): void {
    if (this.disposed) return;
    this.revision += 1;
    this.emit();
  }

  /** Covers loads no command is waiting on, such as auto-advance. */
  private watchLoading(state: QueueStateSnapshot): void {
    if (state.status === "loading" && state.currentIndex === this.loadingIndex) return;
    if (this.loadingTimer !== null) clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    this.loadingIndex = -1;
    if (state.status !== "loading") return;
    this.loadingIndex = state.currentIndex;
    this.loadingTimer = setTimeout(() => this.abortLoad(), this.commandTimeoutMs);
  }

  private abortLoad(): void {
    this.loadEpoch += 1;
    this.adapter.abort();
    this.queueEngine.abortPendingLoad(TIMEOUT_MESSAGE);
  }

  /** Abort the load started under `epoch` (if still current) when it hangs. */
  private async guard(task: Promise<void>, epoch: () => number): Promise<void> {
    try {
      await withTimeout(task, this.commandTimeoutMs, TIMEOUT_MESSAGE);
    } catch (err) {
      if (err instanceof Error && err.message === TIMEOUT_MESSAGE) {
        if (epoch() !== this.loadEpoch) return;
        this.abortLoad();
      }
      throw err;
    }
  }

  private emit(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // A broken listener must not break playback or other subscribers.
      }
    }
  }

  dispatch(command: Command): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Playback controller has been disposed."));
    }
    const navigation = isNavigation(command);
    const supersedes = navigation || command.type === "queue" || command.type === "stop";
    let epoch = this.loadEpoch;
    let load: Promise<void> | null = null;
    const link = this.commandChain.then(async () => {
      if (this.disposed) return;
      if (!supersedes) await this.pendingLoad;
      if (supersedes) this.cancelRestore();
      epoch = this.loadEpoch;
      if (isNavigation(command)) {
        // Not awaited here: later skips must be able to supersede this load.
        load = this.startNavigation(command);
        epoch = this.loadEpoch;
        return;
      }
      const run = this.execute(command);
      epoch = this.loadEpoch;
      await run;
    });
    const guarded = this.guard(link, () => epoch);
    this.commandChain = guarded.catch(() => {});
    if (!navigation) return guarded;
    return guarded.then(async () => {
      if (!load) return;
      await this.guard(load, () => epoch);
      await this.persistNow();
    });
  }

  private cancelRestore(): void {
    this.resume = null;
    if (!this.restoring) return;
    this.restoring = false;
    this.loadEpoch += 1;
    this.adapter.setStartPausedOnce(false);
  }

  private startNavigation(command: NavigationCommand): Promise<void> | null {
    if (!this.entries.length) return null;
    let index = -1;
    if (command.type === "select") {
      index = this.entries.findIndex((entry) => entry.id === command.id);
      if (index < 0) return null;
      this.invalidatePreload();
    }
    this.loadEpoch += 1;
    this.queueEngine.deferNextLoad(this.skipDebounceMs);
    const load =
      command.type === "next"
        ? this.queueEngine.next()
        : command.type === "previous"
          ? this.queueEngine.previous()
          : this.queueEngine.playIndex(index);
    this.queueEngine.deferNextLoad(0);
    this.pendingLoad = withTimeout(load, this.commandTimeoutMs, TIMEOUT_MESSAGE).catch(
      () => {}
    );
    return load;
  }

  private async execute(command: Command): Promise<void> {
    switch (command.type) {
      case "queue": {
        await this.queueTracks(command.tracks, command.start);
        await this.persistNow();
        return;
      }
      case "play": {
        const status = this.queueEngine.getState().status;
        if (status === "playing" || status === "loading") return;
        if (!this.entries.length) return;
        const resume = this.resume;
        this.resume = null;
        await this.queueEngine.togglePlayPause();
        if (resume && this.getSnapshot().currentId === resume.id) {
          await this.queueEngine.seek(Math.round(resume.seconds * 1000));
        }
        await this.persistNow();
        return;
      }
      case "pause": {
        const status = this.queueEngine.getState().status;
        if (status === "playing" || status === "loading") {
          await this.queueEngine.togglePlayPause();
          await this.persistNow();
        }
        return;
      }
      case "stop": {
        this.loadEpoch += 1;
        await this.queueEngine.stop();
        await this.persistNow();
        return;
      }
      case "seek": {
        const seconds = Number(command.seconds);
        if (!Number.isFinite(seconds)) return;
        this.invalidatePreload();
        const durationSeconds =
          this.queueEngine.getState().durationMs > 0
            ? this.queueEngine.getState().durationMs / 1000
            : seconds;
        const clamped = Math.max(0, Math.min(seconds, durationSeconds));
        await this.queueEngine.seek(Math.round(clamped * 1000));
        await this.persistNow();
        return;
      }
      case "shuffle": {
        this.queueEngine.setShuffle(command.enabled === true);
        await this.persistNow();
        return;
      }
    }
  }

  private async queueTracks(
    tracks: readonly UnifiedTrack[],
    start: number
  ): Promise<void> {
    this.invalidatePreload();
    this.loadEpoch += 1;
    const entries: InternalEntry[] = [];
    const seenIds = new Set<string>();
    tracks.forEach((rawTrack, index) => {
      const track = sanitizeSnapshotTrack(rawTrack);
      let id = String(this.idFactory(track, index) ?? "").trim();
      if (!id || seenIds.has(id)) {
        id = `occ-${String(++this.occurrenceSeq).padStart(6, "0")}-${index}-${hashId(
          `${track.source}:${track.id}`
        ).slice(0, 8)}`;
      }
      while (seenIds.has(id)) {
        id = `${id}-${++this.occurrenceSeq}`;
      }
      seenIds.add(id);
      this.knownTracks.set(track.id, track);
      entries.push({ id, track });
    });
    this.entries = entries;
    this.ownsSavedState = true;
    this.bumpRevision();
    if (!entries.length) {
      await this.queueEngine.setQueue([], 0);
      return;
    }
    const startIndex = Math.max(
      0,
      Math.min(
        Number.isFinite(start) ? Math.floor(start) : 0,
        entries.length - 1
      )
    );
    await this.queueEngine.setQueue(
      entries.map((entry) => entry.track),
      startIndex
    );
  }

  /** Clear lookahead/preload state after a seek, queue change or server change. */
  invalidatePreload(): void {
    this.adapter.clearPreload();
    this.queueEngine.resetLookahead();
  }

  /** Called when the active server/session changes so stale preloads are dropped. */
  notifySourceChanged(): void {
    this.invalidatePreload();
  }

  /** Resolve a live source through the injected resolver (bootstrap/offline use). */
  resolveTrackSource(track: UnifiedTrack): Promise<PlaybackSource> {
    return this.resolveSource(track);
  }

  /** Update delayed artwork for a track; lock-screen metadata only updates for the current ID. */
  updateArtwork(trackId: string, artworkUrl: string | null): void {
    const safe = stripCredentialedArtwork(artworkUrl);
    const currentIndex = this.queueEngine.getState().currentIndex;
    const currentEntry = currentIndex >= 0 ? this.entries[currentIndex] : null;
    const persisted = this.savedQueue === this.entries;
    this.entries = this.entries.map((entry) =>
      entry.id === trackId || entry.track.id === trackId
        ? { id: entry.id, track: { ...entry.track, artworkUrl: safe } }
        : entry
    );
    // Artwork is deliberately absent from the serialized queue.
    if (persisted) this.savedQueue = this.entries;
    const matching = this.entries.find(
      (entry) => entry.id === trackId || entry.track.id === trackId
    );
    if (matching) this.knownTracks.set(matching.track.id, matching.track);
    if (
      currentEntry &&
      (currentEntry.id === trackId || currentEntry.track.id === trackId)
    ) {
      this.adapter.updateLockScreenArtwork(currentEntry.track.id, safe);
    }
    this.bumpRevision();
  }

  browse(
    parentId: string,
    offset: number,
    limit: number
  ): Promise<readonly BrowseItem[]> {
    const safeParent = String(parentId ?? "");
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeLimit = clampLimit(limit, 50, 500);
    return this.catalog
      .browse(safeParent, safeOffset, safeLimit)
      .then((items) => items.map(sanitizeBrowseItem));
  }

  search(query: string): Promise<readonly BrowseItem[]> {
    const term = String(query ?? "").trim();
    if (!term) return Promise.resolve([]);
    return this.catalog.search(term).then((items) => items.map(sanitizeBrowseItem));
  }

  private buildPosition(): PersistedPlaybackPosition {
    const state = this.queueEngine.getState();
    const currentIndex = state.currentIndex;
    return {
      currentId:
        currentIndex >= 0 ? this.entries[currentIndex]?.id ?? null : null,
      shuffle: state.shuffle,
      cursor: Math.max(0, currentIndex),
      positionSeconds: Math.max(0, state.positionMs || 0) / 1000,
    };
  }

  /** Writes the whole queue only when it changed, otherwise just the position. */
  async persistNow(): Promise<void> {
    if (!this.persistence || this.disposed || this.restoring) return;
    const entries = this.entries;
    this.lastPersistAt = this.now();
    try {
      if (!entries.length) {
        if (!this.ownsSavedState) return;
        this.savedQueue = null;
        await this.persistence.clear();
      } else if (this.savedQueue === entries && this.persistence.savePosition) {
        await this.persistence.savePosition(this.buildPosition());
      } else {
        this.savedQueue = entries;
        await this.persistence.save({
          version: 1,
          occurrenceIds: entries.map((entry) => entry.id),
          trackIds: entries.map((entry) => entry.track.id),
          ...this.buildPosition(),
          tracks: toTrackRecords(entries),
        });
      }
    } catch {
      // Persistence failures must never interrupt playback.
      this.savedQueue = null;
    }
  }

  private schedulePersist(): void {
    if (!this.persistence || this.persistScheduled || this.disposed) return;
    this.persistScheduled = true;
    queueMicrotask(() => {
      this.persistScheduled = false;
      if (this.disposed || this.restoring) return;
      const state = this.queueEngine.getState();
      const key = `${state.currentIndex}|${state.status}|${state.shuffle}`;
      const due =
        state.status === "playing" &&
        this.now() - this.lastPersistAt >= POSITION_PERSIST_INTERVAL_MS;
      if (key === this.lastPersistKey && !due) return;
      this.lastPersistKey = key;
      void this.persistNow();
    });
  }

  /**
   * Restore the last queue paused at the saved position. Only uses IDs/order,
   * RDM, cursor and position from storage; tracks are resolved through `lookup`
   * (or tracks already known in this runtime). A missing/unresolvable queue is
   * ignored and returns false.
   */
  async restore(lookup?: TrackLookup): Promise<boolean> {
    if (this.disposed || !this.persistence) return false;
    let persisted: PersistedPlaybackState | null = null;
    try {
      persisted = await this.persistence.load();
    } catch {
      return false;
    }
    if (!persisted || persisted.version !== 1) return false;
    if (
      !Array.isArray(persisted.occurrenceIds) ||
      !Array.isArray(persisted.trackIds) ||
      persisted.occurrenceIds.length !== persisted.trackIds.length ||
      persisted.occurrenceIds.length === 0
    ) {
      return false;
    }

    const records = new Map(
      (persisted.tracks ?? []).map((record) => [record.id, record])
    );
    const startEpoch = this.loadEpoch;
    const entries: InternalEntry[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < persisted.trackIds.length; i++) {
      const trackId = String(persisted.trackIds[i] ?? "");
      if (!trackId) continue;
      let resolved: UnifiedTrack | null | undefined = this.knownTracks.get(trackId);
      if (!resolved && lookup) {
        try {
          resolved = await lookup(trackId);
        } catch {
          resolved = null;
        }
      }
      const record = records.get(trackId);
      if (!resolved && record) resolved = fromTrackRecord(record);
      if (!resolved) continue;
      const track = sanitizeSnapshotTrack(resolved);
      let occurrenceId = String(persisted.occurrenceIds[i] ?? "").trim();
      if (!occurrenceId || seenIds.has(occurrenceId)) {
        occurrenceId = `occ-${String(++this.occurrenceSeq).padStart(6, "0")}-${i}-${hashId(
          `${track.source}:${track.id}`
        ).slice(0, 8)}`;
      }
      while (seenIds.has(occurrenceId)) {
        occurrenceId = `${occurrenceId}-${++this.occurrenceSeq}`;
      }
      seenIds.add(occurrenceId);
      this.knownTracks.set(track.id, track);
      entries.push({ id: occurrenceId, track });
    }
    if (!entries.length) return false;

    const cursor = Math.max(
      0,
      Math.min(
        Number.isFinite(persisted.cursor) ? Math.floor(persisted.cursor) : 0,
        entries.length - 1
      )
    );
    const currentIndex = persisted.currentId
      ? entries.findIndex((entry) => entry.id === persisted.currentId)
      : -1;
    const startIndex = currentIndex >= 0 ? currentIndex : cursor;

    // A command issued while the tracks were being looked up wins.
    if (this.loadEpoch !== startEpoch || this.entries.length) return false;

    const epoch = ++this.loadEpoch;
    const positionSeconds = Number(persisted.positionSeconds);
    this.restoring = true;
    this.ownsSavedState = true;
    this.entries = entries;
    this.queueEngine.setShuffle(persisted.shuffle === true);
    this.adapter.setStartPausedOnce(true);
    const finish = async (): Promise<boolean> => {
      try {
        await withTimeout(
          this.queueEngine.setQueue(
            entries.map((entry) => entry.track),
            startIndex
          ),
          this.commandTimeoutMs,
          TIMEOUT_MESSAGE
        ).catch(() => {
          if (epoch === this.loadEpoch) this.abortLoad();
        });
        if (epoch !== this.loadEpoch && this.queueEngine.getState().status !== "error") {
          return true;
        }
        this.adapter.setStartPausedOnce(false);
        const status = this.queueEngine.getState().status;
        if (status === "playing") await this.queueEngine.togglePlayPause();
        if (Number.isFinite(positionSeconds) && positionSeconds > 0) {
          if (this.queueEngine.getState().status === "error") {
            this.resume = { id: entries[startIndex]!.id, seconds: positionSeconds };
          } else {
            this.queueEngine.resetLookahead();
            await this.queueEngine.seek(Math.round(positionSeconds * 1000));
          }
        }
        this.lastState = this.queueEngine.getState();
        return true;
      } catch {
        this.adapter.setStartPausedOnce(false);
        return false;
      } finally {
        this.restoring = false;
        this.bumpRevision();
      }
    };
    const restored = finish();
    // Show the queue at once; the load may still be waiting on the network.
    this.bumpRevision();
    this.pendingLoad = restored.then(() => {});
    return restored;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.loadingTimer !== null) clearTimeout(this.loadingTimer);
    this.unsubscribeEngine?.();
    this.unsubscribeEngine = null;
    try {
      await withTimeout(this.queueEngine.stop(), this.commandTimeoutMs, TIMEOUT_MESSAGE);
    } catch {
      // Continue releasing native resources.
    }
    this.adapter.dispose();
    try {
      await this.audio.dispose();
    } catch {
      // Best-effort teardown.
    }
    this.listeners.clear();
    this.cachedSnapshot = null;
  }
}

/** In-memory persistence port useful for tests and ephemeral sessions. */
export function createMemoryPlaybackPersistence(
  initial: PersistedPlaybackState | null = null
): PlaybackPersistencePort & {
  read(): PersistedPlaybackState | null;
  writes: PersistedPlaybackState[];
  positionWrites: PersistedPlaybackPosition[];
} {
  let state = initial ? clonePersisted(initial) : null;
  const writes: PersistedPlaybackState[] = [];
  const positionWrites: PersistedPlaybackPosition[] = [];
  return {
    writes,
    positionWrites,
    read: () => (state ? clonePersisted(state) : null),
    async load() {
      return state ? clonePersisted(state) : null;
    },
    async save(next) {
      state = clonePersisted(next);
      writes.push(clonePersisted(next));
    },
    async savePosition(position) {
      positionWrites.push({ ...position });
      if (state) state = { ...state, ...position };
    },
    async clear() {
      state = null;
    },
  };
}

function clonePersisted(state: PersistedPlaybackState): PersistedPlaybackState {
  return {
    ...state,
    occurrenceIds: state.occurrenceIds.slice(),
    trackIds: state.trackIds.slice(),
  };
}

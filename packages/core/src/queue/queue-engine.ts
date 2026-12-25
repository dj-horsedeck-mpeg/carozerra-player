import type { ProviderRegistry } from "../providers/local-music-provider.js";
import type { ResolvedPlayback, SourceId, UnifiedTrack } from "../providers/types.js";

export type RepeatMode = "off" | "all" | "one";
export type PlaybackStatus = "stopped" | "loading" | "playing" | "paused" | "error";

export interface PlaybackAdapterEvents {
  onProgress?: (positionMs: number, durationMs: number) => void;
  onEnded?: () => void;
  onStatus?: (status: PlaybackStatus, error?: string) => void;
}

export interface PlaybackAdapter {
  readonly id: string;
  supports(resolved: ResolvedPlayback): boolean;
  prepare?(resolved: ResolvedPlayback, track: UnifiedTrack): Promise<void>;
  play(
    resolved: ResolvedPlayback,
    track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume01: number): Promise<void>;
}

export interface QueueStateSnapshot {
  queue: readonly UnifiedTrack[];
  currentIndex: number;
  currentTrack: UnifiedTrack | null;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  volume: number; // 0..100
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  notice?: string;
  error?: string;
}

type Listener = (state: QueueStateSnapshot) => void;

const LOOKAHEAD_MS = 20_000;

/**
 * Pure Fisher-Yates shuffle over indices [0..length-1], optionally keeping
 * `avoidFirst` off index 0 when length > 1 so repeating cycles never play the same track twice in a row.
 */
export function fisherYatesIndices(
  length: number,
  avoidFirst = -1,
  rng: () => number = Math.random
): number[] {
  const arr = Array.from({ length }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  if (arr.length > 1 && avoidFirst >= 0 && arr[0] === avoidFirst) {
    const swapIdx = 1 + Math.floor(rng() * (arr.length - 1));
    [arr[0], arr[swapIdx]] = [arr[swapIdx]!, arr[0]!];
  }
  return arr;
}

/**
 * Unified multi-source QueueEngine.
 * Swaps PlaybackAdapters in-place across mixed sources without reloading UI/windows.
 */
export class QueueEngine {
  private queue: readonly UnifiedTrack[] = Object.freeze([]);
  private currentIndex = -1;
  private status: PlaybackStatus = "stopped";
  private positionMs = 0;
  private durationMs = 0;
  private volume = 75;
  private muted = false;
  private shuffle = false;
  private repeat: RepeatMode = "off";
  private notice: string | undefined;
  private error: string | undefined;

  private shuffleOrder: number[] = [];
  private shuffleCursor = -1;
  private readonly rng: () => number;

  private activeAdapter: PlaybackAdapter | null = null;
  private preparedNextKey: string | null = null;
  private playSeq = 0;
  private nextLoadDelayMs = 0;
  private readonly adapters: PlaybackAdapter[] = [];
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly registry: ProviderRegistry,
    rng: () => number = Math.random
  ) {
    this.rng = rng;
  }

  registerAdapter(adapter: PlaybackAdapter): void {
    this.adapters.push(adapter);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): QueueStateSnapshot {
    return {
      queue: this.queue,
      currentIndex: this.currentIndex,
      currentTrack:
        this.currentIndex >= 0 ? (this.queue[this.currentIndex] ?? null) : null,
      status: this.status,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      volume: this.volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      notice: this.notice,
      error: this.error,
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const l of this.listeners) l(snap);
  }

  private rebuildShuffleOrder(pinCurrent = true): void {
    if (!this.queue.length) {
      this.shuffleOrder = [];
      this.shuffleCursor = -1;
      return;
    }
    const perm = fisherYatesIndices(
      this.queue.length,
      pinCurrent ? -1 : this.currentIndex,
      this.rng
    );
    if (pinCurrent && this.currentIndex >= 0 && this.currentIndex < this.queue.length) {
      const pos = perm.indexOf(this.currentIndex);
      if (pos > 0) {
        [perm[0], perm[pos]] = [perm[pos]!, perm[0]!];
      }
      this.shuffleCursor = 0;
    } else {
      this.shuffleCursor = -1;
    }
    this.shuffleOrder = perm;
  }

  async setQueue(tracks: UnifiedTrack[], startIndex = 0): Promise<void> {
    // Queue membership changes only here. Share the immutable list across ticks.
    this.queue = Object.freeze(tracks.slice());
    this.preparedNextKey = null;
    this.notice = undefined;
    if (!this.queue.length) {
      this.rebuildShuffleOrder(false);
      await this.stop();
      return;
    }
    const idx = Math.max(0, Math.min(startIndex, this.queue.length - 1));
    if (this.shuffle) {
      this.currentIndex = idx;
      this.rebuildShuffleOrder(true);
    } else {
      this.shuffleOrder = [];
      this.shuffleCursor = -1;
    }
    await this.playIndex(idx);
  }

  async playIndex(index: number, skippedCount = 0): Promise<void> {
    const track = this.queue[index];
    if (!track) return;

    // Gracefully skip unplayable / DRM-protected tracks instead of failing playback
    if (!track.playable) {
      const reason = String(track.playbackRef.drmReason || "UNPLAYABLE TRACK");
      this.notice = `SKIPPED (${reason}): ${track.title}`;
      this.emit();
      if (skippedCount + 1 < this.queue.length) {
        let nextIdx = this.advanceIndexFrom(index);
        if (nextIdx === null && this.shuffle && this.shuffleOrder.length > 1) {
          this.shuffleCursor = 0;
          nextIdx = this.shuffleOrder[0] ?? null;
        } else if (nextIdx !== null && this.shuffle) {
          const pos = this.shuffleOrder.indexOf(nextIdx);
          if (pos >= 0) this.shuffleCursor = pos;
        }
        if (nextIdx !== null) {
          await this.playIndex(nextIdx, skippedCount + 1);
          return;
        }
      }
      this.status = "stopped";
      this.error = `No playable tracks in queue (${reason})`;
      this.emit();
      return;
    }

    const seq = ++this.playSeq;
    const loadDelayMs = this.nextLoadDelayMs;
    this.nextLoadDelayMs = 0;
    this.currentIndex = index;
    if (this.shuffle) {
      if (this.shuffleOrder.length !== this.queue.length) {
        this.rebuildShuffleOrder(true);
      } else {
        const pos = this.shuffleOrder.indexOf(index);
        if (pos >= 0) this.shuffleCursor = pos;
      }
    }

    this.positionMs = 0;
    this.durationMs = track.durationMs || 0;
    this.error = undefined;
    this.notice = undefined;
    this.status = "loading";
    this.preparedNextKey = null;
    this.emit();

    const provider = this.registry.get(track.source as SourceId);
    if (!provider) {
      this.status = "error";
      this.error = `Provider "${track.source}" unavailable in build flavor.`;
      this.emit();
      return;
    }

    try {
      if (loadDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, loadDelayMs));
        if (seq !== this.playSeq) return;
      }
      const resolved = await provider.resolvePlayback(track);
      if (seq !== this.playSeq) return;

      const adapter = this.adapters.find((a) => a.supports(resolved));
      if (!adapter) {
        throw new Error(`No playback adapter for ${resolved.kind}`);
      }

      if (this.activeAdapter && this.activeAdapter !== adapter) {
        await this.activeAdapter.stop();
      }
      this.activeAdapter = adapter;
      await adapter.setVolume(this.effectiveVolume01());
      await adapter.play(resolved, track, {
        onProgress: (pos, dur) => {
          if (seq !== this.playSeq) return;
          this.positionMs = pos;
          if (dur > 0) this.durationMs = dur;
          this.emit();
          void this.maybePrepareLookahead();
        },
        onEnded: () => {
          if (seq !== this.playSeq) return;
          void this.next();
        },
        onStatus: (st, err) => {
          if (seq !== this.playSeq) return;
          this.status = st;
          this.error = err;
          this.emit();
        },
      });
      if (seq !== this.playSeq) return;
      this.status = "playing";
      this.emit();
    } catch (err) {
      if (seq !== this.playSeq) return;
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  private advanceIndexFrom(fromIndex: number): number | null {
    if (!this.queue.length) return null;
    if (this.shuffle) {
      if (this.shuffleOrder.length !== this.queue.length) {
        this.rebuildShuffleOrder(true);
      }
      const nextCursor = this.shuffleCursor + 1;
      if (nextCursor < this.shuffleOrder.length) {
        return this.shuffleOrder[nextCursor]!;
      }
      if (this.repeat === "all") {
        this.shuffleOrder = fisherYatesIndices(
          this.queue.length,
          fromIndex,
          this.rng
        );
        this.shuffleCursor = -1;
        return this.shuffleOrder[0] ?? null;
      }
      return null;
    }
    if (fromIndex + 1 < this.queue.length) {
      return fromIndex + 1;
    }
    if (this.repeat === "all") return 0;
    return null;
  }

  private getNextIndex(): number | null {
    if (!this.queue.length) return null;
    if (this.repeat === "one" && this.currentIndex >= 0) {
      return this.currentIndex;
    }
    return this.advanceIndexFrom(this.currentIndex);
  }

  private async maybePrepareLookahead(): Promise<void> {
    if (this.durationMs <= 0) return;
    const remaining = this.durationMs - this.positionMs;
    if (remaining > LOOKAHEAD_MS) return;

    const nextIdx = this.getNextIndex();
    if (nextIdx === null) return;
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack || !nextTrack.playable) return;

    const key = `${nextIdx}:${nextTrack.id}`;
    if (this.preparedNextKey === key) return;
    this.preparedNextKey = key;

    const provider = this.registry.get(nextTrack.source as SourceId);
    if (!provider) return;
    try {
      const resolved = await provider.resolvePlayback(nextTrack);
      const adapter = this.adapters.find((a) => a.supports(resolved));
      await adapter?.prepare?.(resolved, nextTrack);
    } catch {
      // Best-effort prewarm; actual transition will surface any error.
    }
  }

  /** Allow the lookahead prewarm to run again after a seek or source change. */
  resetLookahead(): void {
    this.preparedNextKey = null;
  }

  /**
   * Debounce the next `playIndex` before it touches the network, so rapid skips
   * collapse into one load. One-shot; pass 0 to clear an unconsumed delay.
   */
  deferNextLoad(ms: number): void {
    this.nextLoadDelayMs = Math.max(0, ms);
  }

  /** Abandon a hung load so late results are ignored. */
  abortPendingLoad(message: string): void {
    this.playSeq++;
    this.status = "error";
    this.error = message;
    this.emit();
  }

  async togglePlayPause(): Promise<void> {
    if (!this.activeAdapter) {
      if (this.queue.length) await this.playIndex(Math.max(0, this.currentIndex));
      return;
    }
    if (this.status === "playing") {
      await this.activeAdapter.pause();
      this.status = "paused";
      this.emit();
    } else if (this.status === "paused") {
      await this.activeAdapter.resume();
      this.status = "playing";
      this.emit();
    } else if (this.queue.length) {
      await this.playIndex(Math.max(0, this.currentIndex));
    }
  }

  async next(): Promise<void> {
    const nextIdx = this.getNextIndex();
    if (nextIdx === null) {
      await this.stop();
      return;
    }
    if (this.shuffle) {
      if (this.shuffleCursor + 1 < this.shuffleOrder.length) {
        this.shuffleCursor++;
      } else {
        this.shuffleCursor = 0;
      }
    }
    await this.playIndex(nextIdx);
  }

  async previous(): Promise<void> {
    if (this.positionMs > 3000 && this.activeAdapter) {
      await this.seek(0);
      return;
    }
    if (this.shuffle && this.shuffleCursor > 0) {
      this.shuffleCursor--;
      await this.playIndex(this.shuffleOrder[this.shuffleCursor]!);
      return;
    }
    if (this.currentIndex > 0) {
      await this.playIndex(this.currentIndex - 1);
    } else if (this.queue.length) {
      await this.playIndex(0);
    }
  }

  /**
   * Enable non-repeating Fisher-Yates shuffle (if not already active) and
   * immediately jump to the next random unplayed track across any active provider.
   */
  async playRandomTrack(): Promise<UnifiedTrack | null> {
    if (!this.queue.length) return null;
    if (!this.shuffle) {
      this.shuffle = true;
      this.rebuildShuffleOrder(this.currentIndex >= 0);
    } else if (this.shuffleOrder.length !== this.queue.length) {
      this.rebuildShuffleOrder(this.currentIndex >= 0);
    }

    let attempts = 0;
    let targetIdx = -1;
    while (attempts < this.queue.length) {
      if (this.shuffleCursor + 1 < this.shuffleOrder.length) {
        this.shuffleCursor++;
      } else {
        this.shuffleOrder = fisherYatesIndices(
          this.queue.length,
          this.currentIndex,
          this.rng
        );
        this.shuffleCursor = 0;
      }
      const candidate = this.shuffleOrder[this.shuffleCursor]!;
      const t = this.queue[candidate];
      if (t?.playable) {
        targetIdx = candidate;
        break;
      }
      this.notice = `SKIPPED (${String(t?.playbackRef.drmReason || "DRM")}): ${t?.title ?? ""}`;
      attempts++;
    }

    if (targetIdx < 0) {
      this.status = "stopped";
      this.error = "No playable tracks in queue";
      this.emit();
      return null;
    }

    await this.playIndex(targetIdx);
    return this.getState().currentTrack;
  }

  async seek(positionMs: number): Promise<void> {
    const clamped = Math.max(0, Math.min(positionMs, this.durationMs || positionMs));
    this.positionMs = clamped;
    await this.activeAdapter?.seek(clamped);
    this.emit();
  }

  async stop(): Promise<void> {
    this.playSeq++;
    await this.activeAdapter?.stop();
    this.activeAdapter = null;
    this.status = "stopped";
    this.positionMs = 0;
    this.emit();
  }

  async setVolume(volumePct: number): Promise<void> {
    this.volume = Math.max(0, Math.min(100, Math.round(volumePct)));
    await this.activeAdapter?.setVolume(this.effectiveVolume01());
    this.emit();
  }

  async toggleMute(): Promise<void> {
    this.muted = !this.muted;
    await this.activeAdapter?.setVolume(this.effectiveVolume01());
    this.emit();
  }

  setShuffle(on: boolean): boolean {
    if (this.shuffle === on) return this.shuffle;
    this.shuffle = on;
    if (on) {
      this.rebuildShuffleOrder(this.currentIndex >= 0);
    } else {
      this.shuffleOrder = [];
      this.shuffleCursor = -1;
    }
    this.emit();
    return this.shuffle;
  }

  toggleShuffle(): boolean {
    return this.setShuffle(!this.shuffle);
  }

  cycleRepeat(): void {
    this.repeat =
      this.repeat === "off" ? "all" : this.repeat === "all" ? "one" : "off";
    this.emit();
  }

  private effectiveVolume01(): number {
    return this.muted ? 0 : this.volume / 100;
  }
}

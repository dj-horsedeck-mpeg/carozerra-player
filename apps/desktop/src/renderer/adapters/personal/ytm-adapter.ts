import type {
  PlaybackAdapter,
  PlaybackAdapterEvents,
  ResolvedPlayback,
  UnifiedTrack,
} from "@carozerra/core";
import type { CarozerraDesktopBridge } from "../../../preload/preload.js";

/**
 * Personal-only PlaybackAdapter driving the hidden YouTube Music Electron window
 * for both YouTube Music and Spotify Free matched tracks.
 */
export class YtmBridgePlaybackAdapter implements PlaybackAdapter {
  readonly id = "ytm-bridge";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private events: PlaybackAdapterEvents = {};

  constructor(private readonly bridge: CarozerraDesktopBridge) {}

  supports(resolved: ResolvedPlayback): boolean {
    return resolved.kind === "webview-bridge" && resolved.bridgeId === "ytm";
  }

  private call(fn: string, args: unknown[] = []) {
    if (!this.bridge.ytmCall) throw new Error("YTM bridge unavailable in store build");
    return this.bridge.ytmCall(fn, args);
  }

  async prepare(resolved: ResolvedPlayback): Promise<void> {
    if (resolved.kind !== "webview-bridge") return;
    await this.call("cue", [resolved.videoId]).catch(() => {});
  }

  async play(
    resolved: ResolvedPlayback,
    track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void> {
    if (resolved.kind !== "webview-bridge") return;
    this.events = events;
    this.stopPoll();
    await this.call("load", [resolved.videoId, 0]);

    let advancing = 0;
    this.pollTimer = setInterval(async () => {
      try {
        const st = (await this.call("state")) as {
          ps: number;
          pos: number;
          dur: number;
        } | null;
        if (!st) return;
        const dur = st.dur || track.durationMs || 0;
        this.events.onProgress?.(st.pos || 0, dur);
        if (
          (st.ps === 0 || (dur > 5000 && st.pos >= dur - 600 && st.ps === 1)) &&
          Date.now() - advancing > 2500
        ) {
          advancing = Date.now();
          this.stopPoll();
          this.events.onEnded?.();
        }
      } catch {
        // ignore transient errors
      }
    }, 500);
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pause(): Promise<void> {
    await this.call("pause");
  }

  async resume(): Promise<void> {
    await this.call("play");
  }

  async stop(): Promise<void> {
    this.stopPoll();
    await this.call("stop").catch(() => {});
  }

  async seek(positionMs: number): Promise<void> {
    await this.call("seek", [positionMs]);
  }

  async setVolume(volume01: number): Promise<void> {
    await this.call("vol", [Math.round(volume01 * 100)]);
  }
}

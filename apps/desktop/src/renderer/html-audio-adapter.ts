import type {
  PlaybackAdapter,
  PlaybackAdapterEvents,
  ResolvedPlayback,
  UnifiedTrack,
} from "@carozerra/core";

/**
 * HTML5 <audio> adapter backed by Web Audio AnalyserNode for real-time
 * stereo/mono OEL peak meters on local HTTP byte-range streams.
 */
export class HtmlAudioAdapter implements PlaybackAdapter {
  readonly id = "html-audio";
  private readonly audio: HTMLAudioElement;
  private audioCtx: AudioContext | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private splitter: ChannelSplitterNode | null = null;
  private bufL: Uint8Array | null = null;
  private bufR: Uint8Array | null = null;
  private events: PlaybackAdapterEvents = {};

  constructor() {
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.crossOrigin = "anonymous";

    this.audio.addEventListener("timeupdate", () => {
      const pos = Math.round(this.audio.currentTime * 1000);
      const dur = Number.isFinite(this.audio.duration)
        ? Math.round(this.audio.duration * 1000)
        : 0;
      this.events.onProgress?.(pos, dur);
    });
    this.audio.addEventListener("ended", () => {
      this.events.onEnded?.();
    });
    this.audio.addEventListener("error", () => {
      this.events.onStatus?.("error", this.audio.error?.message || "Audio playback failed");
    });
  }

  supports(resolved: ResolvedPlayback): boolean {
    return resolved.kind === "stream-url";
  }

  private ensureAnalyser(): void {
    if (this.audioCtx) {
      if (this.audioCtx.state === "suspended") {
        void this.audioCtx.resume().catch(() => {});
      }
      return;
    }
    try {
      const ctx = new AudioContext();
      const source = ctx.createMediaElementSource(this.audio);
      const splitter = ctx.createChannelSplitter(2);
      const aL = ctx.createAnalyser();
      const aR = ctx.createAnalyser();
      aL.fftSize = 256;
      aR.fftSize = 256;

      source.connect(splitter);
      splitter.connect(aL, 0);
      splitter.connect(aR, 1);
      source.connect(ctx.destination);

      this.audioCtx = ctx;
      this.splitter = splitter;
      this.analyserL = aL;
      this.analyserR = aR;
      this.bufL = new Uint8Array(aL.frequencyBinCount);
      this.bufR = new Uint8Array(aR.frequencyBinCount);
    } catch {
      // Headless / no-audio device fallback
    }
  }

  readLevels(): readonly [number, number] {
    if (!this.analyserL || !this.analyserR || !this.bufL || !this.bufR || this.audio.paused) {
      return [0, 0];
    }
    this.analyserL.getByteTimeDomainData(this.bufL as Uint8Array<ArrayBuffer>);
    this.analyserR.getByteTimeDomainData(this.bufR as Uint8Array<ArrayBuffer>);
    const rms = (arr: Uint8Array) => {
      let sum = 0;
      for (let i = 0; i < arr.length; i++) {
        const v = (arr[i]! - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / arr.length) * 2.8);
    };
    return [rms(this.bufL), rms(this.bufR)];
  }

  async play(
    resolved: ResolvedPlayback,
    _track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void> {
    if (resolved.kind !== "stream-url") {
      throw new Error(`Unsupported playback kind: ${resolved.kind}`);
    }
    this.events = events;
    this.ensureAnalyser();
    this.audio.src = resolved.url;
    await this.audio.play();
  }

  async pause(): Promise<void> {
    this.audio.pause();
  }

  async resume(): Promise<void> {
    this.ensureAnalyser();
    await this.audio.play();
  }

  async stop(): Promise<void> {
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  async seek(positionMs: number): Promise<void> {
    this.audio.currentTime = Math.max(0, positionMs) / 1000;
  }

  async setVolume(volume01: number): Promise<void> {
    this.audio.volume = Math.max(0, Math.min(1, volume01));
  }
}

import {
  drawPixelText,
  measurePixelText,
  decodeLkd,
  type LkdClip,
} from "@carozerra/faceplate/mobile";

export const OEL_WIDTH = 256;
export const OEL_HEIGHT = 64;
export const OEL_MAX_FPS = 15;
export const OEL_DEFAULT_FRAME_MS = 80;
export const MAX_LKD_INPUT_BYTES = 8 * 1024 * 1024;
export const MAX_LKD_FRAMES = 512;
export const MAX_CLIP_WIDTH = 1024;
export const MAX_CLIP_HEIGHT = 512;
/** 24-bit BMP budget for 512 frames at 256x64, plus tar framing. */
export const MAX_LKD_DECOMPRESSED_BYTES = 26 * 1024 * 1024;
export const FRAME_CACHE_LIMIT = MAX_LKD_FRAMES;
/** Budget for cached SVG path characters (about 500 typical frames). */
export const FRAME_CACHE_MAX_CHARS = 4 * 1024 * 1024;

const INTENSITY_COLORS: readonly (readonly [number, string])[] = [
  [1, "#071a22"],
  [2, "#0a3040"],
  [3, "#0e4c62"],
  [4, "#14708c"],
  [5, "#1ea4c2"],
  [6, "#5cdcf2"],
  [7, "#d4fbff"],
];
const COLOR_BY_INTENSITY = new Map<number, string>(
  INTENSITY_COLORS.map(([level, color]) => [level, color])
);

export interface OelLayer {
  readonly intensity: number;
  readonly path: string;
  readonly color: string;
}

export interface OelFrame {
  readonly index: number;
  readonly layers: readonly OelLayer[];
}

export interface ValidateLkdOptions {
  readonly maxInputBytes?: number;
  readonly maxFrames?: number;
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

/**
 * Validate the `.lkd` header (size, magic, gzip header and declared frame
 * count) before the decoder allocates decompression or frame buffers.
 */
export function validateLkdInput(
  data: Uint8Array,
  options: ValidateLkdOptions = {}
): { frameCount: number } {
  const maxInputBytes = options.maxInputBytes ?? MAX_LKD_INPUT_BYTES;
  const maxFrames = options.maxFrames ?? MAX_LKD_FRAMES;
  if (!(data instanceof Uint8Array)) {
    throw new Error("Clip data must be a byte array.");
  }
  if (data.length < 20) {
    throw new Error("Clip file is too short.");
  }
  if (data.length > maxInputBytes) {
    throw new Error(
      `Clip file is too large (${data.length} bytes; limit ${maxInputBytes}).`
    );
  }
  const magic = String.fromCharCode(
    data[0]!,
    data[1]!,
    data[2]!,
    data[3]!
  );
  if (magic !== "zLKD") {
    throw new Error("Clip file has an invalid zLKD header.");
  }
  if (data.length < 22 || data[20] !== 0x1f || data[21] !== 0x8b) {
    throw new Error("Clip payload is not a gzip stream.");
  }
  const frameCount = readU32LE(data, 16);
  if (
    !Number.isInteger(frameCount) ||
    frameCount <= 0 ||
    frameCount > maxFrames
  ) {
    throw new Error(
      `Clip declares ${frameCount} frames (limit ${maxFrames}).`
    );
  }
  return { frameCount };
}

/** Decode validated clip bytes once; rejects out-of-bounds metadata. */
export function decodeOelClip(
  data: Uint8Array,
  options: ValidateLkdOptions = {}
): LkdClip {
  const { frameCount } = validateLkdInput(data, options);
  const clip = decodeLkd(data, "clip.lkd", {
    maxOutputBytes: MAX_LKD_DECOMPRESSED_BYTES,
    maxWidth: MAX_CLIP_WIDTH,
    maxFrameHeight: MAX_CLIP_HEIGHT,
  });
  if (
    clip.frameCount <= 0 ||
    clip.frameCount > (options.maxFrames ?? MAX_LKD_FRAMES) ||
    clip.frameCount !== frameCount ||
    clip.frames.length !== clip.frameCount
  ) {
    throw new Error("Clip frames are out of bounds.");
  }
  if (
    clip.width <= 0 ||
    clip.height <= 0 ||
    clip.width > MAX_CLIP_WIDTH ||
    clip.height > MAX_CLIP_HEIGHT
  ) {
    throw new Error(
      `Clip dimensions ${clip.width}x${clip.height} exceed mobile limits.`
    );
  }
  return clip;
}

/** Deterministic synthetic animation used as a safe fallback. */
export function createSyntheticClip(frameCount = 12): LkdClip {
  const count = Math.max(1, Math.min(MAX_LKD_FRAMES, Math.floor(frameCount)));
  const frames: Uint8ClampedArray[] = [];
  for (let f = 0; f < count; f++) {
    const rgba = new Uint8ClampedArray(OEL_WIDTH * OEL_HEIGHT * 4);
    const phase = (f / count) * Math.PI * 2;
    for (let y = 0; y < OEL_HEIGHT; y++) {
      for (let x = 0; x < OEL_WIDTH; x++) {
        const idx = (y * OEL_WIDTH + x) * 4;
        const wave = Math.sin(x * 0.07 + phase) * 0.5 + 0.5;
        const scan = ((x + f * 4) % 64) < 2 ? 1 : 0;
        const grid = (x % 8 === 0 || y % 8 === 0) ? 0.18 : 0;
        const radial = Math.max(
          0,
          1 - Math.hypot(x - 128, (y - 32) * 2) / 150
        );
        const level = Math.min(
          1,
          Math.max(0, radial * 0.55 + wave * 0.35 + grid + scan * 0.35)
        );
        const r = Math.round(18 + level * 90);
        const g = Math.round(90 + level * 155);
        const b = Math.round(110 + level * 145);
        rgba[idx] = r;
        rgba[idx + 1] = g;
        rgba[idx + 2] = b;
        rgba[idx + 3] = 255;
      }
    }
    frames.push(rgba);
  }
  return {
    name: "synthetic-oel",
    version: 1,
    width: OEL_WIDTH,
    height: OEL_HEIGHT,
    frameCount: count,
    frames,
  };
}

function intensityAt(buffer: Uint8ClampedArray, idx: number): number {
  const r = buffer[idx] ?? 0;
  const g = buffer[idx + 1] ?? 0;
  const b = buffer[idx + 2] ?? 0;
  const peak = Math.max(r, g, b);
  if (peak < 12) return 0;
  return Math.max(1, Math.min(7, Math.ceil((peak / 255) * 7)));
}

function runsToPath(
  runs: ReadonlyArray<readonly [number, number, number]>
): string {
  if (!runs.length) return "";
  return runs
    .map(([x, y, width]) => `M${x} ${y}h${width}v1h-${width}z`)
    .join("");
}

/**
 * Quantize one decoded clip frame into at most 7 horizontal-run paths on the
 * 256 x 64 OEL cell grid. Integer cell edges only; nearest-neighbor sampling.
 */
export function buildFrameLayers(
  clip: LkdClip,
  frameIndex: number
): readonly OelLayer[] {
  if (!clip.frames.length) return [];
  const boundedIndex =
    ((Math.trunc(frameIndex) % clip.frames.length) + clip.frames.length) %
    clip.frames.length;
  const frame = clip.frames[boundedIndex]!;
  const runsByIntensity = new Map<
    number,
    Array<readonly [number, number, number]>
  >();
  for (let y = 0; y < OEL_HEIGHT; y++) {
    const sy = Math.min(
      clip.height - 1,
      Math.floor(((y + 0.5) * clip.height) / OEL_HEIGHT)
    );
    let runIntensity = 0;
    let runStart = 0;
    for (let x = 0; x < OEL_WIDTH; x++) {
      const sx = Math.min(
        clip.width - 1,
        Math.floor(((x + 0.5) * clip.width) / OEL_WIDTH)
      );
      const idx = (sy * clip.width + sx) * 4;
      const intensity = intensityAt(frame, idx);
      if (intensity !== runIntensity) {
        if (runIntensity > 0) {
          const list = runsByIntensity.get(runIntensity) ?? [];
          list.push([runStart, y, x - runStart]);
          runsByIntensity.set(runIntensity, list);
        }
        runIntensity = intensity;
        runStart = x;
      }
    }
    if (runIntensity > 0) {
      const list = runsByIntensity.get(runIntensity) ?? [];
      list.push([runStart, y, OEL_WIDTH - runStart]);
      runsByIntensity.set(runIntensity, list);
    }
  }
  const layers: OelLayer[] = [];
  for (const [intensity, color] of INTENSITY_COLORS) {
    const runs = runsByIntensity.get(intensity);
    if (!runs?.length) continue;
    layers.push({
      intensity,
      color: COLOR_BY_INTENSITY.get(intensity) ?? color,
      path: runsToPath(runs),
    });
  }
  return layers;
}

function frameChars(frame: OelFrame): number {
  return frame.layers.reduce((sum, layer) => sum + layer.path.length, 0);
}

/**
 * Bounded cache of rendered frame path runs. A full cache keeps what it has:
 * clips play as a loop, where LRU eviction would miss on every single frame.
 */
export class FrameWindowCache {
  private readonly entries = new Map<number, OelFrame>();
  private chars = 0;

  constructor(
    private readonly limit = FRAME_CACHE_LIMIT,
    private readonly maxChars = FRAME_CACHE_MAX_CHARS
  ) {}

  get size(): number {
    return this.entries.size;
  }

  has(index: number): boolean {
    return this.entries.has(index);
  }

  get(index: number): OelFrame | undefined {
    return this.entries.get(index);
  }

  set(index: number, frame: OelFrame): void {
    if (this.entries.has(index) || this.entries.size >= Math.max(1, this.limit)) return;
    const chars = frameChars(frame);
    if (this.chars + chars > this.maxChars) return;
    this.chars += chars;
    this.entries.set(index, frame);
  }

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }
}

/**
 * Decode-once OEL clip session with a bounded frame window cache. Call
 * `dispose()` when changing clips or leaving the dashboard.
 */
export class OelClipSession {
  readonly clip: LkdClip;
  readonly fallback: boolean;
  readonly error: string | null;
  readonly frameDurationMs: number;
  private readonly cache: FrameWindowCache;
  private disposed = false;

  constructor(
    clip: LkdClip,
    options: {
      fallback?: boolean;
      error?: string | null;
      frameDurationMs?: number;
      cacheLimit?: number;
    } = {}
  ) {
    this.clip = clip;
    this.fallback = options.fallback === true;
    this.error = options.error ?? null;
    this.frameDurationMs =
      Number.isFinite(options.frameDurationMs) && (options.frameDurationMs ?? 0) > 0
        ? options.frameDurationMs!
        : OEL_DEFAULT_FRAME_MS;
    this.cache = new FrameWindowCache(options.cacheLimit ?? FRAME_CACHE_LIMIT);
  }

  get frameCount(): number {
    return Math.max(1, this.clip.frameCount);
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  clampIndex(index: number): number {
    const raw = Number.isFinite(index) ? Math.trunc(index) : 0;
    return ((raw % this.frameCount) + this.frameCount) % this.frameCount;
  }

  getFrameLayers(index: number): readonly OelLayer[] {
    if (this.disposed) return [];
    const bounded = this.clampIndex(index);
    const cached = this.cache.get(bounded);
    if (cached) return cached.layers;
    const layers = buildFrameLayers(this.clip, bounded);
    this.cache.set(bounded, { index: bounded, layers });
    return layers;
  }

  clearCache(): void {
    this.cache.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
  }
}

/**
 * Create a validated session from user/bundled bytes, falling back to a
 * deterministic synthetic clip if decoding fails.
 */
export function createOelClipSession(
  data: Uint8Array | null | undefined,
  options: ValidateLkdOptions & { frameDurationMs?: number } = {}
): OelClipSession {
  if (!data || data.length === 0) {
    return new OelClipSession(createSyntheticClip(), {
      fallback: true,
      error: data ? "Clip data is empty." : null,
      ...(options.frameDurationMs
        ? { frameDurationMs: options.frameDurationMs }
        : {}),
    });
  }
  try {
    const clip = decodeOelClip(data, options);
    return new OelClipSession(clip, {
      ...(options.frameDurationMs
        ? { frameDurationMs: options.frameDurationMs }
        : {}),
    });
  } catch (err) {
    return new OelClipSession(createSyntheticClip(), {
      fallback: true,
      error: err instanceof Error ? err.message : String(err),
      ...(options.frameDurationMs
        ? { frameDurationMs: options.frameDurationMs }
        : {}),
    });
  }
}

export function oelFrameIndex(
  elapsedMs: number,
  frameCount: number,
  frameDurationMs = OEL_DEFAULT_FRAME_MS,
  maxFps = OEL_MAX_FPS
): number {
  const count = Math.max(1, Math.floor(frameCount));
  const elapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const fps = Math.max(1, Math.min(OEL_MAX_FPS, Number.isFinite(maxFps) ? maxFps : OEL_MAX_FPS));
  const minimumStepMs = 1000 / fps;
  const stepMs = Math.max(
    minimumStepMs,
    Number.isFinite(frameDurationMs) && frameDurationMs > 0
      ? frameDurationMs
      : OEL_DEFAULT_FRAME_MS
  );
  const step = Math.floor(elapsed / stepMs);
  return ((step % count) + count) % count;
}

export interface OelFrameSchedulerOptions {
  readonly fps?: number;
  readonly now?: () => number;
  readonly setTimer?: (handler: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly onFrame: (elapsedMs: number) => void;
}

/**
 * Elapsed-time frame scheduler capped at 15 fps. Missed ticks are skipped
 * automatically because the frame index derives from elapsed time. Pause when
 * hidden/backgrounded; dispose on clip change or rotation cleanup.
 */
export class OelFrameScheduler {
  private readonly fps: number;
  private readonly now: () => number;
  private readonly setTimer: (handler: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly onFrame: (elapsedMs: number) => void;
  private handle: unknown = null;
  private running = false;
  private active = false;
  private disposed = false;
  private baseTime = 0;
  private elapsedMs = 0;

  constructor(options: OelFrameSchedulerOptions) {
    const rawFps = Number(options.fps);
    this.fps = Number.isFinite(rawFps)
      ? Math.max(1, Math.min(OEL_MAX_FPS, rawFps))
      : OEL_MAX_FPS;
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((handler, ms) => setTimeout(handler, ms) as unknown);
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.onFrame = options.onFrame;
  }

  get intervalMs(): number {
    return 1000 / this.fps;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isActive(): boolean {
    return this.active && !this.disposed;
  }

  get currentElapsedMs(): number {
    if (!this.running || !this.active) return this.elapsedMs;
    return Math.max(0, this.now() - this.baseTime);
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.active = true;
    this.baseTime = this.now() - this.elapsedMs;
    this.scheduleNext();
  }

  pause(): void {
    if (!this.running) return;
    if (this.active) {
      this.elapsedMs = Math.max(0, this.now() - this.baseTime);
    }
    this.active = false;
    this.clearPending();
  }

  resume(): void {
    if (this.disposed || !this.running || this.active) return;
    this.active = true;
    this.baseTime = this.now() - this.elapsedMs;
    this.scheduleNext();
  }

  restart(): void {
    this.clearPending();
    this.elapsedMs = 0;
    if (this.disposed) return;
    this.running = true;
    this.active = true;
    this.baseTime = this.now();
    this.scheduleNext();
  }

  private clearPending(): void {
    if (this.handle !== null) {
      this.clearTimer(this.handle);
      this.handle = null;
    }
  }

  private scheduleNext(): void {
    if (this.disposed || !this.running || !this.active || this.handle !== null) {
      return;
    }
    this.handle = this.setTimer(() => {
      this.handle = null;
      if (this.disposed || !this.running || !this.active) return;
      this.elapsedMs = Math.max(0, this.now() - this.baseTime);
      this.onFrame(this.elapsedMs);
      this.scheduleNext();
    }, this.intervalMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.active = false;
    this.clearPending();
  }
}

function sanitizePixelText(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    out += code < 0x20 || code === 0x7f ? " " : text[index];
  }
  return out.trim();
}

/** Render uppercase pixel-font text into a single SVG path (integer cells). */
export function buildPixelTextPath(
  text: string,
  options: { maxWidth?: number; height?: number } = {}
): string {
  const value = sanitizePixelText(String(text ?? ""));
  if (!value) return "";
  const measured = Math.max(1, measurePixelText(value, 1));
  const width = Math.max(
    1,
    Math.floor(options.maxWidth ?? measured)
  );
  const height = Math.max(5, Math.floor(options.height ?? 8));
  const rgba = new Uint8ClampedArray(width * height * 4);
  drawPixelText(rgba, width, height, value, 0, 1, [255, 255, 255], 1, {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
  });
  const runs: Array<[number, number, number]> = [];
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const lit =
        x < width && rgba[(y * width + x) * 4 + 3]! > 0;
      if (lit && start < 0) start = x;
      if (!lit && start >= 0) {
        runs.push([start, y, x - start]);
        start = -1;
      }
    }
  }
  return runsToPath(runs);
}

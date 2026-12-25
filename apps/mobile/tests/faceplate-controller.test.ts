import { describe, expect, it } from "vitest";
import { encodeLkd } from "@carozerra/faceplate/mobile";

import {
  buildAccessibleTargets,
  computeDashboardLayout,
  computeTickerOffset,
  controlAction,
  mapTouchToControl,
  selectLayoutMode,
} from "../src/dashboard/controller.js";
import {
  MAX_LKD_INPUT_BYTES,
  OelClipSession,
  OelFrameScheduler,
  buildPixelTextPath,
  createOelClipSession,
  createSyntheticClip,
  decodeOelClip,
  oelFrameIndex,
  validateLkdInput,
} from "../src/dashboard/frames.js";
import type { PlaybackSnapshot } from "../src/playback/controller.js";
import {
  BASE_H,
  BASE_W,
  NAV_DOWN,
  NAV_LEFT,
  NAV_RIGHT,
  NAV_UP,
  PRESETS_X,
  PRESETS_Y,
  RKNOB,
  hitTestFaceplate,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

function sampleTrack(index: number): UnifiedTrack {
  return {
    id: `subsonic:${index}`,
    source: "subsonic",
    title: `Track ${index}`,
    artists: ["Artist"],
    album: "Album",
    durationMs: 180_000,
    artworkUrl: null,
    playable: true,
    playbackRef: { subsonicId: String(index) },
  };
}

function snapshot(
  patch: Partial<PlaybackSnapshot> = {}
): Readonly<PlaybackSnapshot> {
  const actions = {
    canPlay: true,
    canPause: true,
    canNext: true,
    canPrevious: true,
    canSeek: true,
    canToggleShuffle: true,
    canStop: true,
    canSelect: true,
    canQueue: true,
    ...(patch.actions ?? {}),
  };
  return {
    revision: 1,
    entries: [
      { id: "occ-1", track: sampleTrack(1) },
      { id: "occ-2", track: sampleTrack(2) },
    ],
    currentId: "occ-1",
    playing: false,
    buffering: false,
    position: 0,
    duration: 180,
    shuffle: false,
    ...patch,
    error: patch.error ?? null,
    actions,
  };
}

function touchPointForNormalized(
  nx: number,
  ny: number,
  layout: ReturnType<typeof computeDashboardLayout>
) {
  return {
    x: layout.offsetX + nx * BASE_W * layout.scale,
    y: layout.offsetY + ny * BASE_H * layout.scale,
  };
}

describe("dashboard scaling and touch mapping", () => {
  it("selects dashboard only in landscape", () => {
    expect(selectLayoutMode(390, 844)).toBe("portrait");
    expect(selectLayoutMode(844, 390)).toBe("dashboard");
    expect(selectLayoutMode(500, 500)).toBe("portrait");
  });

  it("contain-fits 1559x503 with centered letterbox offsets", () => {
    const wide = computeDashboardLayout(1400, 400);
    expect(wide.scale).toBeCloseTo(400 / BASE_H, 8);
    expect(wide.contentWidth).toBeCloseTo(BASE_W * wide.scale, 5);
    expect(wide.contentHeight).toBeCloseTo(400, 5);
    expect(wide.offsetX).toBeCloseTo((1400 - wide.contentWidth) / 2, 5);
    expect(wide.offsetY).toBeCloseTo(0, 5);

    const tall = computeDashboardLayout(1000, 500);
    expect(tall.scale).toBeCloseTo(1000 / BASE_W, 8);
    expect(tall.offsetX).toBeCloseTo(0, 5);
    expect(tall.offsetY).toBeCloseTo((500 - BASE_H * tall.scale) / 2, 5);
    expect(tall.screenRect.x).toBeCloseTo(
      tall.offsetX + 0.32 * BASE_W * tall.scale,
      4
    );
    expect(tall.screenRect.y).toBeCloseTo(
      tall.offsetY + 0.3117 * BASE_H * tall.scale,
      4
    );
  });

  it("inverts offsets/scale for normalized touches and rejects letterboxes", () => {
    const layout = computeDashboardLayout(1400, 400);
    const rdmCenter = touchPointForNormalized(0.746, 0.807, layout);
    expect(mapTouchToControl(rdmCenter.x, rdmCenter.y, layout)?.control).toBe("RDM");

    const rightNav = touchPointForNormalized(
      RKNOB.cx + 0.045,
      RKNOB.cy,
      layout
    );
    const nav = mapTouchToControl(rightNav.x, rightNav.y, layout);
    expect(nav).toEqual({ control: "NAV", data: NAV_RIGHT });

    expect(mapTouchToControl(layout.offsetX - 3, layout.offsetY + 20, layout)).toBeNull();
    expect(mapTouchToControl(layout.width - 1, layout.height - 1, layout)).toBeNull();
    expect(mapTouchToControl(Number.NaN, 10, layout)).toBeNull();
  });

  it("maps all 18 Geometry controls to non-overlapping accessible targets", () => {
    const layout = computeDashboardLayout(1200, 500);
    const targets = buildAccessibleTargets(layout, snapshot());
    expect(targets).toHaveLength(18);

    for (let i = 0; i < targets.length; i++) {
      const a = targets[i]!.box;
      expect(a.width).toBeGreaterThan(0);
      expect(a.height).toBeGreaterThan(0);
      for (let j = i + 1; j < targets.length; j++) {
        const b = targets[j]!.box;
        const overlap =
          Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 0.01 &&
          Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 0.01;
        expect(overlap).toBe(false);
      }
    }

    const rdm = targets.find((target) => target.control.control === "RDM");
    expect(rdm?.selected).toBe(false);
    const presets = targets.filter((target) => target.control.control === "PRESET");
    expect(presets).toHaveLength(PRESETS_X.length);
    expect(presets[0]?.box.x).toBeCloseTo(
      layout.offsetX + (PRESETS_X[0]! - 0.0339) * BASE_W * layout.scale,
      4
    );
    expect(presets[0]?.box.y).toBeGreaterThan(0);
    expect(PRESETS_Y).toBeCloseTo(0.807, 6);
  });
});

describe("dashboard transport and RDM dispatch mapping", () => {
  it("maps transport, shuffle and preset slots to controller commands", () => {
    const paused = snapshot();
    expect(controlAction({ control: "TA" }, paused)).toEqual({
      kind: "command",
      command: { type: "play" },
      label: "Play",
    });
    expect(controlAction({ control: "NAV_CENTER" }, paused).kind).toBe("command");

    const playing = snapshot({ playing: true });
    expect(controlAction({ control: "TA" }, playing)).toMatchObject({
      kind: "command",
      command: { type: "pause" },
    });
    expect(controlAction({ control: "SOURCE" }, paused)).toMatchObject({
      kind: "command",
      command: { type: "stop" },
    });
    expect(controlAction({ control: "TEXT" }, paused)).toMatchObject({
      kind: "command",
      command: { type: "previous" },
    });
    expect(controlAction({ control: "DISPLAY" }, paused)).toMatchObject({
      kind: "command",
      command: { type: "next" },
    });
    expect(controlAction({ control: "ENT" }, paused)).toMatchObject({
      kind: "command",
      command: { type: "next" },
    });

    expect(controlAction({ control: "RDM" }, paused)).toMatchObject({
      kind: "command",
      command: { type: "shuffle", enabled: true },
      label: "Shuffle off",
    });
    const shuffled = snapshot({ shuffle: true });
    expect(controlAction({ control: "RDM" }, shuffled)).toMatchObject({
      kind: "command",
      command: { type: "shuffle", enabled: false },
      label: "Shuffle on",
    });
    const shuffledTargets = buildAccessibleTargets(
      computeDashboardLayout(1000, 400),
      shuffled
    );
    expect(
      shuffledTargets.find((target) => target.control.control === "RDM")?.selected
    ).toBe(true);

    expect(controlAction({ control: "NAV", data: NAV_RIGHT }, paused)).toMatchObject({
      kind: "command",
      command: { type: "next" },
    });
    expect(controlAction({ control: "NAV", data: NAV_LEFT }, paused)).toMatchObject({
      kind: "command",
      command: { type: "previous" },
    });
    expect(controlAction({ control: "NAV", data: NAV_DOWN }, paused).kind).toBe("disabled");
    expect(controlAction({ control: "NAV", data: NAV_UP }, paused).kind).toBe("disabled");
    expect(controlAction({ control: "PRESET", data: 1 }, paused)).toMatchObject({
      kind: "command",
      command: { type: "select", id: "occ-2" },
    });
    expect(controlAction({ control: "PRESET", data: 9 }, paused).kind).toBe("disabled");
    expect(controlAction({ control: "VOLUME" }, paused).kind).toBe("disabled");
  });

  it("disables unsupported or empty actions cleanly", () => {
    const none = snapshot({
      entries: [],
      currentId: null,
      actions: {
        canPlay: false,
        canPause: false,
        canNext: false,
        canPrevious: false,
        canSeek: false,
        canToggleShuffle: false,
        canStop: false,
        canSelect: false,
        canQueue: false,
      },
    });
    expect(controlAction({ control: "TA" }, none).kind).toBe("disabled");
    expect(controlAction({ control: "TEXT" }, none).kind).toBe("disabled");
    expect(controlAction({ control: "DISPLAY" }, none).kind).toBe("disabled");
    expect(controlAction({ control: "SOURCE" }, none).kind).toBe("disabled");
    expect(controlAction({ control: "RDM" }, none).kind).toBe("disabled");
    expect(controlAction({ control: "PRESET", data: 0 }, none).kind).toBe("disabled");
  });
});

describe("OEL ticker and synthetic frame bounds", () => {
  it("scrolls elapsed-time ticker and wraps after text + gap leave the view", () => {
    expect(computeTickerOffset(0, 50, 100, 32, 10)).toBe(100);
    expect(computeTickerOffset(1000, 50, 100, 32, 10)).toBeCloseTo(68, 8);
    expect(computeTickerOffset(2500, 50, 100, 32, 10)).toBeCloseTo(20, 8);
    expect(computeTickerOffset(4000, 50, 100, 32, 10)).toBeCloseTo(-28, 8);
    // Span = 100 + 50 + 10 = 160 px; after 5 s at 32 px/s the ticker wraps.
    expect(computeTickerOffset(5000, 50, 100, 32, 10)).toBeCloseTo(100, 8);
    expect(computeTickerOffset(-100, 50, 100, 32, 10)).toBe(100);
  });

  it("decodes valid synthetic clips and wraps/clamps frame indices", () => {
    const clip = createSyntheticClip(4);
    expect(clip.width).toBe(256);
    expect(clip.height).toBe(64);
    expect(clip.frames).toHaveLength(4);

    const session = new OelClipSession(clip, { cacheLimit: 3 });
    expect(session.clampIndex(-1)).toBe(3);
    expect(session.clampIndex(9)).toBe(1);
    const layers = session.getFrameLayers(-1);
    expect(layers.length).toBeGreaterThan(0);
    expect(layers.length).toBeLessThanOrEqual(7);
    for (const layer of layers) {
      expect(layer.intensity).toBeGreaterThanOrEqual(1);
      expect(layer.intensity).toBeLessThanOrEqual(7);
      expect(layer.path).toMatch(/^(?:M\d+ \d+h\d+v1h-\d+z)+$/);
      for (const match of layer.path.matchAll(/M(\d+) (\d+)h(\d+)/g)) {
        const x = Number(match[1]);
        const y = Number(match[2]);
        const width = Number(match[3]);
        expect(Number.isInteger(x)).toBe(true);
        expect(Number.isInteger(y)).toBe(true);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThan(64);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x + width).toBeLessThanOrEqual(256);
      }
    }

    for (let i = 0; i < 6; i++) session.getFrameLayers(i);
    expect(session.cacheSize).toBeLessThanOrEqual(3);
    session.dispose();
    expect(session.cacheSize).toBe(0);
    expect(session.getFrameLayers(0)).toEqual([]);
  });

  it("decodes a real synthetic encoded clip and rejects malformed input", () => {
    const frame = new Uint8ClampedArray(8 * 4 * 4);
    frame.fill(255);
    const encoded = encodeLkd([frame], 8, 4, "synthetic.bmp");
    expect(validateLkdInput(encoded)).toEqual({ frameCount: 1 });
    const decoded = decodeOelClip(encoded);
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(4);

    const badMagic = new Uint8Array(32);
    badMagic.set([0, 0, 0, 0]);
    expect(() => validateLkdInput(badMagic)).toThrow(/invalid zLKD/i);

    const badGzip = new Uint8Array(24);
    badGzip.set([0x7a, 0x4c, 0x4b, 0x44], 0);
    badGzip[16] = 1;
    expect(() => validateLkdInput(badGzip)).toThrow(/gzip/i);

    const tooManyFrames = new Uint8Array(24);
    tooManyFrames.set([0x7a, 0x4c, 0x4b, 0x44], 0);
    tooManyFrames[16] = 0xff;
    tooManyFrames[17] = 0xff;
    tooManyFrames[18] = 0xff;
    tooManyFrames[19] = 0xff;
    tooManyFrames[20] = 0x1f;
    tooManyFrames[21] = 0x8b;
    expect(() => validateLkdInput(tooManyFrames)).toThrow(/frames/i);

    expect(() =>
      validateLkdInput(new Uint8Array(MAX_LKD_INPUT_BYTES + 1))
    ).toThrow(/too large/i);

    const fallback = createOelClipSession(badMagic);
    expect(fallback.fallback).toBe(true);
    expect(fallback.error).toMatch(/invalid zLKD/i);
    expect(fallback.frameCount).toBe(12);

    const defaultFallback = createOelClipSession(null);
    expect(defaultFallback.fallback).toBe(true);
    expect(defaultFallback.frameCount).toBe(12);
  });

  it("caps cadence at 15 fps and skips missed frames by elapsed time", () => {
    expect(oelFrameIndex(1000, 12, 80, 15)).toBe(0);
    expect(oelFrameIndex(880, 12, 80, 15)).toBe(11);
    expect(oelFrameIndex(1030, 12, 10, 60)).toBe(3);
    expect(oelFrameIndex(Number.NaN, 12, 80, 15)).toBe(0);
  });

  it("schedules on elapsed time, pauses/resumes, and disposes cleanly", () => {
    let now = 0;
    let nextId = 0;
    const timers = new Map<number, () => void>();
    const frames: number[] = [];
    const scheduler = new OelFrameScheduler({
      fps: 60,
      now: () => now,
      setTimer: (handler) => {
        const id = ++nextId;
        timers.set(id, handler);
        return id;
      },
      clearTimer: (handle) => {
        timers.delete(Number(handle));
      },
      onFrame: (elapsed) => frames.push(elapsed),
    });
    const runNext = () => {
      const entry = timers.entries().next().value as [number, () => void] | undefined;
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1]();
      return true;
    };

    expect(scheduler.intervalMs).toBeCloseTo(1000 / 15, 8);
    scheduler.start();
    expect(scheduler.isActive).toBe(true);
    expect(timers.size).toBe(1);

    now = 1000;
    expect(runNext()).toBe(true);
    expect(frames).toEqual([1000]);
    expect(oelFrameIndex(frames[0]!, 12, 80, 15)).toBe(0);
    expect(timers.size).toBe(1);

    scheduler.pause();
    expect(scheduler.isActive).toBe(false);
    expect(timers.size).toBe(0);
    now = 5000;
    expect(runNext()).toBe(false);

    scheduler.resume();
    expect(scheduler.isActive).toBe(true);
    expect(timers.size).toBe(1);
    expect(runNext()).toBe(true);
    expect(frames).toEqual([1000, 1000]);

    scheduler.dispose();
    expect(timers.size).toBe(0);
    expect(scheduler.isActive).toBe(false);
    scheduler.resume();
    scheduler.start();
    expect(timers.size).toBe(0);
  });

  it("renders uppercase pixel text paths only for integer cells", () => {
    const path = buildPixelTextPath("CAROZERRA 123");
    expect(path).toMatch(/^M\d+ \d+h\d+v1h-\d+z/);
    expect(buildPixelTextPath("")).toBe("");
    expect(hitTestFaceplate(0, 0)).toBeNull();
  });
});

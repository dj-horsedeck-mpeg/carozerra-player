import {
  BASE_H,
  BASE_W,
  CONTROL_BOXES,
  NAV_LEFT,
  NAV_RIGHT,
  PRESETS_X,
  PRESETS_Y,
  PRESET_HH,
  PRESET_HW,
  SCREEN_RECT,
  hitTestFaceplate,
  type ControlHit,
  type ControlId,
  type NormalizedBox,
} from "@carozerra/core/mobile";

import type { Command, PlaybackSnapshot } from "../playback/controller";

export type LayoutMode = "portrait" | "dashboard";

export interface DashboardLayout {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly screenRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface DashboardActionEnabled {
  readonly kind: "command";
  readonly command: Command;
  readonly label: string;
}

export interface DashboardActionDisabled {
  readonly kind: "disabled";
  readonly reason: string;
  readonly label: string;
}

export type DashboardAction = DashboardActionEnabled | DashboardActionDisabled;

export interface DashboardAccessibleTarget {
  readonly control: ControlHit;
  readonly label: string;
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly action: DashboardAction;
  readonly selected?: boolean;
}

function positiveDimension(value: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Orientation branch used by the root app component. */
export function selectLayoutMode(width: number, height: number): LayoutMode {
  const w = positiveDimension(width, 1);
  const h = positiveDimension(height, 1);
  return w > h ? "dashboard" : "portrait";
}

/**
 * Contain-fit the 1559 x 503 dashboard inside the available viewport with
 * centered letterbox offsets. All geometry remains normalized to the reference
 * grid; touches are inverted through the same scale and offsets.
 */
export function computeDashboardLayout(
  width: number,
  height: number
): DashboardLayout {
  const w = positiveDimension(width, BASE_W);
  const h = positiveDimension(height, BASE_H);
  const scale = Math.min(w / BASE_W, h / BASE_H);
  const contentWidth = BASE_W * scale;
  const contentHeight = BASE_H * scale;
  const offsetX = (w - contentWidth) / 2;
  const offsetY = (h - contentHeight) / 2;
  return {
    width: w,
    height: h,
    scale,
    offsetX,
    offsetY,
    contentWidth,
    contentHeight,
    screenRect: {
      x: offsetX + SCREEN_RECT.x * BASE_W * scale,
      y: offsetY + SCREEN_RECT.y * BASE_H * scale,
      width: SCREEN_RECT.w * BASE_W * scale,
      height: SCREEN_RECT.h * BASE_H * scale,
    },
  };
}

/** Map a container-local touch to a faceplate hit; letterbox taps return null. */
export function mapTouchToControl(
  x: number,
  y: number,
  layout: DashboardLayout
): ControlHit | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (
    x < layout.offsetX ||
    y < layout.offsetY ||
    x > layout.offsetX + layout.contentWidth ||
    y > layout.offsetY + layout.contentHeight
  ) {
    return null;
  }
  const bx = (x - layout.offsetX) / layout.scale;
  const by = (y - layout.offsetY) / layout.scale;
  if (bx < 0 || by < 0 || bx > BASE_W || by > BASE_H) return null;
  return hitTestFaceplate(bx, by);
}

function disabled(label: string, reason: string): DashboardActionDisabled {
  return { kind: "disabled", label, reason };
}

function playPauseAction(snapshot: PlaybackSnapshot): DashboardAction {
  if (snapshot.playing || snapshot.buffering) {
    if (!snapshot.actions.canPause) {
      return disabled("Pause", "Playback cannot be paused.");
    }
    return { kind: "command", command: { type: "pause" }, label: "Pause" };
  }
  if (!snapshot.actions.canPlay) {
    return disabled("Play", "Nothing is queued to play.");
  }
  return { kind: "command", command: { type: "play" }, label: "Play" };
}

function nextAction(snapshot: PlaybackSnapshot): DashboardAction {
  if (!snapshot.actions.canNext) {
    return disabled("Next track", "No next track is available.");
  }
  return { kind: "command", command: { type: "next" }, label: "Next track" };
}

function previousAction(snapshot: PlaybackSnapshot): DashboardAction {
  if (!snapshot.actions.canPrevious) {
    return disabled("Previous track", "No previous track is available.");
  }
  return {
    kind: "command",
    command: { type: "previous" },
    label: "Previous track",
  };
}

export function controlAction(
  hit: ControlHit,
  snapshot: Readonly<PlaybackSnapshot>
): DashboardAction {
  switch (hit.control) {
    case "TA":
    case "NAV_CENTER":
      return playPauseAction(snapshot);
    case "SOURCE":
      if (!snapshot.actions.canStop) {
        return disabled("Stop", "Playback is already stopped.");
      }
      return { kind: "command", command: { type: "stop" }, label: "Stop" };
    case "TEXT":
      return previousAction(snapshot);
    case "DISPLAY":
    case "ENT":
      return nextAction(snapshot);
    case "RDM":
      if (!snapshot.actions.canToggleShuffle) {
        return disabled("Shuffle", "Queue is empty.");
      }
      return {
        kind: "command",
        command: { type: "shuffle", enabled: !snapshot.shuffle },
        label: snapshot.shuffle ? "Shuffle on" : "Shuffle off",
      };
    case "NAV":
      if (hit.data === NAV_RIGHT) return nextAction(snapshot);
      if (hit.data === NAV_LEFT) return previousAction(snapshot);
      return disabled("Navigation", "This direction is not mapped.");
    case "VOLUME":
      return disabled("Volume", "Volume is controlled from system media.");
    case "PRESET": {
      const index =
        typeof hit.data === "number" && Number.isFinite(hit.data)
          ? Math.floor(hit.data)
          : -1;
      const label = `Queue slot ${index + 1}`;
      if (index < 0 || index >= snapshot.entries.length) {
        return disabled(label, "That queue slot is empty.");
      }
      if (!snapshot.actions.canSelect) {
        return disabled(label, "Queue entries cannot be selected.");
      }
      const entry = snapshot.entries[index]!;
      return {
        kind: "command",
        command: { type: "select", id: entry.id },
        label: `Play ${entry.track.title}`,
      };
    }
    default:
      return disabled("Control", "Not mapped on the phone dashboard.");
  }
}

const CONTROL_LABELS: Partial<Record<ControlId, string>> = {
  TA: "Play / pause",
  SOURCE: "Stop",
  TEXT: "Previous track",
  DISPLAY: "Next track",
  EQ: "Equalizer",
  AUDIO: "Audio settings",
  FUNCTION: "Function",
  OPEN: "Open",
  BAND: "Band",
  ENT: "Next track",
  EQEX: "Equalizer preset",
  RDM: "Shuffle",
  VOLUME: "Volume",
  NAV: "Navigation",
  NAV_CENTER: "Play / pause",
};

function baseLabel(hit: ControlHit): string {
  if (hit.control === "PRESET") {
    return `Queue slot ${(hit.data ?? 0) + 1}`;
  }
  return CONTROL_LABELS[hit.control] ?? hit.control;
}

function boxToView(
  box: NormalizedBox,
  layout: DashboardLayout
): DashboardAccessibleTarget["box"] {
  const width = box.hw * 2 * BASE_W * layout.scale;
  const height = box.hh * 2 * BASE_H * layout.scale;
  const x = layout.offsetX + (box.cx - box.hw) * BASE_W * layout.scale;
  const y = layout.offsetY + (box.cy - box.hh) * BASE_H * layout.scale;
  return { x, y, width, height };
}

/**
 * All 18 rectangular Geometry controls (12 buttons + 6 presets) become
 * non-overlapping accessible press targets in viewport pixels.
 */
export function buildAccessibleTargets(
  layout: DashboardLayout,
  snapshot: Readonly<PlaybackSnapshot>
): readonly DashboardAccessibleTarget[] {
  const targets: DashboardAccessibleTarget[] = [];
  for (const [control, box] of CONTROL_BOXES) {
    const hit: ControlHit = { control };
    const action = controlAction(hit, snapshot);
    const target: DashboardAccessibleTarget = {
      control: hit,
      label: baseLabel(hit),
      box: boxToView(box, layout),
      action,
      ...(control === "RDM" ? { selected: snapshot.shuffle } : {}),
    };
    targets.push(target);
  }
  for (let index = 0; index < PRESETS_X.length; index++) {
    const control: ControlHit = { control: "PRESET", data: index };
    const action = controlAction(control, snapshot);
    targets.push({
      control,
      label: baseLabel(control),
      box: boxToView(
        {
          cx: PRESETS_X[index]!,
          cy: PRESETS_Y,
          hw: PRESET_HW,
          hh: PRESET_HH,
        },
        layout
      ),
      action,
    });
  }
  return targets;
}

/**
 * Time-based horizontal ticker offset. Text starts at the right viewport edge,
 * scrolls left at `speedPxPerSec`, and wraps after text + gap leave the screen.
 */
export function computeTickerOffset(
  elapsedMs: number,
  textWidth: number,
  viewportWidth: number,
  speedPxPerSec = 24,
  gap = 16
): number {
  const width = Math.max(0, Number.isFinite(textWidth) ? textWidth : 0);
  const viewport = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1);
  const speed = Math.max(0, Number.isFinite(speedPxPerSec) ? speedPxPerSec : 0);
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : 0);
  const span = viewport + width + safeGap;
  if (span <= 0) return viewport;
  const elapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const distance = ((elapsed / 1000) * speed) % span;
  return viewport - distance;
}

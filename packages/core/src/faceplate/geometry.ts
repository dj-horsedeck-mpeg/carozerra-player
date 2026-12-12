export const BASE_W = 1559;
export const BASE_H = 503;

export type ControlId =
  | "TA"
  | "VOLUME"
  | "DISPLAY"
  | "TEXT"
  | "FUNCTION"
  | "AUDIO"
  | "NAV"
  | "NAV_CENTER"
  | "OPEN"
  | "BAND"
  | "ENT"
  | "EQEX"
  | "PRESET"
  | "EQ"
  | "SOURCE"
  | "RDM";

export type NavDirection = 0 | 1 | 2 | 3; // 0: right, 1: down, 2: left, 3: up
export const NAV_RIGHT: NavDirection = 0;
export const NAV_DOWN: NavDirection = 1;
export const NAV_LEFT: NavDirection = 2;
export const NAV_UP: NavDirection = 3;

export interface ControlHit {
  control: ControlId;
  data?: number;
}

export interface NormalizedBox {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
}

export const SCREEN_RECT = {
  x: 0.32,
  y: 0.3117,
  w: 0.3658,
  h: 0.3213,
} as const;

export const LKNOB = {
  cx: 0.143,
  cy: 0.499,
  hitRadius: 0.0629,
  discRx: 0.0475,
  discRy: 0.0822,
} as const;

export const RKNOB = {
  cx: 0.8743,
  cy: 0.5089,
  hitRadius: 0.0657,
  centerHitRadius: 0.028,
} as const;

export const PRESETS_Y = 0.807;
export const PRESETS_X = [
  0.3194, 0.3903, 0.4606, 0.5309, 0.6017, 0.6735,
] as const;
export const PRESET_HW = 0.0339;
export const PRESET_HH = 0.0533;

/**
 * 17-control normalized DEH-P7600MP hitbox table (matching Geometry.kt).
 * Order matters: rectangular edge buttons take precedence over knob circles
 * (e.g., ENT wedge overlaps the nav ring corner).
 */
export const CONTROL_BOXES: ReadonlyArray<readonly [ControlId, NormalizedBox]> = [
  ["TA", { cx: 0.08, cy: 0.263, hw: 0.023, hh: 0.067 }],
  ["SOURCE", { cx: 0.08, cy: 0.72, hw: 0.023, hh: 0.065 }],
  ["TEXT", { cx: 0.25, cy: 0.415, hw: 0.0308, hh: 0.0497 }],
  ["DISPLAY", { cx: 0.25, cy: 0.6, hw: 0.0308, hh: 0.0497 }],
  ["EQ", { cx: 0.182, cy: 0.81, hw: 0.042, hh: 0.035 }],
  ["AUDIO", { cx: 0.7525, cy: 0.418, hw: 0.0308, hh: 0.0497 }],
  ["FUNCTION", { cx: 0.7525, cy: 0.6082, hw: 0.0308, hh: 0.0497 }],
  ["OPEN", { cx: 0.893, cy: 0.207, hw: 0.015, hh: 0.033 }],
  ["BAND", { cx: 0.948, cy: 0.2797, hw: 0.039, hh: 0.0675 }],
  ["ENT", { cx: 0.948, cy: 0.725, hw: 0.042, hh: 0.055 }],
  ["EQEX", { cx: 0.82, cy: 0.807, hw: 0.036, hh: 0.03 }],
  ["RDM", { cx: 0.746, cy: 0.807, hw: 0.032, hh: 0.035 }],
];

/** Pure hit-test in 1559x503 faceplate space. */
export function hitTestFaceplate(bx: number, by: number): ControlHit | null {
  for (const [control, b] of CONTROL_BOXES) {
    if (
      Math.abs(bx - b.cx * BASE_W) <= b.hw * BASE_W &&
      Math.abs(by - b.cy * BASE_H) <= b.hh * BASE_H
    ) {
      return { control };
    }
  }

  const rx = RKNOB.cx * BASE_W;
  const ry = RKNOB.cy * BASE_H;
  const rd = Math.hypot(bx - rx, by - ry);
  if (rd <= RKNOB.centerHitRadius * BASE_W) {
    return { control: "NAV_CENTER" };
  }
  if (rd <= RKNOB.hitRadius * BASE_W) {
    const a = (Math.atan2(by - ry, bx - rx) * 180) / Math.PI;
    let dir: NavDirection = NAV_UP;
    if (a >= -45 && a < 45) dir = NAV_RIGHT;
    else if (a >= 45 && a < 135) dir = NAV_DOWN;
    else if (a >= 135 || a < -135) dir = NAV_LEFT;
    return { control: "NAV", data: dir };
  }

  const lx = LKNOB.cx * BASE_W;
  const ly = LKNOB.cy * BASE_H;
  if (Math.hypot(bx - lx, by - ly) <= LKNOB.hitRadius * BASE_W) {
    return { control: "VOLUME" };
  }

  for (let i = 0; i < PRESETS_X.length; i++) {
    const px = PRESETS_X[i]!;
    if (
      Math.abs(bx - px * BASE_W) <= PRESET_HW * BASE_W &&
      Math.abs(by - PRESETS_Y * BASE_H) <= PRESET_HH * BASE_H
    ) {
      return { control: "PRESET", data: i };
    }
  }

  return null;
}

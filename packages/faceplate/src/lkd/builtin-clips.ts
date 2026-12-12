import { encodeLkd, decodeLkd, type LkdClip } from "./decoder.js";

const W = 256;
const H = 64;
const FRAMES = 60;

// Classic blue-OEL cyan phosphor palette
const CYAN: readonly [number, number, number] = [18, 224, 255];
const DEEP_CYAN: readonly [number, number, number] = [7, 118, 145];
const WHITE: readonly [number, number, number] = [235, 252, 255];

function makeFrame(
  draw: (x: number, y: number, f: number) => readonly [number, number, number] | null
): Uint8ClampedArray[] {
  const frames: Uint8ClampedArray[] = [];
  for (let f = 0; f < FRAMES; f++) {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const px = draw(x, y, f);
        const i = (y * W + x) * 4;
        if (px) {
          rgba[i] = px[0];
          rgba[i + 1] = px[1];
          rgba[i + 2] = px[2];
        }
        rgba[i + 3] = 255;
      }
    }
    frames.push(rgba);
  }
  return frames;
}

export interface BuiltinClipMeta {
  id: string;
  title: string;
  lkdBytes: Uint8Array;
}

let cachedClips: BuiltinClipMeta[] | null = null;

/**
 * Six original MIT-licensed procedural 60-frame 256x64 `.lkd` clips
 * encoded and decoded through the real `.lkd` binary pipeline.
 */
export function getBuiltinLkdBytes(): BuiltinClipMeta[] {
  if (cachedClips) return cachedClips;

  const definitions: Array<{
    id: string;
    title: string;
    draw: (x: number, y: number, f: number) => readonly [number, number, number] | null;
  }> = [
    {
      id: "cyber-horizon.lkd",
      title: "Cyber Horizon",
      draw: (x, y, f) => {
        const horizon = 28;
        const t = (f / FRAMES) * Math.PI * 2;
        // Twin retro mountain ridges scrolling gently
        const ridge =
          horizon -
          Math.floor(
            6 * Math.abs(Math.sin((x + f * 2) * 0.035)) +
              3 * Math.cos((x - f) * 0.07)
          );
        if (y === ridge) return WHITE;
        if (y > ridge && y < horizon) return DEEP_CYAN;
        // Perspective highway grid below horizon
        if (y >= horizon) {
          const dy = y - horizon + 1;
          const z = 48 / dy + (f / FRAMES) * 3;
          const gridZ = Math.abs((z % 1) - 0.5) < 0.08;
          const roadX = (x - W / 2) / (dy * 0.18 + 1);
          const gridX = Math.abs(roadX % 6) < 0.35;
          if (y === horizon || gridZ || gridX) {
            return dy < 6 && Math.sin(t) > 0 ? WHITE : CYAN;
          }
        }
        return null;
      },
    },
    {
      id: "oel-pulse-waves.lkd",
      title: "Pulse Waves",
      draw: (x, y, f) => {
        const phase = (f / FRAMES) * Math.PI * 2;
        const y1 = 32 + Math.round(18 * Math.sin(x * 0.055 + phase));
        const y2 = 32 + Math.round(12 * Math.sin(x * 0.09 - phase * 2));
        if (Math.abs(y - y1) <= 1) return WHITE;
        if (Math.abs(y - y2) <= 1) return CYAN;
        if (y > Math.min(y1, y2) && y < Math.max(y1, y2) && (x + y + f) % 3 === 0) {
          return DEEP_CYAN;
        }
        return null;
      },
    },
    {
      id: "starfield-cruise.lkd",
      title: "Starfield Cruise",
      draw: (x, y, f) => {
        const cx = W / 2;
        const cy = H / 2;
        const dx = x - cx;
        const dy = (y - cy) * 2.2;
        const dist = Math.hypot(dx, dy);
        if (dist < 4) return null;
        const angle = Math.atan2(dy, dx);
        const ray = Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 28);
        const speed = ((ray * 17 + 7) % 5) + 2;
        const rMod = (dist - ((f * speed) % 90) + 90) % 45;
        if (rMod < 4 && Math.abs(((angle + Math.PI) * 28) / (2 * Math.PI) - ray - 0.5) < 0.14) {
          return dist > 45 ? WHITE : CYAN;
        }
        return null;
      },
    },
    {
      id: "spectrum-cascade.lkd",
      title: "Spectrum Cascade",
      draw: (x, y, f) => {
        const band = Math.floor(x / 8);
        if (x % 8 === 0 || x % 8 === 7) return null;
        const phase = (f / FRAMES) * Math.PI * 2 + band * 0.45;
        const height = 10 + Math.round(44 * (0.5 + 0.5 * Math.sin(phase) * Math.cos(phase * 0.5)));
        const rowFromBottom = H - 1 - y;
        if (rowFromBottom > height) return null;
        if (rowFromBottom === height || rowFromBottom === height - 1) return WHITE;
        if (rowFromBottom % 3 === 0) return null;
        return rowFromBottom > 38 ? CYAN : DEEP_CYAN;
      },
    },
    {
      id: "phosphor-tunnel.lkd",
      title: "Phosphor Tunnel",
      draw: (x, y, f) => {
        const dx = Math.abs(x - W / 2);
        const dy = Math.abs(y - H / 2) * 3.2;
        const ring = Math.max(dx, dy);
        const mod = (ring - f * 2 + 120) % 20;
        if (mod < 2) return ring < 36 ? WHITE : CYAN;
        if (mod < 4 && (x + y) % 2 === 0) return DEEP_CYAN;
        return null;
      },
    },
    {
      id: "ocean-cruiser.lkd",
      title: "Ocean Cruiser",
      draw: (x, y, f) => {
        const phase = (f / FRAMES) * Math.PI * 2;
        // Moon / sun disc
        const mx = 200;
        const my = 18;
        if (Math.hypot(x - mx, (y - my) * 1.4) <= 10) {
          return y % 3 === 0 ? DEEP_CYAN : WHITE;
        }
        // Jumping dolphin-like arc silhouette
        const jumpX = ((f * 4.2) % (W + 40)) - 20;
        const jumpY = 38 - Math.round(20 * Math.sin((f / FRAMES) * Math.PI));
        if (Math.hypot(x - jumpX, (y - jumpY) * 1.6) <= 6) return WHITE;
        // Ocean ripples
        const wave = 40 + Math.round(2 * Math.sin(x * 0.08 + phase));
        if (y === wave) return WHITE;
        if (y > wave && (y - wave) % 4 === 0 && Math.sin(x * 0.12 - phase + y) > 0.2) {
          return CYAN;
        }
        if (y > wave + 6 && (x + y + f) % 7 === 0) return DEEP_CYAN;
        return null;
      },
    },
  ];

  cachedClips = definitions.map((d) => ({
    id: d.id,
    title: d.title,
    lkdBytes: encodeLkd(makeFrame(d.draw), W, H, d.id.replace(".lkd", ".bmp")),
  }));
  return cachedClips;
}

export function loadBuiltinClips(): LkdClip[] {
  return getBuiltinLkdBytes().map((entry) =>
    decodeLkd(entry.lkdBytes, entry.id)
  );
}

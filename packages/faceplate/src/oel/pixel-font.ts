// Original MIT-licensed 4x5 pixel bitmap glyphs (row-major 4-bit bitmasks, 5 rows high).
// Drawn on 256x64 OEL frame buffers without redistributing any non-MIT font files.

const GLYPHS: Record<string, readonly [number, number, number, number, number]> = {
  " ": [0b0000, 0b0000, 0b0000, 0b0000, 0b0000],
  A: [0b0110, 0b1001, 0b1111, 0b1001, 0b1001],
  B: [0b1110, 0b1001, 0b1110, 0b1001, 0b1110],
  C: [0b0111, 0b1000, 0b1000, 0b1000, 0b0111],
  D: [0b1110, 0b1001, 0b1001, 0b1001, 0b1110],
  E: [0b1111, 0b1000, 0b1110, 0b1000, 0b1111],
  F: [0b1111, 0b1000, 0b1110, 0b1000, 0b1000],
  G: [0b0111, 0b1000, 0b1011, 0b1001, 0b0111],
  H: [0b1001, 0b1001, 0b1111, 0b1001, 0b1001],
  I: [0b1110, 0b0100, 0b0100, 0b0100, 0b1110],
  J: [0b0001, 0b0001, 0b0001, 0b1001, 0b0110],
  K: [0b1001, 0b1010, 0b1100, 0b1010, 0b1001],
  L: [0b1000, 0b1000, 0b1000, 0b1000, 0b1111],
  M: [0b1001, 0b1111, 0b1111, 0b1001, 0b1001],
  N: [0b1001, 0b1101, 0b1011, 0b1001, 0b1001],
  O: [0b0110, 0b1001, 0b1001, 0b1001, 0b0110],
  P: [0b1110, 0b1001, 0b1110, 0b1000, 0b1000],
  Q: [0b0110, 0b1001, 0b1001, 0b1011, 0b0111],
  R: [0b1110, 0b1001, 0b1110, 0b1010, 0b1001],
  S: [0b0111, 0b1000, 0b0110, 0b0001, 0b1110],
  T: [0b1111, 0b0100, 0b0100, 0b0100, 0b0100],
  U: [0b1001, 0b1001, 0b1001, 0b1001, 0b0110],
  V: [0b1001, 0b1001, 0b1001, 0b0110, 0b0110],
  W: [0b1001, 0b1001, 0b1111, 0b1111, 0b1001],
  X: [0b1001, 0b0110, 0b0110, 0b0110, 0b1001],
  Y: [0b1001, 0b1001, 0b0110, 0b0100, 0b0100],
  Z: [0b1111, 0b0010, 0b0100, 0b1000, 0b1111],
  "0": [0b0110, 0b1011, 0b1101, 0b1001, 0b0110],
  "1": [0b0100, 0b1100, 0b0100, 0b0100, 0b1110],
  "2": [0b1110, 0b0001, 0b0110, 0b1000, 0b1111],
  "3": [0b1110, 0b0001, 0b0110, 0b0001, 0b1110],
  "4": [0b1001, 0b1001, 0b1111, 0b0001, 0b0001],
  "5": [0b1111, 0b1000, 0b1110, 0b0001, 0b1110],
  "6": [0b0111, 0b1000, 0b1110, 0b1001, 0b0110],
  "7": [0b1111, 0b0001, 0b0010, 0b0100, 0b0100],
  "8": [0b0110, 0b1001, 0b0110, 0b1001, 0b0110],
  "9": [0b0110, 0b1001, 0b0111, 0b0001, 0b1110],
  ":": [0b0000, 0b0100, 0b0000, 0b0100, 0b0000],
  "-": [0b0000, 0b0000, 0b1110, 0b0000, 0b0000],
  ".": [0b0000, 0b0000, 0b0000, 0b0000, 0b0100],
  ",": [0b0000, 0b0000, 0b0000, 0b0100, 0b1000],
  "/": [0b0001, 0b0010, 0b0100, 0b1000, 0b0000],
  "+": [0b0000, 0b0100, 0b1110, 0b0100, 0b0000],
  "%": [0b1001, 0b0010, 0b0100, 0b1001, 0b0000],
  "(": [0b0010, 0b0100, 0b0100, 0b0100, 0b0010],
  ")": [0b0100, 0b0010, 0b0010, 0b0010, 0b0100],
  "|": [0b0100, 0b0100, 0b0100, 0b0100, 0b0100],
  ">": [0b1000, 0b0100, 0b0010, 0b0100, 0b1000],
  "!": [0b0100, 0b0100, 0b0100, 0b0000, 0b0100],
  "_": [0b0000, 0b0000, 0b0000, 0b0000, 0b1111],
  "*": [0b1010, 0b0100, 0b1010, 0b0000, 0b0000],
};

export function measurePixelText(text: string, scale = 1): number {
  if (!text.length) return 0;
  return text.length * 5 * scale - scale;
}

export function drawPixelText(
  rgba: Uint8ClampedArray,
  bufW: number,
  bufH: number,
  text: string,
  x0: number,
  y0: number,
  color: readonly [number, number, number],
  scale = 1,
  clip?: { left: number; top: number; right: number; bottom: number }
): void {
  const upper = text.toUpperCase();
  const cLeft = clip?.left ?? 0;
  const cTop = clip?.top ?? 0;
  const cRight = clip?.right ?? bufW;
  const cBottom = clip?.bottom ?? bufH;

  let cursorX = Math.round(x0);
  const startY = Math.round(y0);

  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i]!;
    const rows = GLYPHS[ch] ?? GLYPHS[" "]!;
    for (let r = 0; r < 5; r++) {
      const bits = rows[r]!;
      for (let col = 0; col < 4; col++) {
        if (((bits >> (3 - col)) & 1) === 0) continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = startY + r * scale + sy;
          if (py < cTop || py >= cBottom) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = cursorX + col * scale + sx;
            if (px < cLeft || px >= cRight) continue;
            const idx = (py * bufW + px) * 4;
            rgba[idx] = color[0];
            rgba[idx + 1] = color[1];
            rgba[idx + 2] = color[2];
            rgba[idx + 3] = 255;
          }
        }
      }
    }
    cursorX += 5 * scale;
  }
}

export function fillRectRgba(
  rgba: Uint8ClampedArray,
  bufW: number,
  bufH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: readonly [number, number, number]
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bufW, Math.ceil(x + w));
  const y1 = Math.min(bufH, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const idx = (py * bufW + px) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = 255;
    }
  }
}

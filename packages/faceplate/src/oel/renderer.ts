import { drawPixelText, fillRectRgba, measurePixelText } from "./pixel-font.js";

export const OEL_WIDTH = 256;
export const OEL_HEIGHT = 64;

const OEL_CYAN: readonly [number, number, number] = [18, 224, 255];
const OEL_DIM: readonly [number, number, number] = [10, 58, 72];
const OEL_BLACK: readonly [number, number, number] = [0, 0, 0];

export interface OelHudState {
  displayMode: 0 | 1 | 2; // 0: clean clip, 1: clock, 2: clock + clip/source info
  textLineEnabled: boolean;
  scrollText: string;
  scrollOffsetPx: number;
  clockText: string;
  sourceLabel: string;
  clipTitle: string;
  glow: boolean;
  glowIntensity: 0 | 1 | 2;
  scanlines: boolean;
  metersEnabled: boolean;
  meterLevels: readonly [number, number]; // 0..1 L/R
  indicators: {
    eqEx?: boolean;
    muted?: boolean;
    paused?: boolean;
    rdm?: boolean;
  };
  flashMessage?: string | null;
}

/**
 * Nearest-neighbor "contain" resample of any `.lkd` frame resolution (e.g. 256x64,
 * 192x48, 128x33, 256x48, 96x96, 64x66) into the fixed 256x64 OEL framebuffer.
 */
export function fitFrameToOel(
  baseFrame: Uint8ClampedArray,
  srcWidth = OEL_WIDTH,
  srcHeight = OEL_HEIGHT
): Uint8ClampedArray {
  if (
    srcWidth === OEL_WIDTH &&
    srcHeight === OEL_HEIGHT &&
    baseFrame.length === OEL_WIDTH * OEL_HEIGHT * 4
  ) {
    return new Uint8ClampedArray(baseFrame);
  }
  const out = new Uint8ClampedArray(OEL_WIDTH * OEL_HEIGHT * 4);
  for (let i = 3; i < out.length; i += 4) out[i] = 255;

  if (srcWidth <= 0 || srcHeight <= 0 || baseFrame.length < srcWidth * srcHeight * 4) {
    return out;
  }

  const scale = Math.min(OEL_WIDTH / srcWidth, OEL_HEIGHT / srcHeight);
  const dstW = Math.max(1, Math.round(srcWidth * scale));
  const dstH = Math.max(1, Math.round(srcHeight * scale));
  const ox = Math.floor((OEL_WIDTH - dstW) / 2);
  const oy = Math.floor((OEL_HEIGHT - dstH) / 2);

  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(srcHeight - 1, Math.floor((dy * srcHeight) / dstH));
    const ty = oy + dy;
    if (ty < 0 || ty >= OEL_HEIGHT) continue;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(srcWidth - 1, Math.floor((dx * srcWidth) / dstW));
      const tx = ox + dx;
      if (tx < 0 || tx >= OEL_WIDTH) continue;
      const srcIdx = (sy * srcWidth + sx) * 4;
      const dstIdx = (ty * OEL_WIDTH + tx) * 4;
      out[dstIdx] = baseFrame[srcIdx]!;
      out[dstIdx + 1] = baseFrame[srcIdx + 1]!;
      out[dstIdx + 2] = baseFrame[srcIdx + 2]!;
      out[dstIdx + 3] = 255;
    }
  }
  return out;
}

/**
 * Composite a `.lkd` animation frame with discrete-cell OEL HUD overlays
 * on black cutouts (clock, source/track text ticker, L/R peak meters, indicators).
 */
export function compositeOelFrame(
  baseFrame: Uint8ClampedArray,
  hud: OelHudState,
  peakHold: { left: number; right: number } = { left: 0, right: 0 },
  srcSize?: { width: number; height: number }
): Uint8ClampedArray {
  const out = fitFrameToOel(
    baseFrame,
    srcSize?.width ?? OEL_WIDTH,
    srcSize?.height ?? OEL_HEIGHT
  );

  // 1. Clock & source/clip metadata (top-left, compact so .lkd animation stays unobstructed)
  if (hud.displayMode >= 1) {
    const cw = measurePixelText(hud.clockText, 1);
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, 2, 2, cw + 4, 7, OEL_BLACK);
    drawPixelText(out, OEL_WIDTH, OEL_HEIGHT, hud.clockText, 4, 3, OEL_CYAN, 1);
  }
  if (hud.displayMode >= 2) {
    const meta = `${hud.sourceLabel} ${hud.clipTitle}`.trim();
    const mw = Math.min(180, measurePixelText(meta, 1));
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, 2, 10, mw + 4, 7, OEL_BLACK);
    drawPixelText(out, OEL_WIDTH, OEL_HEIGHT, meta, 4, 11, OEL_CYAN, 1, {
      left: 3,
      top: 10,
      right: 196,
      bottom: 18,
    });
  }

  // 2. 10-segment L/R audio level meters (top-right)
  if (hud.metersEnabled) {
    const mx = 210;
    const my = 4;
    const mw = 42;
    const mh = 35;
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, mx - 2, my - 2, mw + 4, mh + 4, OEL_BLACK);

    const levels = [hud.meterLevels[0], hud.meterLevels[1]] as const;
    peakHold.left =
      levels[0] > peakHold.left
        ? levels[0]
        : Math.max(0, peakHold.left - 0.02);
    peakHold.right =
      levels[1] > peakHold.right
        ? levels[1]
        : Math.max(0, peakHold.right - 0.02);
    const peaks = [peakHold.left, peakHold.right] as const;

    const segments = 10;
    const segH = 3;
    for (let ch = 0; ch < 2; ch++) {
      const bx = mx + ch * 22;
      const litCount = Math.round(Math.max(0, Math.min(1, levels[ch]!)) * segments);
      const peakSeg = segments - Math.round(Math.max(0, Math.min(1, peaks[ch]!)) * segments);
      for (let s = 0; s < segments; s++) {
        const sy = my + s * 3 + Math.floor(s / 3);
        const isLit = segments - s <= litCount;
        fillRectRgba(
          out,
          OEL_WIDTH,
          OEL_HEIGHT,
          bx,
          sy,
          18,
          segH - 1,
          isLit ? OEL_CYAN : OEL_DIM
        );
        if (s === peakSeg && peaks[ch]! > 0.02) {
          fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, bx, sy, 18, 1, [235, 252, 255]);
        }
      }
    }
  }

  // 3. Status indicators (compact top-right or right side below meters)
  const badges: string[] = [];
  if (hud.indicators.rdm) badges.push("RDM");
  if (hud.indicators.muted) badges.push("MUTE");
  if (hud.indicators.paused) badges.push("PAUSE");
  if (badges.length) {
    const text = badges.join(" ");
    const bw = measurePixelText(text, 1);
    const bx = OEL_WIDTH - bw - 6;
    const by = hud.metersEnabled ? 42 : 3;
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, bx - 2, by - 1, bw + 4, 7, OEL_BLACK);
    drawPixelText(out, OEL_WIDTH, OEL_HEIGHT, text, bx, by, OEL_CYAN, 1);
  }

  // 4. Scrolling track title / text ticker (bottom bar)
  if (hud.textLineEnabled && hud.scrollText.trim()) {
    const line = `${hud.scrollText}      `;
    const lw = Math.max(1, measurePixelText(line, 1));
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, 0, 54, OEL_WIDTH, 10, OEL_BLACK);
    const off = ((hud.scrollOffsetPx % lw) + lw) % lw;
    let x = 4 - off;
    while (x < OEL_WIDTH) {
      drawPixelText(out, OEL_WIDTH, OEL_HEIGHT, line, x, 56, OEL_CYAN, 1, {
        left: 4,
        top: 55,
        right: OEL_WIDTH - 4,
        bottom: 63,
      });
      x += lw + 5;
    }
  }

  // 5. Transient flash banner (volume / source / preset feedback)
  if (hud.flashMessage) {
    const msg = hud.flashMessage;
    const fw = Math.min(OEL_WIDTH - 16, measurePixelText(msg, 2));
    const fx = Math.round((OEL_WIDTH - fw) / 2);
    const fy = 24;
    fillRectRgba(out, OEL_WIDTH, OEL_HEIGHT, fx - 5, fy - 3, fw + 10, 16, OEL_BLACK);
    drawPixelText(out, OEL_WIDTH, OEL_HEIGHT, msg, fx, fy, [235, 252, 255], 2, {
      left: 6,
      top: fy,
      right: OEL_WIDTH - 6,
      bottom: fy + 11,
    });
  }

  return out;
}

/**
 * Render a 256x64 RGBA buffer onto a 2D canvas in either crisp clean mode
 * or Pioneer phosphor glow mode (bloom + horizontal scanlines).
 */
export function renderOelCanvas(
  ctx: CanvasRenderingContext2D,
  frameRgba: Uint8ClampedArray,
  scratchCanvas: HTMLCanvasElement,
  bloomCanvas: HTMLCanvasElement,
  options: { glow: boolean; glowIntensity: 0 | 1 | 2; scanlines: boolean }
): void {
  const { width, height } = ctx.canvas;
  if (width <= 0 || height <= 0) return;

  scratchCanvas.width = OEL_WIDTH;
  scratchCanvas.height = OEL_HEIGHT;
  const sctx = scratchCanvas.getContext("2d");
  if (!sctx) return;

  const imgData = sctx.createImageData(OEL_WIDTH, OEL_HEIGHT);
  imgData.data.set(frameRgba);
  sctx.putImageData(imgData, 0, 0);

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#03070b";
  ctx.fillRect(0, 0, width, height);

  // Crisp discrete OEL cells
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scratchCanvas, 0, 0, width, height);

  // Phosphor bloom pass (1/3 scale smooth downscale + screen blend)
  if (options.glow && options.glowIntensity > 0) {
    bloomCanvas.width = Math.max(1, Math.floor(OEL_WIDTH / 3));
    bloomCanvas.height = Math.max(1, Math.floor(OEL_HEIGHT / 3));
    const bctx = bloomCanvas.getContext("2d");
    if (bctx) {
      bctx.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
      bctx.imageSmoothingEnabled = true;
      bctx.drawImage(
        scratchCanvas,
        0,
        0,
        bloomCanvas.width,
        bloomCanvas.height
      );

      ctx.imageSmoothingEnabled = true;
      ctx.globalCompositeOperation = "screen";
      const passes =
        options.glowIntensity === 2 ? [0.85, 0.5] : [0.45];
      for (const alpha of passes) {
        ctx.globalAlpha = alpha;
        ctx.drawImage(bloomCanvas, 0, 0, width, height);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }
  }

  // Horizontal scanlines (~1 band per OEL row)
  if (options.scanlines) {
    const step = Math.max(2, height / OEL_HEIGHT);
    ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
    for (let y = 0; y < height; y += step) {
      ctx.fillRect(0, y, width, 1);
    }
  }

  ctx.restore();
}

import {
  BASE_H,
  BASE_W,
  CONTROL_BOXES,
  LKNOB,
  PRESETS_X,
  PRESETS_Y,
  PRESET_HH,
  PRESET_HW,
  RKNOB,
  SCREEN_RECT,
  hitTestFaceplate,
  type ControlHit,
} from "@carozerra/core";
import { prettyClipName } from "../lkd/catalog.js";
import type { LkdClip } from "../lkd/decoder.js";
import {
  OEL_HEIGHT,
  OEL_WIDTH,
  compositeOelFrame,
  fitFrameToOel,
  renderOelCanvas,
  type OelHudState,
} from "../oel/renderer.js";
import { buildFaceplateSvg } from "../svg/faceplate-svg.js";

export interface FaceplateWidgetCallbacks {
  onControl: (hit: ControlHit) => void;
  onVolumeChange: (volumePct: number) => void;
  onDragWindow?: (dx: number, dy: number) => void;
  onDropFiles?: (files: FileList) => void;
}

const DEH_P7600MP_CROP = { x: 22, y: 204, w: 1559, h: 503 } as const;

function controlsEqual(a: ControlHit | null, b: ControlHit | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.control === b.control && a.data === b.data;
}

function getHitHighlightBox(
  hit: ControlHit
): { cx: number; cy: number; rx: number; ry: number; round?: boolean } | null {
  if (hit.control === "VOLUME") {
    return {
      cx: LKNOB.cx * BASE_W,
      cy: LKNOB.cy * BASE_H,
      rx: LKNOB.hitRadius * BASE_W,
      ry: LKNOB.hitRadius * BASE_W,
      round: true,
    };
  }
  if (hit.control === "NAV_CENTER") {
    return {
      cx: RKNOB.cx * BASE_W,
      cy: RKNOB.cy * BASE_H,
      rx: RKNOB.centerHitRadius * BASE_W * 1.15,
      ry: RKNOB.centerHitRadius * BASE_W * 1.15,
      round: true,
    };
  }
  if (hit.control === "NAV") {
    return {
      cx: RKNOB.cx * BASE_W,
      cy: RKNOB.cy * BASE_H,
      rx: RKNOB.hitRadius * BASE_W,
      ry: RKNOB.hitRadius * BASE_W,
      round: true,
    };
  }
  if (hit.control === "PRESET" && typeof hit.data === "number") {
    const px = PRESETS_X[hit.data];
    if (px != null) {
      return {
        cx: px * BASE_W,
        cy: PRESETS_Y * BASE_H,
        rx: PRESET_HW * BASE_W,
        ry: PRESET_HH * BASE_H,
      };
    }
  }
  for (const [ctrl, b] of CONTROL_BOXES) {
    if (ctrl === hit.control) {
      return {
        cx: b.cx * BASE_W,
        cy: b.cy * BASE_H,
        rx: b.hw * BASE_W,
        ry: b.hh * BASE_H,
      };
    }
  }
  return null;
}

export class FaceplateWidget {
  private readonly svgHost: HTMLDivElement;
  private readonly skinCanvas: HTMLCanvasElement;
  private readonly skinCtx: CanvasRenderingContext2D;
  private skinBaseCanvas: HTMLCanvasElement | null = null;
  private knobCanvas: HTMLCanvasElement | null = null;
  private hasSkinImage = false;
  private skinLoadToken = 0;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scratchCanvas: HTMLCanvasElement;
  private readonly bloomCanvas: HTMLCanvasElement;
  private readonly helpEl: HTMLDivElement;

  private clips: LkdClip[] = [];
  private clipIndex = 0;
  private frameIndex = 0;
  private fps = 16;
  private lastTick = 0;
  private rafId = 0;

  private volume = 75;
  private hoveredHit: ControlHit | null = null;
  private pressedHit: ControlHit | null = null;
  private draggingKnob = false;
  private dragStartAngle = 0;
  private dragStartVol = 75;
  private draggingWindow = false;
  private dragWinStart = { x: 0, y: 0 };

  private hud: OelHudState = {
    displayMode: 0,
    textLineEnabled: true,
    scrollText: "",
    scrollOffsetPx: 0,
    clockText: "12:00",
    sourceLabel: "LOCAL",
    clipTitle: "CYBER HORIZON",
    glow: true,
    glowIntensity: 2,
    scanlines: true,
    metersEnabled: false,
    meterLevels: [0, 0],
    indicators: { eqEx: true },
    flashMessage: null,
  };

  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private helpTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly peakHold = { left: 0, right: 0 };

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: FaceplateWidgetCallbacks
  ) {
    container.style.position = "relative";
    container.style.userSelect = "none";

    this.svgHost = document.createElement("div");
    this.svgHost.style.width = "100%";
    this.svgHost.style.height = "100%";
    this.svgHost.innerHTML = buildFaceplateSvg(this.volume);
    container.appendChild(this.svgHost);

    this.skinCanvas = document.createElement("canvas");
    this.skinCanvas.width = BASE_W;
    this.skinCanvas.height = BASE_H;
    this.skinCanvas.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none;border-radius:10px;";
    container.appendChild(this.skinCanvas);
    const sctx = this.skinCanvas.getContext("2d");
    if (!sctx) throw new Error("2D canvas context unavailable for faceplate skin");
    this.skinCtx = sctx;

    this.canvas = document.createElement("canvas");
    this.canvas.width = 570;
    this.canvas.height = 162;
    this.canvas.style.position = "absolute";
    this.canvas.style.left = `${SCREEN_RECT.x * 100}%`;
    this.canvas.style.top = `${SCREEN_RECT.y * 100}%`;
    this.canvas.style.width = `${SCREEN_RECT.w * 100}%`;
    this.canvas.style.height = `${SCREEN_RECT.h * 100}%`;
    this.canvas.style.borderRadius = "4px";
    this.canvas.style.pointerEvents = "none";
    this.canvas.style.boxShadow = "inset 0 0 8px rgba(0, 0, 0, 0.85)";
    container.appendChild(this.canvas);

    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;

    this.scratchCanvas = document.createElement("canvas");
    this.bloomCanvas = document.createElement("canvas");

    this.helpEl = this.createHelpOverlay();
    container.appendChild(this.helpEl);

    this.bindInput();
  }

  /**
   * Render a photorealistic Pioneer DEH-P7600MP skin (or custom user PNG/WebP).
   * Pass `null` to revert to the MIT-clean SVG vector faceplate.
   */
  setSkinImage(src: string | null): void {
    const token = ++this.skinLoadToken;
    if (!src) {
      this.hasSkinImage = false;
      this.skinBaseCanvas = null;
      this.knobCanvas = null;
      this.skinCanvas.style.display = "none";
      this.svgHost.style.display = "block";
      return;
    }

    const img = new Image();
    img.onload = () => {
      if (token !== this.skinLoadToken) return;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (!nw || !nh) return;

      const base = document.createElement("canvas");
      base.width = BASE_W;
      base.height = BASE_H;
      const bctx = base.getContext("2d");
      if (!bctx) return;

      bctx.save();
      bctx.beginPath();
      bctx.roundRect(0, 0, BASE_W, BASE_H, 10);
      bctx.clip();

      if (nw === 1600 && nh === 893) {
        bctx.drawImage(
          img,
          DEH_P7600MP_CROP.x,
          DEH_P7600MP_CROP.y,
          DEH_P7600MP_CROP.w,
          DEH_P7600MP_CROP.h,
          0,
          0,
          BASE_W,
          BASE_H
        );
      } else {
        bctx.drawImage(img, 0, 0, nw, nh, 0, 0, BASE_W, BASE_H);
      }
      bctx.restore();

      // Extract circular rotating volume knob disc from the base image
      const cx = LKNOB.cx * BASE_W;
      const cy = LKNOB.cy * BASE_H;
      const rx = LKNOB.discRx * BASE_W;
      const ry = LKNOB.discRy * BASE_H;
      const knobSize = Math.ceil(Math.max(rx, ry) * 2);
      const knob = document.createElement("canvas");
      knob.width = knobSize;
      knob.height = knobSize;
      const kctx = knob.getContext("2d");
      if (kctx) {
        kctx.save();
        kctx.beginPath();
        kctx.ellipse(knobSize / 2, knobSize / 2, rx, ry, 0, 0, Math.PI * 2);
        kctx.clip();
        kctx.drawImage(
          base,
          cx - knobSize / 2,
          cy - knobSize / 2,
          knobSize,
          knobSize,
          0,
          0,
          knobSize,
          knobSize
        );
        kctx.restore();
      }

      this.skinBaseCanvas = base;
      this.knobCanvas = knob;
      this.hasSkinImage = true;
      this.svgHost.style.display = "none";
      this.skinCanvas.style.display = "block";
      this.drawSkinCanvas();
    };
    img.onerror = () => {
      if (token !== this.skinLoadToken) return;
      this.setSkinImage(null);
    };
    img.src = src;
  }

  isSkinLoaded(): boolean {
    return this.hasSkinImage;
  }

  private drawSkinCanvas(): void {
    if (!this.hasSkinImage || !this.skinBaseCanvas) return;
    const ctx = this.skinCtx;
    ctx.clearRect(0, 0, BASE_W, BASE_H);
    ctx.drawImage(this.skinBaseCanvas, 0, 0);

    // Draw rotating left metallic volume knob
    if (this.knobCanvas) {
      const cx = LKNOB.cx * BASE_W;
      const cy = LKNOB.cy * BASE_H;
      const ang = ((-140 + (this.volume / 100) * 280) * Math.PI) / 180;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(ang);
      ctx.drawImage(
        this.knobCanvas,
        -this.knobCanvas.width / 2,
        -this.knobCanvas.height / 2
      );
      ctx.restore();
    }

    // Subtle Pioneer backlit RDM badge near (0.746, 0.807)
    const rdmBox = CONTROL_BOXES.find(([id]) => id === "RDM")?.[1];
    if (rdmBox) {
      const rx = rdmBox.cx * BASE_W;
      const ry = rdmBox.cy * BASE_H;
      const rdmActive = Boolean(this.hud.indicators.rdm);
      const rdmHovered = this.hoveredHit?.control === "RDM";
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(rx - 28, ry - 12, 56, 24, 5);
      ctx.fillStyle = rdmActive
        ? "rgba(10, 48, 62, 0.88)"
        : "rgba(10, 14, 18, 0.72)";
      ctx.fill();
      ctx.lineWidth = rdmActive || rdmHovered ? 1.5 : 1;
      ctx.strokeStyle = rdmActive
        ? "rgba(18, 224, 255, 0.92)"
        : rdmHovered
          ? "rgba(18, 224, 255, 0.65)"
          : "rgba(140, 175, 195, 0.32)";
      ctx.stroke();
      ctx.font = "700 12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = rdmActive ? "#12e0ff" : "#9db8c7";
      ctx.fillText("RDM", rx, ry + 0.5);
      ctx.restore();
    }

    // Subtle hover / active glow on interactive controls
    const targetHit = this.pressedHit ?? this.hoveredHit;
    if (targetHit) {
      const box = getHitHighlightBox(targetHit);
      if (box) {
        const isPress = Boolean(this.pressedHit);
        ctx.save();
        ctx.beginPath();
        if (box.round) {
          ctx.arc(box.cx, box.cy, box.rx, 0, Math.PI * 2);
        } else {
          ctx.roundRect(
            box.cx - box.rx,
            box.cy - box.ry,
            box.rx * 2,
            box.ry * 2,
            8
          );
        }
        ctx.fillStyle = isPress
          ? "rgba(18, 224, 255, 0.24)"
          : "rgba(18, 224, 255, 0.12)";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = isPress
          ? "rgba(18, 224, 255, 0.9)"
          : "rgba(18, 224, 255, 0.55)";
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private createHelpOverlay(): HTMLDivElement {
    const el = document.createElement("div");
    el.style.cssText = `
      position:absolute; inset:8% 10%; display:none; z-index:20;
      background:rgba(8,12,16,0.93); border:1.5px solid rgba(18,224,255,0.65);
      border-radius:14px; padding:14px 18px; color:#d6e2ea;
      font-family:system-ui,sans-serif; font-size:12px; line-height:1.45;
      box-shadow:0 10px 30px rgba(0,0,0,0.6); overflow:auto;
    `;
    el.innerHTML = `
      <div style="color:#12e0ff;font-weight:700;letter-spacing:1.2px;margin-bottom:8px;">
        CAROZERRA — CONTROLS (F1 / OPEN TOGGLE)
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 18px;">
        <div><b style="color:#12e0ff">LEFT KNOB</b> Drag/Scroll → Volume</div>
        <div><b style="color:#12e0ff">NAV ◀ ▶</b> Prev / Next Track</div>
        <div><b style="color:#12e0ff">NAV ●</b> Play / Pause (Space)</div>
        <div><b style="color:#12e0ff">NAV ▲ ▼</b> Animation Speed</div>
        <div><b style="color:#12e0ff">PRESET 1-6</b> Pinned .lkd Clips</div>
        <div><b style="color:#12e0ff">RDM / S</b> Shuffle + Jump Random</div>
        <div><b style="color:#12e0ff">ENT / L</b> Library & Playlists</div>
        <div><b style="color:#12e0ff">OPEN / G</b> Animation & Skin Picker</div>
        <div><b style="color:#12e0ff">FUNC / F</b> Toggle OEL Glow</div>
        <div><b style="color:#12e0ff">EQ / EQ-EX</b> Glow / Scanlines</div>
        <div><b style="color:#12e0ff">DISP / TEXT</b> HUD Clock / Ticker</div>
        <div><b style="color:#12e0ff">AUDIO / SOURCE</b> Meters / Source</div>
        <div><b style="color:#12e0ff">BAND / Esc</b> Close Drawer / Quit App</div>
      </div>
    `;
    el.addEventListener("click", () => this.hideHelp());
    return el;
  }

  setClips(clips: LkdClip[], preserveName = true): void {
    const curName = preserveName ? this.clips[this.clipIndex]?.name : undefined;
    this.clips = [...clips];
    let nextIdx = curName ? this.clips.findIndex((c) => c.name === curName) : -1;
    if (nextIdx < 0) nextIdx = 0;
    this.clipIndex = nextIdx;
    this.frameIndex = 0;
    if (this.clips[this.clipIndex]) {
      this.hud.clipTitle = prettyClipName(this.clips[this.clipIndex]!.name).toUpperCase();
    }
  }

  getClips(): readonly LkdClip[] {
    return this.clips;
  }

  getClipIndex(): number {
    return this.clipIndex;
  }

  getFps(): number {
    return this.fps;
  }

  getHudState(): Readonly<OelHudState> {
    return this.hud;
  }

  addCustomClip(clip: LkdClip, select = true): void {
    const existing = this.clips.findIndex((c) => c.name === clip.name);
    if (existing >= 0) {
      this.clips[existing] = clip;
      if (select) this.selectClip(existing);
    } else {
      this.clips.push(clip);
      if (select) this.selectClip(this.clips.length - 1);
    }
  }

  selectClip(index: number, silent = false): void {
    if (!this.clips.length) return;
    this.clipIndex = ((index % this.clips.length) + this.clips.length) % this.clips.length;
    this.frameIndex = 0;
    const clip = this.clips[this.clipIndex]!;
    this.hud.clipTitle = prettyClipName(clip.name).toUpperCase();
    if (!silent) {
      this.flash(this.hud.clipTitle);
    }
  }

  selectClipByName(name: string, silent = false): boolean {
    const idx = this.clips.findIndex((c) => c.name === name);
    if (idx < 0) return false;
    this.selectClip(idx, silent);
    return true;
  }

  cycleClip(delta: number): void {
    this.selectClip(this.clipIndex + delta);
  }

  adjustFps(delta: number): void {
    this.fps = Math.max(4, Math.min(30, this.fps + delta));
    this.flash(`${this.fps} FPS`);
  }

  setFps(fps: number): void {
    this.fps = Math.max(4, Math.min(30, Math.round(fps)));
  }

  toggleGlow(): void {
    this.hud.glow = !this.hud.glow;
    this.flash(this.hud.glow ? "GLOW ON" : "GLOW OFF");
  }

  cycleGlowIntensity(): void {
    this.hud.glowIntensity = (((this.hud.glowIntensity + 1) % 3) as 0 | 1 | 2);
    this.flash(
      `GLOW ${this.hud.glowIntensity === 0 ? "OFF" : this.hud.glowIntensity === 1 ? "SOFT" : "FULL"}`
    );
  }

  toggleScanlines(): void {
    this.hud.scanlines = !this.hud.scanlines;
    this.hud.indicators.eqEx = this.hud.scanlines;
    this.flash(this.hud.scanlines ? "SCANLINES ON" : "SCANLINES OFF");
  }

  cycleDisplayMode(): void {
    this.hud.displayMode = (((this.hud.displayMode + 1) % 3) as 0 | 1 | 2);
    const label =
      this.hud.displayMode === 0
        ? "DISP: CLEAN"
        : this.hud.displayMode === 1
          ? "DISP: CLOCK"
          : "DISP: FULL HUD";
    this.flash(label, 900);
  }

  toggleTextLine(): void {
    this.hud.textLineEnabled = !this.hud.textLineEnabled;
    this.flash(this.hud.textLineEnabled ? "TEXT ON" : "TEXT OFF", 900);
  }

  toggleMeters(): void {
    this.hud.metersEnabled = !this.hud.metersEnabled;
    this.flash(this.hud.metersEnabled ? "METERS ON" : "METERS OFF");
  }

  setVolume(volPct: number): void {
    this.volume = Math.max(0, Math.min(100, Math.round(volPct)));
    const knob = this.svgHost.querySelector("#fp-volume-knob");
    if (knob) {
      const lkx = (LKNOB.cx * BASE_W).toFixed(1);
      const lky = (LKNOB.cy * BASE_H).toFixed(1);
      const angle = (-140 + (this.volume / 100) * 280).toFixed(1);
      knob.setAttribute("transform", `translate(${lkx}, ${lky}) rotate(${angle})`);
    }
    this.drawSkinCanvas();
  }

  setShuffleActive(active: boolean): void {
    this.hud.indicators = { ...this.hud.indicators, rdm: active };
    const btn = this.svgHost.querySelector("#fp-rdm-btn");
    if (btn) btn.classList.toggle("active", active);
    this.drawSkinCanvas();
  }

  updateHud(patch: Partial<OelHudState>): void {
    Object.assign(this.hud, patch);
  }

  flash(msg: string, ms = 1400): void {
    this.hud.flashMessage = msg.toUpperCase();
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.hud.flashMessage = null;
    }, ms);
  }

  showHelp(autoHideMs = 0): void {
    this.helpEl.style.display = "block";
    if (this.helpTimer) clearTimeout(this.helpTimer);
    if (autoHideMs > 0) {
      this.helpTimer = setTimeout(() => this.hideHelp(), autoHideMs);
    }
  }

  hideHelp(): void {
    this.helpEl.style.display = "none";
    if (this.helpTimer) {
      clearTimeout(this.helpTimer);
      this.helpTimer = null;
    }
  }

  isHelpOpen(): boolean {
    return this.helpEl.style.display === "block";
  }

  toggleHelp(): void {
    if (this.isHelpOpen()) this.hideHelp();
    else this.showHelp();
  }

  start(): void {
    if (this.rafId) return;
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
      if (now - this.lastTick < 1000 / this.fps) return;
      this.lastTick = now;

      const d = new Date();
      this.hud.clockText = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
      if (this.hud.textLineEnabled) {
        this.hud.scrollOffsetPx = (this.hud.scrollOffsetPx + 2) % 2048;
      }

      const clip = this.clips[this.clipIndex];
      const baseFrame =
        clip?.frames[this.frameIndex] ?? new Uint8ClampedArray(OEL_WIDTH * OEL_HEIGHT * 4);
      if (clip && clip.frameCount > 0) {
        this.frameIndex = (this.frameIndex + 1) % clip.frameCount;
      }

      const composited = compositeOelFrame(
        baseFrame,
        this.hud,
        this.peakHold,
        clip ? { width: clip.width, height: clip.height } : undefined
      );
      renderOelCanvas(this.ctx, composited, this.scratchCanvas, this.bloomCanvas, {
        glow: this.hud.glow,
        glowIntensity: this.hud.glowIntensity,
        scanlines: this.hud.scanlines,
      });
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  private toFaceplateSpace(clientX: number, clientY: number): [number, number] {
    const rect = this.container.getBoundingClientRect();
    const s = Math.min(rect.width / BASE_W, rect.height / BASE_H);
    const fw = BASE_W * s;
    const fh = BASE_H * s;
    const ox = rect.left + (rect.width - fw) / 2;
    const oy = rect.top + (rect.height - fh) / 2;
    return [(clientX - ox) / s, (clientY - oy) / s];
  }

  private bindInput(): void {
    this.container.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (this.isHelpOpen()) {
        this.hideHelp();
        return;
      }
      const [bx, by] = this.toFaceplateSpace(e.clientX, e.clientY);
      const hit = hitTestFaceplate(bx, by);
      if (!hit) {
        this.draggingWindow = true;
        this.dragWinStart = { x: e.screenX, y: e.screenY };
        this.container.setPointerCapture(e.pointerId);
        return;
      }
      this.pressedHit = hit;
      this.drawSkinCanvas();

      if (hit.control === "VOLUME") {
        this.draggingKnob = true;
        this.dragStartAngle =
          (Math.atan2(by - LKNOB.cy * BASE_H, bx - LKNOB.cx * BASE_W) * 180) /
          Math.PI;
        this.dragStartVol = this.volume;
        this.container.setPointerCapture(e.pointerId);
        return;
      }
      this.callbacks.onControl(hit);
    });

    this.container.addEventListener("pointermove", (e) => {
      if (this.draggingKnob) {
        const [bx, by] = this.toFaceplateSpace(e.clientX, e.clientY);
        const a =
          (Math.atan2(by - LKNOB.cy * BASE_H, bx - LKNOB.cx * BASE_W) * 180) /
          Math.PI;
        let delta = a - this.dragStartAngle;
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        const nextVol = Math.max(
          0,
          Math.min(100, Math.round(this.dragStartVol + (delta / 280) * 100))
        );
        if (nextVol !== this.volume) {
          this.setVolume(nextVol);
          this.flash(`VOL ${nextVol}%`, 900);
          this.callbacks.onVolumeChange(nextVol);
        }
        return;
      }
      if (this.draggingWindow) {
        const dx = e.screenX - this.dragWinStart.x;
        const dy = e.screenY - this.dragWinStart.y;
        this.dragWinStart = { x: e.screenX, y: e.screenY };
        this.callbacks.onDragWindow?.(dx, dy);
        return;
      }
      const [bx, by] = this.toFaceplateSpace(e.clientX, e.clientY);
      const hit = hitTestFaceplate(bx, by);
      this.container.style.cursor = hit ? "pointer" : "grab";
      if (!controlsEqual(hit, this.hoveredHit)) {
        this.hoveredHit = hit;
        this.container.title =
          hit?.control === "BAND"
            ? "BAND: Close drawer / Quit app (Esc)"
            : "";
        this.drawSkinCanvas();
      }
    });

    const clearPress = () => {
      this.draggingKnob = false;
      this.draggingWindow = false;
      if (this.pressedHit) {
        this.pressedHit = null;
        this.drawSkinCanvas();
      }
    };

    this.container.addEventListener("pointerup", clearPress);
    this.container.addEventListener("pointercancel", clearPress);
    this.container.addEventListener("pointerleave", () => {
      if (this.hoveredHit || this.pressedHit) {
        this.hoveredHit = null;
        this.pressedHit = null;
        this.container.title = "";
        this.drawSkinCanvas();
      }
    });

    this.container.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const nextVol = Math.max(
          0,
          Math.min(100, this.volume + (e.deltaY < 0 ? 4 : -4))
        );
        this.setVolume(nextVol);
        this.flash(`VOL ${nextVol}%`, 900);
        this.callbacks.onVolumeChange(nextVol);
      },
      { passive: false }
    );

    this.container.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    });

    this.container.addEventListener("drop", (e) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      this.callbacks.onDropFiles?.(e.dataTransfer.files);
    });
  }
}

/**
 * Draw any decoded `.lkd` clip frame onto a thumbnail canvas (`256x64` scaled cleanly).
 */
export function drawClipThumbnailFrame(
  ctx: CanvasRenderingContext2D,
  clip: LkdClip,
  frameIdx = 0
): void {
  const frame = clip.frames[frameIdx % Math.max(1, clip.frameCount)];
  if (!frame) return;
  const fitted = fitFrameToOel(frame, clip.width, clip.height);
  const off = document.createElement("canvas");
  off.width = OEL_WIDTH;
  off.height = OEL_HEIGHT;
  const octx = off.getContext("2d");
  if (!octx) return;
  const imgData = octx.createImageData(OEL_WIDTH, OEL_HEIGHT);
  imgData.data.set(fitted);
  octx.putImageData(imgData, 0, 0);

  ctx.save();
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.fillStyle = "#03070b";
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.restore();
}

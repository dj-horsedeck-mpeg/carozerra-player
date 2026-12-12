import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BASE_H, BASE_W, SCREEN_RECT } from "@carozerra/core";
import {
  ALL_KNOWN_CLIP_FILES,
  OEL_HEIGHT,
  OEL_WIDTH,
  buildFaceplateSvg,
  clipCategoryOf,
  compositeOelFrame,
  decodeLkd,
  encodeLkd,
  fitFrameToOel,
  getBuiltinLkdBytes,
  loadBuiltinClips,
  prettyClipName,
} from "../index.js";

describe(".lkd binary decoder & 60-frame (256x64) extraction", () => {
  it("extracts 60 frames of 256x64 RGBA pixels from all 6 built-in .lkd clips", () => {
    const rawClips = getBuiltinLkdBytes();
    expect(rawClips).toHaveLength(6);

    const clips = loadBuiltinClips();
    for (const clip of clips) {
      expect(clip.width).toBe(256);
      expect(clip.height).toBe(64);
      expect(clip.frameCount).toBe(60);
      expect(clip.frames).toHaveLength(60);
      expect(clip.frames[0]?.length).toBe(256 * 64 * 4);
      // Verify alpha channel is opaque and animation has lit pixels
      let litPixels = 0;
      for (let i = 0; i < clip.frames[0]!.length; i += 4) {
        if (clip.frames[0]![i]! > 0 || clip.frames[0]![i + 1]! > 0 || clip.frames[0]![i + 2]! > 0) {
          litPixels++;
        }
        expect(clip.frames[0]![i + 3]).toBe(255);
      }
      expect(litPixels).toBeGreaterThan(20);
    }
  });

  it("round-trips 60 frames through encodeLkd -> decodeLkd preserving exact RGB pixels", () => {
    const frames: Uint8ClampedArray[] = [];
    for (let f = 0; f < 60; f++) {
      const buf = new Uint8ClampedArray(256 * 64 * 4);
      // Unique marker pixel per frame: (f * 3) % 256, 224, 255
      const idx = (10 * 256 + (f * 2)) * 4;
      buf[idx] = 18;
      buf[idx + 1] = 224;
      buf[idx + 2] = 255;
      buf[idx + 3] = 255;
      frames.push(buf);
    }
    const lkd = encodeLkd(frames, 256, 64, "test.bmp");
    expect(String.fromCharCode(...lkd.slice(0, 4))).toBe("zLKD");

    const decoded = decodeLkd(lkd, "roundtrip.lkd");
    expect(decoded.frameCount).toBe(60);
    expect(decoded.width).toBe(256);
    expect(decoded.height).toBe(64);

    for (let f = 0; f < 60; f++) {
      const idx = (10 * 256 + (f * 2)) * 4;
      expect(decoded.frames[f]![idx]).toBe(18);
      expect(decoded.frames[f]![idx + 1]).toBe(224);
      expect(decoded.frames[f]![idx + 2]).toBe(255);
      expect(decoded.frames[f]![idx + 3]).toBe(255);
    }
  });

  it("rejects invalid magic bytes cleanly", () => {
    expect(() => decodeLkd(new Uint8Array(32), "bad.lkd")).toThrow(/invalid magic/);
  });
});

describe("MIT-clean SVG faceplate & OEL HUD compositor", () => {
  it("renders SVG faceplate matching 1559x503 viewBox and screen rect", () => {
    const svg = buildFaceplateSvg(50);
    expect(svg).toContain(`viewBox="0 0 ${BASE_W} ${BASE_H}"`);
    expect(svg).toContain(`x="${(SCREEN_RECT.x * BASE_W).toFixed(1)}"`);
    expect(svg).toContain('data-control="ENT"');
    expect(svg).toContain('data-control="SOURCE"');
    expect(svg).toContain('data-control="RDM"');
    expect(svg).toContain('data-control="PRESET" data-preset="0"');
  });

  it("composites clock, scrolling ticker, RDM badge, and L/R meters into 256x64 OEL frame", () => {
    const base = new Uint8ClampedArray(OEL_WIDTH * OEL_HEIGHT * 4);
    const out = compositeOelFrame(base, {
      displayMode: 2,
      textLineEnabled: true,
      scrollText: "FM-84 - NIGHT DRIVE",
      scrollOffsetPx: 0,
      clockText: "15:30",
      sourceLabel: "LOCAL",
      clipTitle: "CYBER HORIZON",
      glow: true,
      glowIntensity: 2,
      scanlines: true,
      metersEnabled: true,
      meterLevels: [0.8, 0.6],
      indicators: { eqEx: true, rdm: true },
      flashMessage: null,
    });
    let lit = 0;
    for (let i = 0; i < out.length; i += 4) {
      if (out[i + 1]! > 100) lit++;
    }
    expect(lit).toBeGreaterThan(150);
  });

  it("resamples non-256x64 color and square meter frames cleanly into 256x64", () => {
    // 96x96 square color meter frame (warm amber pixel at center)
    const sq = new Uint8ClampedArray(96 * 96 * 4);
    const center = (48 * 96 + 48) * 4;
    sq[center] = 255;
    sq[center + 1] = 140;
    sq[center + 2] = 40;
    sq[center + 3] = 255;

    const lkd = encodeLkd([sq], 96, 96, "meter.bmp");
    const decoded = decodeLkd(lkd, "meter_level01.lkd");
    expect(decoded.width).toBe(96);
    expect(decoded.height).toBe(96);
    expect(decoded.frameCount).toBe(1);

    const fitted = fitFrameToOel(decoded.frames[0]!, decoded.width, decoded.height);
    expect(fitted.length).toBe(OEL_WIDTH * OEL_HEIGHT * 4);
    let orangePixels = 0;
    for (let i = 0; i < fitted.length; i += 4) {
      if (fitted[i]! > 200 && fitted[i + 2]! < 80) orangePixels++;
    }
    expect(orangePixels).toBeGreaterThan(0);

    const out = compositeOelFrame(
      decoded.frames[0]!,
      {
        displayMode: 0,
        textLineEnabled: false,
        scrollText: "",
        scrollOffsetPx: 0,
        clockText: "12:00",
        sourceLabel: "LOCAL",
        clipTitle: "METER",
        glow: true,
        glowIntensity: 2,
        scanlines: true,
        metersEnabled: false,
        meterLevels: [0, 0],
        indicators: {},
      },
      { left: 0, right: 0 },
      { width: decoded.width, height: decoded.height }
    );
    expect(out.length).toBe(OEL_WIDTH * OEL_HEIGHT * 4);
  });

  it("categorizes and formats known clip catalog names", () => {
    expect(ALL_KNOWN_CLIP_FILES).toHaveLength(83);
    expect(clipCategoryOf("movie1.lkd")).toBe("Movies");
    expect(clipCategoryOf("color_01_nightcruising.lkd")).toBe("Color");
    expect(clipCategoryOf("meter_level01.lkd")).toBe("Level Meters");
    expect(clipCategoryOf("my-custom.lkd")).toBe("Custom");
    expect(prettyClipName("alt_dragonrider.lkd")).toBe("Dragonrider");
  });

  it("decodes all 83 upstream .lkd clips when local references exist", () => {
    const refClipsDir = path.resolve(
      process.cwd(),
      "../../references/carozerra/assets/clips"
    );
    if (!fs.existsSync(refClipsDir)) return;
    const files = fs.readdirSync(refClipsDir).filter((f) => /\.lkd$/i.test(f));
    expect(files.length).toBe(83);
    for (const file of files) {
      const clip = decodeLkd(
        new Uint8Array(fs.readFileSync(path.join(refClipsDir, file))),
        file
      );
      expect(clip.frameCount).toBeGreaterThan(0);
      expect(clip.frames).toHaveLength(clip.frameCount);
      const fitted = fitFrameToOel(clip.frames[0]!, clip.width, clip.height);
      expect(fitted.length).toBe(OEL_WIDTH * OEL_HEIGHT * 4);
    }
  });
});

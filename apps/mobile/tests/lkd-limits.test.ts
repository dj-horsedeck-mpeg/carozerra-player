import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { decodeLkd, encodeLkd } from "@carozerra/faceplate/mobile";

import {
  FrameWindowCache,
  OelClipSession,
  createSyntheticClip,
  decodeOelClip,
} from "../src/dashboard/frames.js";

function wrap(payload: Uint8Array, frames = 1): Uint8Array {
  const out = new Uint8Array(20 + payload.length);
  out.set([0x7a, 0x4c, 0x4b, 0x44]);
  new DataView(out.buffer).setUint32(16, frames, true);
  out.set(payload, 20);
  return out;
}

describe(".lkd decode limits", () => {
  it("rejects a decompression bomb before inflating it", () => {
    const bomb = wrap(gzipSync(Buffer.alloc(64 * 1024 * 1024)));
    const started = performance.now();
    expect(() => decodeOelClip(bomb)).toThrow(/exceeds/);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("enforces the cap while streaming when the gzip size trailer lies", () => {
    const gz = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    gz.writeUInt32LE(1024, gz.length - 4);
    expect(() => decodeOelClip(wrap(gz))).toThrow(/exceeds/);
  });

  it("rejects oversized dimensions from the BMP header", () => {
    const wide = encodeLkd([new Uint8ClampedArray(2048 * 8 * 4)], 2048, 8);
    expect(() => decodeOelClip(wide)).toThrow(/dimensions 2048x8/);
    expect(decodeLkd(wide).width).toBe(2048);
  });
});

describe("OEL SVG frame cache", () => {
  it("serves a looping clip from cache after the first pass", () => {
    const session = new OelClipSession(createSyntheticClip(24));
    const first = Array.from({ length: 24 }, (_, i) => session.getFrameLayers(i));
    first.forEach((layers, i) => expect(session.getFrameLayers(i)).toBe(layers));
    expect(session.cacheSize).toBe(24);
  });

  it("keeps resident frames when the byte budget is reached", () => {
    const cache = new FrameWindowCache(512, 20);
    const frame = (index: number) => ({
      index,
      layers: [{ intensity: 1, color: "#000", path: "x".repeat(8) }],
    });
    for (let i = 0; i < 5; i++) cache.set(i, frame(i));
    expect(cache.size).toBe(2);
    expect(cache.has(0)).toBe(true);
  });
});

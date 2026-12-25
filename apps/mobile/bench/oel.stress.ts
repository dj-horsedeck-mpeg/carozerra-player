import { expect, it } from "vitest";
import { encodeLkd } from "@carozerra/faceplate/mobile";
import { decodeOelClip, OelClipSession } from "../src/dashboard/frames";

function fixture(kind: string, count: number) {
  let seed = 59;
  const frames = Array.from({ length: count }, (_, frame) => {
    const rgba = new Uint8ClampedArray(256 * 64 * 4);
    for (let p = 0; p < 256 * 64; p++) {
      const x = p % 256 + frame;
      const y = Math.floor(p / 256);
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const value = kind === "noise" ? seed >>> 24 : kind === "smooth"
        ? 128 + 125 * Math.sin(x / 11 + y / 18) : (Math.floor(x / 32) % 7 + 1) * 36;
      rgba[p * 4 + 1] = value;
      rgba[p * 4 + 3] = 255;
    }
    return rgba;
  });
  return encodeLkd(frames, 256, 64);
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const p95 = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1]!;

for (const [kind, count] of [["banded", 512], ["smooth", 60], ["noise", 60]] as const) {
  it(`${kind}: encode, decode and render three complete SVG loops`, () => {
    const session = new OelClipSession(decodeOelClip(fixture(kind, count)));
    const times: number[] = [], sizes: number[] = [];
    const first = [];
    let hits = 0;
    for (let i = 0; i < count * 3; i++) {
      const start = performance.now();
      const layers = session.getFrameLayers(i);
      times.push(performance.now() - start);
      if (i < count) {
        first.push(layers);
        sizes.push(layers.reduce((sum, layer) => sum + Buffer.byteLength(layer.path), 0) / 1024);
      } else if (first[i % count] === layers) hits++;
    }
    const cold = times.slice(0, count);
    const paths = [Math.min(...sizes), average(sizes), Math.max(...sizes)].map(v => v.toFixed(2));
    console.log(`${kind} ${count} frames: all hits ${(100 * hits / times.length).toFixed(1)}%, repeat hits ${(50 * hits / count).toFixed(1)}%, avg/p95 ${average(times).toFixed(3)}/${p95(times).toFixed(3)} ms, cold ${average(cold).toFixed(3)}/${p95(cold).toFixed(3)} ms, paths min/avg/max ${paths.join("/")} KiB`);
    expect(hits).toBe(2 * session.cacheSize);
    expect(hits).toBeGreaterThan(0);
    if (kind !== "noise") {
      expect(Math.max(...sizes)).toBeLessThanOrEqual(64);
      expect(p95(cold)).toBeLessThanOrEqual(4);
    }
    session.dispose();
  });
}

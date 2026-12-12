import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readAudioTags } from "../main/local-tags.js";

function createTestWav(sampleRate = 44100, seconds = 1): Buffer {
  const numSamples = sampleRate * seconds;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("readAudioTags", () => {
  it("parses WAV duration/rate and falls back to Artist - Title filename + .lrc sidecar", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-tags-"));
    try {
      const wavPath = path.join(tmp, "Midnight - Sunset Boulevard.wav");
      const lrcPath = path.join(tmp, "Midnight - Sunset Boulevard.lrc");
      fs.writeFileSync(wavPath, createTestWav(44100, 2));
      fs.writeFileSync(lrcPath, "[00:01.00]Cruising down the coast\n");

      const tags = readAudioTags(wavPath, false);
      expect(tags.playable).toBe(true);
      expect(tags.fmt).toBe("WAV");
      expect(tags.artist).toBe("Midnight");
      expect(tags.title).toBe("Sunset Boulevard");
      expect(tags.khz).toBe(44);
      expect(tags.dur).toBe(2000);
      expect(tags.hasLrc).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

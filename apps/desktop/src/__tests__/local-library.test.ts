import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalMusicProvider, ProviderRegistry, QueueEngine } from "@carozerra/core";
import { LocalLibraryService } from "../main/local-library.js";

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

describe("LocalLibraryService HTTP byte-range server & playlist playback", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
  });

  it("scans folders + .m3u8 playlists, serves 206 byte ranges, and resolves via QueueEngine", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-lib-"));
    const musicDir = path.join(tmp, "Synthwave");
    fs.mkdirSync(musicDir, { recursive: true });

    const wav1 = path.join(musicDir, "Artist One - First Track.wav");
    const wav2 = path.join(musicDir, "Artist Two - Second Track.wav");
    fs.writeFileSync(wav1, createTestWav(44100, 1));
    fs.writeFileSync(wav2, createTestWav(44100, 1));
    fs.writeFileSync(
      path.join(musicDir, "Roadtrip.m3u8"),
      "#EXTM3U\nArtist Two - Second Track.wav\n",
      "utf8"
    );

    const svc = new LocalLibraryService(path.join(tmp, "library.json"));
    cleanups.push(async () => {
      await svc.stopHttpServer();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await svc.addFolder(musicDir);

    const registry = new ProviderRegistry("store");
    const provider = new LocalMusicProvider({
      getLibrary: async () => svc.getSnapshot(),
      rescan: async () => svc.rescan(),
      getLyrics: async (id) => svc.getLyrics(id),
    });
    registry.register(provider);

    const playlists = await provider.listPlaylists();
    expect(playlists.items.map((p) => p.name)).toEqual([
      "All Local Songs",
      "Synthwave",
      "Roadtrip",
    ]);

    const roadtripId = playlists.items.find((p) => p.name === "Roadtrip")!.id;
    const tracks = (await provider.getPlaylistTracks(roadtripId)).items;
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.title).toBe("Second Track");

    const resolved = await provider.resolvePlayback(tracks[0]!);
    expect(resolved.kind).toBe("stream-url");
    if (resolved.kind !== "stream-url") throw new Error("Expected stream-url");

    // Verify HTTP 206 Partial Content byte-range seeking
    const resp = await fetch(resolved.url, {
      headers: { Range: "bytes=0-11" },
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    expect(resp.headers.get("content-range")).toMatch(/^bytes 0-11\/\d+$/);
    const chunk = new Uint8Array(await resp.arrayBuffer());
    expect(String.fromCharCode(...chunk.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...chunk.slice(8, 12))).toBe("WAVE");

    // Verify QueueEngine plays resolved track cleanly
    let playedUrl = "";
    const queue = new QueueEngine(registry);
    queue.registerAdapter({
      id: "test-http-audio",
      supports: (r) => r.kind === "stream-url",
      play: async (r) => {
        if (r.kind === "stream-url") playedUrl = r.url;
      },
      pause: async () => {},
      resume: async () => {},
      stop: async () => {},
      seek: async () => {},
      setVolume: async () => {},
    });

    await queue.setQueue(tracks, 0);
    expect(playedUrl).toBe(resolved.url);
    expect(queue.getState().status).toBe("playing");

    // Verify Aurral-style imported playlist persistence
    const snap = svc.getSnapshot();
    const firstId = snap.tracks[0]!.id;
    await svc.saveImportedPlaylist({
      name: "Spotify Import (Local)",
      trackIds: [firstId],
      matchedCount: 1,
      missingCount: 2,
    });
    const plsAfter = await provider.listPlaylists();
    const imp = plsAfter.items.find((p) => p.name === "Spotify Import (Local)");
    expect(imp).toBeDefined();
    expect(imp?.subtitle).toContain("1/3 matched");
    const impTracks = await provider.getPlaylistTracks(imp!.id);
    expect(impTracks.items).toHaveLength(1);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SubsonicAuthError,
  SubsonicProvider,
  type KeyValueStore,
  type SubsonicFetch,
} from "@carozerra/core";
import {
  startCompanionServer,
  type CompanionConfig,
  type CompanionServer,
} from "../index.js";
import { createFixtureLibrary, type FixtureLibrary } from "./fixtures.js";

function memoryStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get: <T,>(key: string) => (map.has(key) ? (map.get(key) as T) : null),
    set: <T,>(key: string, value: T) => {
      map.set(key, value);
    },
    del: (key: string) => {
      map.delete(key);
    },
  };
}

const liveFetch: SubsonicFetch = async (url, init) => {
  const response = await fetch(url, {
    headers: init?.headers,
    signal: init?.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
  });
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
  };
};

describe("Cross-package integration: apps/companion <-> @carozerra/core SubsonicProvider", () => {
  let fixture: FixtureLibrary;
  let server: CompanionServer;

  beforeAll(async () => {
    fixture = createFixtureLibrary();
    const config: CompanionConfig = {
      port: 0,
      host: "127.0.0.1",
      musicDirs: [fixture.root],
      user: "demo",
      pass: "demo",
      apiKey: "POCKET-KEY",
      dbPath: ":memory:",
      itunesXml: null,
      ffmpegPath: "ffmpeg",
      scanOnStart: true,
    };
    server = await startCompanionServer({
      config,
      ffmpegAvailable: () => false,
    });
  });

  afterAll(async () => {
    if (server) await server.close();
    fixture?.cleanup();
  });

  it("round-trips sign-in, browse, search, cover art, stream Range, lyrics and scrobble", async () => {
    const provider = new SubsonicProvider(memoryStore(), liveFetch);

    const auth = await provider.signIn({
      serverUrl: server.url,
      username: "demo",
      password: "demo",
    });
    expect(auth.connected).toBe(true);

    const ping = await provider.testConnection();
    expect(ping.ok).toBe(true);
    expect(ping.openSubsonic).toBe(true);
    expect(ping.version).toBe("1.16.1");

    const playlists = await provider.listPlaylists();
    const roadTrip = playlists.items.find((item) => item.name === "Road Trip");
    expect(roadTrip).toBeTruthy();
    expect(roadTrip?.source).toBe("subsonic");

    const tracks = await provider.getPlaylistTracks(roadTrip!.id);
    expect(tracks.items.length).toBe(2);
    const track = tracks.items[0]!;
    expect(track.source).toBe("subsonic");
    expect(track.durationMs).toBeGreaterThan(0);
    expect(track.artists).toEqual(["Artist One"]);

    const search = await provider.search("First", ["track", "album"]);
    expect(search.tracks.items.length + search.playlists.items.length).toBeGreaterThan(0);

    const albums = await provider.listAlbums("newest", 10, 0);
    expect(albums.items.length).toBeGreaterThan(0);
    const coveredAlbum = albums.items.find((item) => item.artist === "Artist One") ?? albums.items[0]!;
    const album = await provider.getAlbum(coveredAlbum.id);
    expect(album.tracks.length).toBeGreaterThan(0);

    const coverUrl = await provider.getCoverArtUrl(coveredAlbum.id);
    const coverRes = await fetch(coverUrl);
    expect(coverRes.status).toBe(200);
    expect(coverRes.headers.get("access-control-allow-origin")).not.toBeNull();

    const resolved = await provider.resolvePlayback(track);
    expect(resolved.kind).toBe("stream-url");
    if (resolved.kind !== "stream-url") return;

    const stream = await fetch(resolved.url, {
      headers: { Range: "bytes=0-2047", Origin: "http://127.0.0.1:43822" },
    });
    expect(stream.status).toBe(206);
    expect(stream.headers.get("content-range")).toMatch(/^bytes 0-2047\/\d+$/);
    expect(stream.headers.get("access-control-allow-origin")).not.toBeNull();
    await stream.arrayBuffer();

    const lyrics = await provider.getLyrics(track);
    expect(lyrics?.source).toBe("OpenSubsonic");
    expect(lyrics?.syncedLyrics).toContain("[00:01.00]Hello from the companion");

    await expect(provider.scrobble(track, true)).resolves.toBe(true);
    const songId = String(track.playbackRef.subsonicId);
    const row = server.app.db
      .prepare("SELECT play_count AS playCount FROM tracks WHERE id = ?")
      .get(songId) as { playCount: number } | undefined;
    expect(row?.playCount).toBe(1);
  });

  it("supports OpenSubsonic apiKey auth end-to-end", async () => {
    const provider = new SubsonicProvider(memoryStore(), liveFetch);
    const auth = await provider.signIn({
      serverUrl: server.url,
      apiKey: "POCKET-KEY",
      authMode: "apiKey",
    });
    expect(auth.connected).toBe(true);
    const playlists = await provider.listPlaylists();
    expect(playlists.items.length).toBeGreaterThan(0);
  });

  it("surfaces a bad password as SubsonicAuthError code 40", async () => {
    const provider = new SubsonicProvider(memoryStore(), liveFetch);
    const err = await provider
      .signIn({ serverUrl: server.url, username: "demo", password: "nope" })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SubsonicAuthError);
    expect((err as SubsonicAuthError).code).toBe(40);
  });
});

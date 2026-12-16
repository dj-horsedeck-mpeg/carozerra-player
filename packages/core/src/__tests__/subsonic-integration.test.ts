import { describe, expect, it } from "vitest";
import {
  SubsonicProvider,
  type KeyValueStore,
  type SubsonicFetch,
  type SubsonicHttpResponse,
} from "../index.js";

/**
 * Opt-in live integration check (never runs in CI by default):
 *
 *   $env:SUBSONIC_DEMO_URL="https://demo.navidrome.org"
 *   $env:SUBSONIC_DEMO_USER="demo"; $env:SUBSONIC_DEMO_PASS="demo"
 *   pnpm --filter @carozerra/core exec vitest run subsonic-integration
 *
 * Point it at any Navidrome / Aurral / `apps/companion` instance instead of the
 * public demo if you prefer. No credentials are ever hard-coded here.
 */
const env =
  (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env ?? {};

const DEMO_URL = env.SUBSONIC_DEMO_URL ?? "";
const DEMO_USER = env.SUBSONIC_DEMO_USER ?? "demo";
const DEMO_PASS = env.SUBSONIC_DEMO_PASS ?? "demo";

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

const liveFetch: SubsonicFetch = async (url) => {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
  } satisfies SubsonicHttpResponse;
};

describe.skipIf(!DEMO_URL)("SubsonicProvider live server integration", () => {
  it("pings, browses, searches, and resolves a playable stream URL", async () => {
    const provider = new SubsonicProvider(memoryStore(), liveFetch);

    const auth = await provider.signIn({
      serverUrl: DEMO_URL,
      username: DEMO_USER,
      password: DEMO_PASS,
    });
    expect(auth.connected).toBe(true);

    const ping = await provider.testConnection();
    expect(ping.ok).toBe(true);
    expect(ping.openSubsonic).toBe(true);

    const playlists = await provider.listPlaylists();
    expect(playlists.items.length).toBeGreaterThan(0);

    const tracks = await provider.getPlaylistTracks(playlists.items[0]!.id);
    expect(tracks.items.length).toBeGreaterThan(0);
    const track = tracks.items[0]!;
    expect(track.source).toBe("subsonic");
    expect(track.durationMs).toBeGreaterThan(0);

    const resolved = await provider.resolvePlayback(track);
    expect(resolved.kind).toBe("stream-url");
    if (resolved.kind !== "stream-url") return;

    const stream = await fetch(resolved.url, {
      headers: { Range: "bytes=0-2047", Origin: "http://127.0.0.1:43822" },
      signal: AbortSignal.timeout(30_000),
    });
    expect([200, 206]).toContain(stream.status);
    // The desktop <audio> + Web Audio meter path needs CORS on the stream.
    expect(stream.headers.get("access-control-allow-origin")).not.toBeNull();
    await stream.arrayBuffer();

    const search = await provider.search("love", ["track", "album"]);
    expect(search.tracks.items.length + search.playlists.items.length).toBeGreaterThan(0);

    const albums = await provider.listAlbums("newest", 5, 0);
    expect(albums.items.length).toBeGreaterThan(0);
    const album = await provider.getAlbum(albums.items[0]!.id);
    expect(album.tracks.length).toBeGreaterThan(0);
  }, 60_000);
});

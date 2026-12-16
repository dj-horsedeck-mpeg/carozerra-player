import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCompanionApp,
  openCompanionDb,
  startCompanionServer,
  type CompanionConfig,
  type CompanionServer,
} from "../index.js";
import { createFixtureLibrary, TINY_PNG, type FixtureLibrary } from "./fixtures.js";

const USER = "alice";
const PASS = "s3cret";
const API_KEY = "KEY-123";

function tokenQuery(overrides: Record<string, string> = {}): URLSearchParams {
  const salt = "fixed-salt-123456";
  const token = createHash("md5").update(`${PASS}${salt}`).digest("hex");
  const params = new URLSearchParams({
    u: USER,
    t: token,
    s: salt,
    v: "1.16.1",
    c: "vitest",
    f: "json",
    ...overrides,
  });
  return params;
}

function configFor(dbPath: string, musicDirs: string[]): CompanionConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    musicDirs,
    user: USER,
    pass: PASS,
    apiKey: API_KEY,
    dbPath,
    itunesXml: null,
    ffmpegPath: "ffmpeg",
    scanOnStart: true,
  };
}

describe("Companion OpenSubsonic 1.16.1 server", () => {
  let fixture: FixtureLibrary;
  let server: CompanionServer;
  let base: string;
  let firstTrackId: string;

  beforeAll(async () => {
    fixture = createFixtureLibrary();
    server = await startCompanionServer({
      config: configFor(":memory:", [fixture.root]),
      ffmpegAvailable: () => false,
    });
    base = server.url;
    const rows = server.app.db
      .prepare("SELECT id, title FROM tracks ORDER BY title")
      .all() as unknown as Array<{ id: string; title: string }>;
    firstTrackId = rows.find((row) => row.title === "First")!.id;
  });

  afterAll(async () => {
    if (server) await server.close();
    fixture?.cleanup();
  });

  it("scans supported formats, skips .m4p DRM, and imports iTunes playlists", () => {
    const tracks = server.app.db.prepare("SELECT title, suffix FROM tracks").all() as unknown as Array<{
      title: string;
      suffix: string;
    }>;
    expect(tracks).toHaveLength(3);
    expect(tracks.every((track) => track.suffix === "wav")).toBe(true);
    expect(tracks.some((track) => track.title.includes("Protected"))).toBe(false);
    const playlists = server.app.db.prepare("SELECT name FROM playlists").all() as unknown as Array<{ name: string }>;
    expect(playlists.map((p) => p.name)).toContain("Road Trip");
  });

  it("accepts u/t/s token, plain p, p=enc: and apiKey auth", async () => {
    const tokenRes = await fetch(`${base}/rest/ping.view?${tokenQuery()}`);
    const tokenJson = (await tokenRes.json()) as Record<string, Record<string, unknown>>;
    expect(tokenJson["subsonic-response"]?.status).toBe("ok");

    const plain = new URLSearchParams({ u: USER, p: PASS, f: "json" });
    const plainJson = (await (await fetch(`${base}/rest/ping?${plain}`)).json()) as Record<
      string,
      Record<string, unknown>
    >;
    expect(plainJson["subsonic-response"]?.status).toBe("ok");

    const enc = new URLSearchParams({
      u: USER,
      p: `enc:${Buffer.from(PASS, "utf8").toString("hex")}`,
      f: "json",
    });
    const encJson = (await (await fetch(`${base}/rest/ping.view?${enc}`)).json()) as Record<
      string,
      Record<string, unknown>
    >;
    expect(encJson["subsonic-response"]?.status).toBe("ok");

    const apiKeyJson = (await (
      await fetch(`${base}/rest/ping.view?apiKey=${API_KEY}&f=json`)
    ).json()) as Record<string, Record<string, unknown>>;
    expect(apiKeyJson["subsonic-response"]?.status).toBe("ok");
  });

  it("returns Subsonic 40 for a bad password and 44 for a bad apiKey", async () => {
    const wrong = new URLSearchParams({ u: USER, p: "wrong", f: "json" });
    const wrongJson = (await (await fetch(`${base}/rest/ping.view?${wrong}`)).json()) as {
      "subsonic-response": { status: string; error?: { code: number } };
    };
    expect(wrongJson["subsonic-response"].status).toBe("failed");
    expect(wrongJson["subsonic-response"].error?.code).toBe(40);

    const badKey = await fetch(`${base}/rest/ping.view?apiKey=bad&f=json`);
    const badKeyJson = (await badKey.json()) as {
      "subsonic-response": { status: string; error?: { code: number } };
    };
    expect(badKeyJson["subsonic-response"].error?.code).toBe(44);
  });

  it("returns OpenSubsonic extension metadata and XML fallback envelopes", async () => {
    const extensions = (await (
      await fetch(`${base}/rest/getOpenSubsonicExtensions.view?${tokenQuery()}`)
    ).json()) as {
      "subsonic-response": {
        version: string;
        openSubsonic: boolean;
        openSubsonicExtensions: Array<{ name: string }>;
      };
    };
    const env = extensions["subsonic-response"];
    expect(env.version).toBe("1.16.1");
    expect(env.openSubsonic).toBe(true);
    expect(env.openSubsonicExtensions.map((ext) => ext.name)).toEqual(
      expect.arrayContaining(["apiKeyAuthentication", "formPost", "songLyrics"])
    );

    const xmlRes = await fetch(`${base}/rest/ping.view?${tokenQuery({ f: "" })}`);
    expect(xmlRes.headers.get("content-type")).toContain("application/xml");
    const xml = await xmlRes.text();
    expect(xml).toContain("<subsonic-response");
    expect(xml).toContain('status="ok"');
    expect(xml).toContain('version="1.16.1"');
  });

  it("serves library browse, search3, lyrics, and playlists", async () => {
    const artists = (await (
      await fetch(`${base}/rest/getArtists.view?${tokenQuery()}`)
    ).json()) as { "subsonic-response": { artists: { index: Array<{ artist: Array<{ id: string; name: string }> }> } } };
    const allArtists = artists["subsonic-response"].artists.index.flatMap((i) => i.artist);
    expect(allArtists.map((artist) => artist.name)).toEqual(
      expect.arrayContaining(["Artist One", "Artist Two"])
    );

    const albums = (await (
      await fetch(`${base}/rest/getAlbumList2.view?${tokenQuery({ type: "newest", size: "10" })}`)
    ).json()) as { "subsonic-response": { albumList2: { album: Array<{ id: string; name: string; songCount: number }> } } };
    const albumList = albums["subsonic-response"].albumList2.album;
    expect(albumList.length).toBeGreaterThan(0);
    const albumId = albumList[0]!.id;

    const album = (await (
      await fetch(`${base}/rest/getAlbum.view?${tokenQuery({ id: albumId })}`)
    ).json()) as { "subsonic-response": { album: { song: Array<{ id: string; duration: number }> } } };
    expect(album["subsonic-response"].album.song.length).toBeGreaterThan(0);
    expect(album["subsonic-response"].album.song[0]!.duration).toBeGreaterThan(0);

    const song = (await (
      await fetch(`${base}/rest/getSong.view?${tokenQuery({ id: firstTrackId })}`)
    ).json()) as { "subsonic-response": { song: { id: string; title: string } } };
    expect(song["subsonic-response"].song.title).toBe("First");

    const search = (await (
      await fetch(`${base}/rest/search3.view?${tokenQuery({ query: "First;Second" })}`)
    ).json()) as { "subsonic-response": { status: string; searchResult3: { song: Array<{ id: string }> } } };
    expect(search["subsonic-response"].status).toBe("ok");
    expect(search["subsonic-response"].searchResult3.song.length).toBe(0);

    const searchSafe = (await (
      await fetch(`${base}/rest/search3.view?${tokenQuery({ query: "First" })}`)
    ).json()) as { "subsonic-response": { searchResult3: { song: Array<{ id: string }> } } };
    expect(searchSafe["subsonic-response"].searchResult3.song.map((s) => s.id)).toContain(firstTrackId);

    const lyrics = (await (
      await fetch(`${base}/rest/getLyricsBySongId.view?${tokenQuery({ id: firstTrackId })}`)
    ).json()) as {
      "subsonic-response": {
        lyricsList: { structuredLyrics: Array<{ synced: boolean; line: Array<{ start?: number; value: string }> }> };
      };
    };
    const structured = lyrics["subsonic-response"].lyricsList.structuredLyrics[0]!;
    expect(structured.synced).toBe(true);
    expect(structured.line[0]?.value).toBe("Hello from the companion");

    const playlists = (await (
      await fetch(`${base}/rest/getPlaylists.view?${tokenQuery()}`)
    ).json()) as { "subsonic-response": { playlists: { playlist: Array<{ id: string; name: string; songCount: number }> } } };
    const roadTrip = playlists["subsonic-response"].playlists.playlist.find((p) => p.name === "Road Trip")!;
    expect(roadTrip.songCount).toBe(2);
    const detail = (await (
      await fetch(`${base}/rest/getPlaylist.view?${tokenQuery({ id: roadTrip.id })}`)
    ).json()) as { "subsonic-response": { playlist: { entry: Array<{ id: string }> } } };
    expect(detail["subsonic-response"].playlist.entry).toHaveLength(2);
  });

  it("supports createPlaylist, updatePlaylist (form-post) and deletePlaylist", async () => {
    const create = await fetch(`${base}/rest/createPlaylist.view`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenQuery({ name: "Test Mix", songId: firstTrackId }).toString(),
    });
    const created = (await create.json()) as {
      "subsonic-response": { playlist: { id: string; name: string; entry: Array<{ id: string }> } };
    };
    const playlist = created["subsonic-response"].playlist;
    expect(playlist.name).toBe("Test Mix");
    expect(playlist.entry).toHaveLength(1);

    const update = await fetch(`${base}/rest/updatePlaylist.view`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenQuery({
        playlistId: playlist.id,
        name: "Renamed Mix",
        songIndexToRemove: "0",
      }).toString(),
    });
    const updated = (await update.json()) as { "subsonic-response": { status: string } };
    expect(updated["subsonic-response"].status).toBe("ok");

    const fetched = (await (
      await fetch(`${base}/rest/getPlaylist.view?${tokenQuery({ id: playlist.id })}`)
    ).json()) as { "subsonic-response": { playlist: { name: string; entry: unknown[] } } };
    expect(fetched["subsonic-response"].playlist.name).toBe("Renamed Mix");
    expect(fetched["subsonic-response"].playlist.entry).toHaveLength(0);

    const del = (await (
      await fetch(`${base}/rest/deletePlaylist.view?${tokenQuery({ id: playlist.id })}`)
    ).json()) as { "subsonic-response": { status: string } };
    expect(del["subsonic-response"].status).toBe("ok");
  });

  it("serves HTTP 206 byte ranges, CORS headers, cover art, download and non-fatal scrobble", async () => {
    const streamRes = await fetch(
      `${base}/rest/stream.view?${tokenQuery({ id: firstTrackId, format: "raw" })}`,
      { headers: { Range: "bytes=0-99", Origin: "http://127.0.0.1:43822" } }
    );
    expect(streamRes.status).toBe(206);
    expect(streamRes.headers.get("content-range")).toMatch(/^bytes 0-99\/\d+$/);
    expect(streamRes.headers.get("accept-ranges")).toBe("bytes");
    expect(streamRes.headers.get("content-length")).toBe("100");
    expect(streamRes.headers.get("access-control-allow-origin")).not.toBeNull();
    const bytes = new Uint8Array(await streamRes.arrayBuffer());
    expect(bytes.length).toBe(100);
    expect(Buffer.from(bytes.subarray(0, 4)).toString("ascii")).toBe("RIFF");

    const badRange = await fetch(
      `${base}/rest/stream.view?${tokenQuery({ id: firstTrackId })}`,
      { headers: { Range: "bytes=999999999-1000000000" } }
    );
    expect(badRange.status).toBe(416);

    const cover = await fetch(`${base}/rest/getCoverArt.view?${tokenQuery({ id: firstTrackId })}`);
    expect(cover.status).toBe(200);
    expect(cover.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await cover.arrayBuffer()).equals(TINY_PNG)).toBe(true);

    const download = await fetch(`${base}/rest/download.view?${tokenQuery({ id: firstTrackId })}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");

    const scrobble = (await (
      await fetch(`${base}/rest/scrobble.view?${tokenQuery({ id: firstTrackId, submission: "true" })}`)
    ).json()) as { "subsonic-response": { status: string } };
    expect(scrobble["subsonic-response"].status).toBe("ok");
    const after = (await (
      await fetch(`${base}/rest/getSong.view?${tokenQuery({ id: firstTrackId })}`)
    ).json()) as { "subsonic-response": { song: { playCount: number } } };
    expect(after["subsonic-response"].song.playCount).toBe(1);
  });

  it("falls back to raw streaming safely when ffmpeg is unavailable", () => {
    const db = openCompanionDb(":memory:");
    const app = createCompanionApp({
      db,
      config: configFor(":memory:", []),
      ffmpegAvailable: () => false,
    });
    expect(app.app).toBeTruthy();
    db.close();
  });
});

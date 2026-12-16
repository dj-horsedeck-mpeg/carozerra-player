import { describe, expect, it } from "vitest";
import {
  SUBSONIC_CONFIG_KEY,
  SubsonicApiError,
  SubsonicAuthError,
  SubsonicNetworkError,
  SubsonicProvider,
  buildSubsonicAuthQuery,
  formatStructuredLyrics,
  hexEncodeUtf8,
  md5Hex,
  normalizeServerUrl,
  normalizeSubsonicConfig,
  type KeyValueStore,
  type SubsonicFetch,
  type SubsonicServerConfig,
} from "../index.js";

const REMOTE = "https://music.example.com";
const LAN = "http://192.168.1.10:4533";
const REMOTE_HOST = "music.example.com";
const LAN_HOST = "192.168.1.10:4533";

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

interface MockReply {
  fail?: boolean;
  status?: number;
  body?: unknown;
}

function envelope(payload: Record<string, unknown> = {}): MockReply {
  return {
    body: {
      "subsonic-response": {
        status: "ok",
        version: "1.16.1",
        openSubsonic: true,
        ...payload,
      },
    },
  };
}

function failedReply(code: number, message?: string): MockReply {
  return {
    body: {
      "subsonic-response": {
        status: "failed",
        version: "1.16.1",
        error: { code, message },
      },
    },
  };
}

function endpointOf(url: URL): string {
  return url.pathname.replace(/^.*\/rest\//, "").replace(/\.view$/, "");
}

const SAMPLE_SONG = {
  id: "300",
  title: "Night Drive",
  album: "Atlas",
  artist: "FM-84",
  albumId: "al-1",
  coverArt: "al-1",
  duration: 213,
  bitRate: 1064,
  suffix: "flac",
  contentType: "audio/flac",
  track: 3,
};

function createFetch(handler: (url: URL) => MockReply) {
  const calls: URL[] = [];
  const fetchFn: SubsonicFetch = async (raw: string) => {
    const url = new URL(raw);
    calls.push(url);
    const reply = handler(url);
    if (reply.fail) throw new Error("simulated network failure");
    const status = reply.status ?? 200;
    const body =
      typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return { ok: status < 400, status, text: async () => body };
  };
  return { fetchFn, calls };
}

function defaultHandler(url: URL): MockReply {
  switch (endpointOf(url)) {
    case "ping":
      return envelope();
    case "getPlaylists":
      return envelope({
        playlists: {
          playlist: [
            {
              id: "p1",
              name: "Late Night",
              owner: "alice",
              songCount: 12,
              coverArt: "pl-cover",
            },
          ],
        },
      });
    case "getPlaylist":
      return envelope({
        playlist: {
          id: url.searchParams.get("id"),
          name: "Late Night",
          owner: "alice",
          songCount: 1,
          entry: [SAMPLE_SONG],
        },
      });
    case "getAlbum":
      return envelope({
        album: {
          id: url.searchParams.get("id"),
          name: "Atlas",
          artist: "FM-84",
          songCount: 1,
          duration: 213,
          year: 2016,
          song: [SAMPLE_SONG],
        },
      });
    case "getAlbumList2":
      return envelope({
        albumList2: {
          album: [
            {
              id: "al-1",
              name: "Atlas",
              artist: "FM-84",
              songCount: 10,
              duration: 2400,
              year: 2016,
              coverArt: "al-1",
            },
          ],
        },
      });
    case "search3":
      return envelope({
        searchResult3: {
          song: [SAMPLE_SONG],
          album: [
            {
              id: "al-1",
              name: "Atlas",
              artist: "FM-84",
              songCount: 10,
              coverArt: "al-1",
            },
          ],
        },
      });
    case "scrobble":
    case "getCoverArt":
      return envelope();
    case "getLyricsBySongId":
      return envelope({
        lyricsList: {
          structuredLyrics: [
            {
              displayArtist: "FM-84",
              displayTitle: "Night Drive",
              synced: true,
              line: [
                { start: 0, value: "Driving through the night" },
                { start: 62500, value: "Neon on the dashboard" },
              ],
            },
          ],
        },
      });
    default:
      return envelope();
  }
}

const FIXED_SALT = "saltysalt123456";

async function signIn(
  handler: (url: URL) => MockReply = defaultHandler,
  overrides: Pick<
    Partial<SubsonicServerConfig>,
    "localUrl" | "apiKey" | "authMode" | "bitrateKbps"
  > = {}
) {
  const mock = createFetch(handler);
  const store = memoryStore();
  const provider = new SubsonicProvider(store, mock.fetchFn, {
    now: () => 1_000_000,
    salt: () => FIXED_SALT,
    probeTtlMs: 60_000,
  });
  await provider.signIn({
    serverUrl: REMOTE,
    username: "alice",
    password: "s3cret",
    localUrl: overrides.localUrl ?? null,
    apiKey: overrides.apiKey ?? null,
    authMode: overrides.authMode,
    bitrateKbps: overrides.bitrateKbps ?? null,
  });
  return { mock, store, provider };
}

describe("Subsonic MD5 + auth query construction", () => {
  it("matches RFC 1321 test vectors and long/Unicode inputs", () => {
    expect(md5Hex("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5Hex("The quick brown fox jumps over the lazy dog")).toBe(
      "9e107d9d372bb6826bd81d3542a419d6"
    );
    expect(md5Hex("héllo wörld")).toBe("ed0c22cc110ede12327851863c078138");
    expect(md5Hex("a".repeat(56))).toBe("3b0c8ac703f828b04c6c197006d17218");
    expect(md5Hex("a".repeat(64))).toBe("014842d480b571495a4a0363793f7367");
  });

  it("UTF-8 hex encoding powers legacy p=enc: password auth", () => {
    expect(hexEncodeUtf8("héllo")).toBe("68c3a96c6c6f");
  });

  it("builds u/t/s token auth with v=1.16.1 and f=json", () => {
    const config = normalizeSubsonicConfig({
      serverUrl: REMOTE,
      username: "alice",
      password: "s3cret",
      authMode: "token",
    });
    const query = buildSubsonicAuthQuery(config, "abcdef1234567890");
    expect(query.u).toBe("alice");
    expect(query.s).toBe("abcdef1234567890");
    expect(query.t).toBe(md5Hex("s3cretabcdef1234567890"));
    expect(query.v).toBe("1.16.1");
    expect(query.c).toBe("carozerra");
    expect(query.f).toBe("json");
    expect(query.p).toBeUndefined();
    expect(query.apiKey).toBeUndefined();
  });

  it("builds password auth as p=enc:<hex> without a token", () => {
    const config = normalizeSubsonicConfig({
      serverUrl: REMOTE,
      username: "alice",
      password: "pä ss",
      authMode: "password",
    });
    const query = buildSubsonicAuthQuery(config);
    expect(query.p).toBe(`enc:${hexEncodeUtf8("pä ss")}`);
    expect(query.t).toBeUndefined();
    expect(query.s).toBeUndefined();
  });

  it("builds OpenSubsonic apiKey auth without u/t/s/p", () => {
    const config = normalizeSubsonicConfig({
      serverUrl: REMOTE,
      apiKey: "KEY123",
    });
    expect(config.authMode).toBe("apiKey");
    const query = buildSubsonicAuthQuery(config);
    expect(query.apiKey).toBe("KEY123");
    expect(query.u).toBeUndefined();
    expect(query.t).toBeUndefined();
    expect(query.s).toBeUndefined();
    expect(query.p).toBeUndefined();
  });

  it("normalizes server URLs (scheme, trailing slash, /rest suffix)", () => {
    expect(normalizeServerUrl("  music.example.com  ")).toBe(
      "https://music.example.com"
    );
    expect(normalizeServerUrl("https://music.example.com/")).toBe(
      "https://music.example.com"
    );
    expect(normalizeServerUrl("http://10.0.0.5:4533/rest/ping.view?x=1")).toBe(
      "http://10.0.0.5:4533"
    );
    expect(normalizeServerUrl("https://example.com/music/")).toBe(
      "https://example.com/music"
    );
    expect(() => normalizeServerUrl("ftp://example.com")).toThrow(/http/i);
    expect(() => normalizeServerUrl("")).toThrow(/required/i);
  });

  it("requires credentials for the selected auth mode", () => {
    expect(() => normalizeSubsonicConfig({ serverUrl: REMOTE })).toThrow(/Username/);
    expect(() =>
      normalizeSubsonicConfig({ serverUrl: REMOTE, username: "alice" })
    ).toThrow(/Password/);
    expect(() =>
      normalizeSubsonicConfig({ serverUrl: REMOTE, authMode: "apiKey" })
    ).toThrow(/API key/);
  });
});

describe("SubsonicProvider auth flow", () => {
  it("sends a salted token on ping and stores the config locally", async () => {
    const { mock, store, provider } = await signIn();
    const pingCall = mock.calls[0]!;
    expect(endpointOf(pingCall)).toBe("ping");
    expect(pingCall.host).toBe(REMOTE_HOST);
    expect(pingCall.searchParams.get("u")).toBe("alice");
    expect(pingCall.searchParams.get("s")).toBe(FIXED_SALT);
    expect(pingCall.searchParams.get("t")).toBe(md5Hex(`s3cret${FIXED_SALT}`));
    expect(pingCall.searchParams.get("f")).toBe("json");

    const stored = store.get<SubsonicServerConfig>(SUBSONIC_CONFIG_KEY);
    expect(stored?.serverUrl).toBe(REMOTE);

    const auth = await provider.getAuthState();
    expect(auth.connected).toBe(true);
    expect(auth.accountName).toBe("alice");
  });

  it("supports OpenSubsonic apiKey auth end to end", async () => {
    const { mock, provider } = await signIn(defaultHandler, {
      apiKey: "KEY123",
      authMode: "apiKey",
    });
    expect(mock.calls[0]!.searchParams.get("apiKey")).toBe("KEY123");
    expect(mock.calls[0]!.searchParams.get("t")).toBeNull();
    expect(mock.calls[0]!.searchParams.get("p")).toBeNull();
    await provider.signOut();
    expect((await provider.getAuthState()).connected).toBe(false);
  });

  it("throws a typed auth error for error code 40 and keeps no config", async () => {
    const handler = (url: URL) =>
      endpointOf(url) === "ping"
        ? failedReply(40, "Wrong username or password")
        : envelope();
    const mock = createFetch(handler);
    const store = memoryStore();
    const provider = new SubsonicProvider(store, mock.fetchFn, {
      now: () => 1_000_000,
    });

    await expect(
      provider.signIn({ serverUrl: REMOTE, username: "alice", password: "nope" })
    ).rejects.toBeInstanceOf(SubsonicAuthError);
    expect(store.get(SUBSONIC_CONFIG_KEY)).toBeNull();
    expect((await provider.getAuthState()).connected).toBe(false);
  });

  it("surfaces unreachable servers as a network error with the host name", async () => {
    const mock = createFetch(() => ({ fail: true }));
    const provider = new SubsonicProvider(memoryStore(), mock.fetchFn);
    await expect(
      provider.signIn({ serverUrl: REMOTE, username: "alice", password: "s3cret" })
    ).rejects.toBeInstanceOf(SubsonicNetworkError);
    await expect(
      provider.signIn({ serverUrl: REMOTE, username: "alice", password: "s3cret" })
    ).rejects.toThrow(/music\.example\.com/);
  });

  it("reports Test Connection results without persisting anything", async () => {
    const { mock, store, provider } = await signIn();
    const okResult = await provider.testConnection({
      serverUrl: REMOTE,
      username: "alice",
      password: "s3cret",
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.message).toContain("OpenSubsonic 1.16.1");

    const badMock = createFetch(() => failedReply(40));
    const badProvider = new SubsonicProvider(store, badMock.fetchFn);
    const badResult = await badProvider.testConnection({
      serverUrl: REMOTE,
      username: "alice",
      password: "wrong",
    });
    expect(badResult.ok).toBe(false);
    expect(badResult.message).toMatch(/Wrong username or password/i);
    expect(mock.calls.length).toBeGreaterThan(0);
  });

  it("rejects track/playlist fetches with a helpful message before setup", async () => {
    const provider = new SubsonicProvider(memoryStore(), createFetch(defaultHandler).fetchFn);
    await expect(provider.listPlaylists()).rejects.toThrow(/No self-hosted server/i);
  });
});

describe("SubsonicProvider LAN localURL failover", () => {
  it("probes the LAN URL first and stays on it when at home", async () => {
    const { mock, provider } = await signIn(defaultHandler, { localUrl: LAN });
    expect(mock.calls[0]!.host).toBe(LAN_HOST);
    expect(mock.calls[0]!.searchParams.get("u")).toBe("alice");

    mock.calls.length = 0;
    await provider.listPlaylists();
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.host).toBe(LAN_HOST);
  });

  it("falls back to the remote URL when the LAN URL is unreachable", async () => {
    const handler = (url: URL) =>
      url.host === LAN_HOST ? { fail: true } : defaultHandler(url);
    const { mock, provider } = await signIn(handler, { localUrl: LAN });

    expect(mock.calls[0]!.host).toBe(LAN_HOST);
    expect(mock.calls[1]!.host).toBe(REMOTE_HOST); // ping retried over WAN

    mock.calls.length = 0;
    const playlists = await provider.listPlaylists();
    expect(playlists.items).toHaveLength(1);
    expect(mock.calls.every((url) => url.host === REMOTE_HOST)).toBe(true);
  });

  it("times out a hung LAN probe and fails over to WAN", async () => {
    const calls: string[] = [];
    const timeouts: Array<number | undefined> = [];
    const fetchFn: SubsonicFetch = (raw, init) => {
      const url = new URL(raw);
      calls.push(url.host);
      timeouts.push(init?.timeoutMs);
      if (url.host === LAN_HOST) {
        return new Promise<never>(() => {
          // Simulate an unreachable LAN host that never answers.
        });
      }
      const reply = defaultHandler(url);
      const body = JSON.stringify(reply.body);
      return Promise.resolve({ ok: true, status: 200, text: async () => body });
    };
    const provider = new SubsonicProvider(memoryStore(), fetchFn, {
      probeTimeoutMs: 25,
      now: () => 1_000_000,
    });

    const startedAt = Date.now();
    const auth = await provider.signIn({
      serverUrl: REMOTE,
      localUrl: LAN,
      username: "alice",
      password: "s3cret",
    });
    expect(auth.connected).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(calls[0]).toBe(LAN_HOST);
    expect(calls[1]).toBe(REMOTE_HOST);
    expect(timeouts[0]).toBe(25);

    const playlists = await provider.listPlaylists();
    expect(playlists.items).toHaveLength(1);
    expect(calls[calls.length - 1]).toBe(REMOTE_HOST);
  });

  it("retries once on the remote URL when the LAN drops mid-session", async () => {
    const handler = (url: URL): MockReply => {
      if (url.host === LAN_HOST && endpointOf(url) === "getPlaylists") {
        return { fail: true };
      }
      return defaultHandler(url);
    };
    const { mock, provider } = await signIn(handler, { localUrl: LAN });

    mock.calls.length = 0;
    const playlists = await provider.listPlaylists();
    expect(playlists.items[0]!.name).toBe("Late Night");
    expect(mock.calls.map((url) => url.host)).toEqual([LAN_HOST, REMOTE_HOST]);
  });

  it("does not mask auth failures with a LAN/WAN retry", async () => {
    const handler = (url: URL): MockReply =>
      url.host === LAN_HOST
        ? failedReply(40)
        : endpointOf(url) === "ping"
          ? envelope()
          : failedReply(40);
    const { provider } = await signIn(handler, { localUrl: LAN });
    await expect(provider.listPlaylists()).rejects.toBeInstanceOf(SubsonicAuthError);
  });
});

describe("SubsonicProvider library mapping", () => {
  it("maps getPlaylists into unified playlists", async () => {
    const { provider } = await signIn();
    const result = await provider.listPlaylists();
    expect(result.total).toBe(1);
    const playlist = result.items[0]!;
    expect(playlist.id).toBe("pl:p1");
    expect(playlist.source).toBe("subsonic");
    expect(playlist.name).toBe("Late Night");
    expect(playlist.trackCount).toBe(12);
    expect(playlist.subtitle).toBe("alice");
    expect(playlist.artworkUrl).toContain("/rest/getCoverArt.view");
    expect(playlist.artworkUrl).toContain("id=pl-cover");
  });

  it("maps getPlaylist entries into playable unified tracks", async () => {
    const { provider } = await signIn();
    const result = await provider.getPlaylistTracks("pl:p1");
    expect(result.total).toBe(1);
    const track = result.items[0]!;
    expect(track.id).toBe("subsonic:300");
    expect(track.source).toBe("subsonic");
    expect(track.title).toBe("Night Drive");
    expect(track.artists).toEqual(["FM-84"]);
    expect(track.album).toBe("Atlas");
    expect(track.durationMs).toBe(213_000);
    expect(track.kbps).toBe(1064);
    expect(track.format).toBe("flac");
    expect(track.playable).toBe(true);
    expect(track.playbackRef.subsonicId).toBe("300");
  });

  it("supports album pseudo-playlists via getAlbum", async () => {
    const { provider, mock } = await signIn();
    const result = await provider.getPlaylistTracks("album:al-1");
    expect(result.items).toHaveLength(1);
    const albumCall = mock.calls.find((url) => endpointOf(url) === "getAlbum");
    expect(albumCall?.searchParams.get("id")).toBe("al-1");
  });

  it("maps getAlbumList2 browse results with a paging cursor", async () => {
    const { provider } = await signIn();
    const page = await provider.listAlbums("newest", 1, 0);
    expect(page.items[0]).toMatchObject({
      id: "al-1",
      name: "Atlas",
      artist: "FM-84",
      trackCount: 10,
      year: 2016,
      durationMs: 2_400_000,
    });
    expect(page.nextCursor).toBe("1");
  });

  it("maps search3 songs and albums, encoding ';' in the query", async () => {
    const { provider, mock } = await signIn();
    const results = await provider.search("AC;DC", ["track", "album"]);
    expect(results.tracks.items[0]!.id).toBe("subsonic:300");
    expect(results.playlists.items[0]!.id).toBe("album:al-1");
    expect(results.playlists.items[0]!.subtitle).toBe("Album · FM-84");

    const searchCall = mock.calls.find((url) => endpointOf(url) === "search3");
    expect(searchCall?.searchParams.get("query")).toBe("AC;DC");
    expect(searchCall?.search).toContain("%3B");
    expect(searchCall?.searchParams.get("songCount")).toBe("50");
    expect(searchCall?.searchParams.get("albumCount")).toBe("25");
  });
});

describe("SubsonicProvider streaming + cover art + scrobble", () => {
  it("builds a lossless raw stream URL with auth params", async () => {
    const { provider, mock } = await signIn();
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    mock.calls.length = 0;

    const resolved = await provider.resolvePlayback(track!);
    expect(resolved.kind).toBe("stream-url");
    if (resolved.kind !== "stream-url") return;
    const url = new URL(resolved.url);
    expect(endpointOf(url)).toBe("stream");
    expect(url.searchParams.get("id")).toBe("300");
    expect(url.searchParams.get("format")).toBe("raw");
    expect(url.searchParams.get("maxBitRate")).toBeNull();
    expect(url.searchParams.get("u")).toBe("alice");
    expect(url.searchParams.get("t")).toBe(md5Hex(`s3cret${FIXED_SALT}`));
  });

  it("transcodes to MP3 at the configured bitrate", async () => {
    const { provider } = await signIn(defaultHandler, { bitrateKbps: 192 });
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    const resolved = await provider.resolvePlayback(track!);
    if (resolved.kind !== "stream-url") throw new Error("expected stream");
    const url = new URL(resolved.url);
    expect(url.searchParams.get("maxBitRate")).toBe("192");
    expect(url.searchParams.get("format")).toBe("mp3");
  });

  it("builds a getCoverArt URL with optional size", async () => {
    const { provider } = await signIn();
    const url = new URL(await provider.getCoverArtUrl("al-1", 300));
    expect(endpointOf(url)).toBe("getCoverArt");
    expect(url.searchParams.get("id")).toBe("al-1");
    expect(url.searchParams.get("size")).toBe("300");
  });

  it("never throws on scrobble failures (optional / non-fatal)", async () => {
    const handler = (url: URL): MockReply =>
      endpointOf(url) === "scrobble" ? { fail: true } : defaultHandler(url);
    const { provider } = await signIn(handler);
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    await expect(provider.scrobble(track!, true)).resolves.toBe(false);
    await expect(provider.scrobble(track!, false)).resolves.toBe(false);
  });

  it("sends submission=false for now-playing scrobbles", async () => {
    const { provider, mock } = await signIn();
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    expect(await provider.scrobble(track!, false)).toBe(true);
    const call = mock.calls.find((url) => endpointOf(url) === "scrobble");
    expect(call?.searchParams.get("id")).toBe("300");
    expect(call?.searchParams.get("submission")).toBe("false");
  });
});

describe("SubsonicProvider lyrics", () => {
  it("converts OpenSubsonic structured lyrics into LRC", async () => {
    const { provider } = await signIn();
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    const lyrics = await provider.getLyrics(track!);
    expect(lyrics?.source).toBe("OpenSubsonic");
    expect(lyrics?.syncedLyrics).toBe(
      "[00:00.00]Driving through the night\n[01:02.50]Neon on the dashboard"
    );
    expect(lyrics?.plainLyrics).toContain("Neon on the dashboard");
  });

  it("returns null when a server has no lyrics", async () => {
    const handler = (url: URL): MockReply =>
      endpointOf(url) === "getLyricsBySongId"
        ? envelope({ lyricsList: {} })
        : endpointOf(url) === "getLyrics"
          ? envelope({ lyrics: {} })
          : defaultHandler(url);
    const { provider } = await signIn(handler);
    const [track] = (await provider.getPlaylistTracks("pl:p1")).items;
    expect(await provider.getLyrics(track!)).toBeNull();
  });

  it("formats unsynced structured lyrics as plain text", () => {
    const lyrics = formatStructuredLyrics([
      { line: [{ value: "line one" }, { value: "line two" }] },
    ]);
    expect(lyrics?.syncedLyrics).toBeUndefined();
    expect(lyrics?.plainLyrics).toBe("line one\nline two");
  });
});

describe("SubsonicProvider error mapping", () => {
  it("maps generic API failures to SubsonicApiError with server code", async () => {
    const handler = (url: URL): MockReply =>
      endpointOf(url) === "getPlaylists" ? failedReply(70, "Playlist gone") : defaultHandler(url);
    const { provider } = await signIn(handler);
    const err = await provider.listPlaylists().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubsonicApiError);
    expect((err as SubsonicApiError).code).toBe(70);
    expect((err as Error).message).toMatch(/not found/i);
  });

  it("flags non-JSON responses (wrong port / reverse proxy HTML)", async () => {
    const handler = (url: URL): MockReply =>
      endpointOf(url) === "getPlaylists" ? { body: "<html>hello</html>" } : defaultHandler(url);
    const { provider } = await signIn(handler);
    await expect(provider.listPlaylists()).rejects.toThrow(/OpenSubsonic/i);
  });

  it("includes HTTP status in network errors", async () => {
    const handler = (url: URL): MockReply =>
      endpointOf(url) === "getPlaylists" ? { status: 502, body: "bad gateway" } : defaultHandler(url);
    const { provider } = await signIn(handler);
    await expect(provider.listPlaylists()).rejects.toThrow(/HTTP 502/);
  });
});

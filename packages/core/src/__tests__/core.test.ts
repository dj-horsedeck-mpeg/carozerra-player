import { describe, expect, it } from "vitest";
import {
  BASE_H,
  BASE_W,
  LocalMusicProvider,
  NAV_LEFT,
  NAV_RIGHT,
  NAV_UP,
  PRESETS_X,
  PRESETS_Y,
  ProviderRegistry,
  QueueEngine,
  SCREEN_RECT,
  SpotifyFreeProviderStub,
  SpotifyPremiumProvider,
  SpotifyPremiumProviderStub,
  SpotifyRateLimitedClient,
  YouTubeMusicProviderStub,
  fisherYatesIndices,
  hitTestFaceplate,
  isComplianceAllowed,
  matchTracksToLocalLibrary,
  parseBuildFlavor,
  parsePlaylistMetadataInput,
  pickBestMatch,
  type KeyValueStore,
  type LocalLibraryGateway,
  type PlaybackAdapter,
  type UnifiedTrack,
} from "../index.js";

function memoryStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get: <T>(k: string) => (map.has(k) ? (map.get(k) as T) : null),
    set: <T>(k: string, v: T) => {
      map.set(k, v);
    },
    del: (k: string) => {
      map.delete(k);
    },
  };
}

describe("BuildFlavor & ProviderRegistry gating", () => {
  it("blocks personal-only providers in store builds and allows them in personal builds", () => {
    expect(parseBuildFlavor(undefined)).toBe("store");
    expect(parseBuildFlavor("personal")).toBe("personal");
    expect(isComplianceAllowed("personal-only", "store")).toBe(false);
    expect(isComplianceAllowed("personal-only", "personal")).toBe(true);

    const storeReg = new ProviderRegistry("store");
    expect(storeReg.register(new SpotifyPremiumProviderStub())).toBe(true);
    expect(storeReg.register(new SpotifyFreeProviderStub())).toBe(false);
    expect(storeReg.register(new YouTubeMusicProviderStub())).toBe(false);

    const personalReg = new ProviderRegistry("personal");
    expect(personalReg.register(new SpotifyFreeProviderStub())).toBe(true);
    expect(personalReg.register(new YouTubeMusicProviderStub())).toBe(true);
  });
});

describe("DEH-P7600MP normalized geometry + RDM button", () => {
  it("matches corrected Geometry.kt screen rect, 17 controls, and RDM button without overlap", () => {
    expect(SCREEN_RECT.x).toBe(0.32);
    expect(hitTestFaceplate(0.948 * BASE_W, 0.725 * BASE_H)).toEqual({
      control: "ENT",
    });
    expect(hitTestFaceplate(0.8743 * BASE_W, 0.5089 * BASE_H)).toEqual({
      control: "NAV_CENTER",
    });
    expect(hitTestFaceplate(0.91 * BASE_W, 0.5089 * BASE_H)).toEqual({
      control: "NAV",
      data: NAV_RIGHT,
    });
    expect(hitTestFaceplate(0.835 * BASE_W, 0.5089 * BASE_H)).toEqual({
      control: "NAV",
      data: NAV_LEFT,
    });
    expect(hitTestFaceplate(0.8743 * BASE_W, 0.37 * BASE_H)).toEqual({
      control: "NAV",
      data: NAV_UP,
    });
    expect(hitTestFaceplate(0.143 * BASE_W, 0.499 * BASE_H)).toEqual({
      control: "VOLUME",
    });
    expect(
      hitTestFaceplate(PRESETS_X[5]! * BASE_W, PRESETS_Y * BASE_H)
    ).toEqual({
      control: "PRESET",
      data: 5,
    });
    // RDM sits cleanly between Preset 6 and EQ-EX
    expect(hitTestFaceplate(0.746 * BASE_W, 0.807 * BASE_H)).toEqual({
      control: "RDM",
    });
    expect(hitTestFaceplate(0.82 * BASE_W, 0.807 * BASE_H)).toEqual({
      control: "EQEX",
    });
  });
});

describe("Fisher-Yates non-repeating shuffle & cross-provider playRandomTrack()", () => {
  it("produces unbiased permutations without repeating avoidFirst at index 0", () => {
    for (let trial = 0; trial < 20; trial++) {
      const perm = fisherYatesIndices(5, 2);
      expect(perm).toHaveLength(5);
      expect(new Set(perm).size).toBe(5);
      expect(perm[0]).not.toBe(2);
    }
  });

  it("shuffles non-repeatingly across mixed Local + Spotify tracks and skips DRM tracks", async () => {
    const gateway: LocalLibraryGateway = {
      async getLibrary() {
        return {
          folders: ["/itunes"],
          tracks: [
            {
              id: "1",
              title: "Night Drive",
              artist: "FM-84",
              album: "Atlas",
              durationMs: 210_000,
              streamUrl: "http://127.0.0.1:9999/lf/1",
              playable: true,
            },
            {
              id: "drm",
              title: "Protected Old Purchase",
              artist: "Legacy",
              album: "2006",
              durationMs: 180_000,
              streamUrl: "",
              playable: false,
              drmProtected: true,
              drmReason: "FairPlay DRM (.m4p)",
            },
            {
              id: "2",
              title: "Running In The Night",
              artist: "FM-84",
              album: "Atlas",
              durationMs: 240_000,
              streamUrl: "http://127.0.0.1:9999/lf/2",
              playable: true,
            },
          ],
          playlists: [],
        };
      },
      async rescan() {
        return this.getLibrary();
      },
    };

    const store = memoryStore();
    store.set("sp:token", {
      access: "mock-access",
      refresh: "mock-refresh",
      exp: Date.now() + 3600_000,
      clientId: "byocid-test",
    });

    const spotify = new SpotifyPremiumProvider(
      store,
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "{}",
      }),
      {
        randomBytes: (n) => new Uint8Array(n).fill(1),
        sha256Base64Url: async () => "challenge",
      },
      {
        authorizeWithPkce: async () => ({
          code: "c",
          redirectUri: "http://127.0.0.1:8888/callback",
        }),
      }
    );

    const reg = new ProviderRegistry("store");
    const local = new LocalMusicProvider(gateway);
    reg.register(local);
    reg.register(spotify);

    const localTracks = (await local.getPlaylistTracks("local:all")).items;
    const spTrack: UnifiedTrack = {
      id: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
      source: "spotify-premium",
      title: "Midnight City",
      artists: ["M83"],
      album: "Hurry Up, We're Dreaming",
      durationMs: 243_000,
      playable: true,
      playbackRef: { uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC" },
    };

    const mixedQueue: UnifiedTrack[] = [
      localTracks[0]!,
      localTracks[1]!, // DRM track
      localTracks[2]!,
      spTrack,
    ];

    const playedIds: string[] = [];
    const adapter: PlaybackAdapter = {
      id: "universal-mock",
      supports: () => true,
      play: async (_r, t) => {
        playedIds.push(t.id);
      },
      pause: async () => {},
      resume: async () => {},
      stop: async () => {},
      seek: async () => {},
      setVolume: async () => {},
    };

    const engine = new QueueEngine(reg);
    engine.registerAdapter(adapter);
    await engine.setQueue(mixedQueue, 0);

    // Jump randomly across all playable tracks; DRM track must be skipped without error
    await engine.playRandomTrack();
    await engine.playRandomTrack();
    await engine.playRandomTrack();

    expect(engine.getState().shuffle).toBe(true);
    expect(engine.getState().error).toBeUndefined();
    expect(playedIds).not.toContain("file:drm");
    expect(new Set(playedIds)).toEqual(
      new Set(["file:1", "file:2", "spotify:track:4uLU6hMCjMI75M1A2tKUQC"])
    );
  });
});

describe("SpotifyRateLimitedClient & TrackMatcher", () => {
  it("caches responses, tracks 30-min budgets, and persists 429 QUOTA_EXCEEDED cooldowns", async () => {
    const store = memoryStore();
    let calls = 0;
    const client = new SpotifyRateLimitedClient(
      store,
      async (url) => {
        calls++;
        if (url.includes("/playlists/")) {
          return {
            ok: false,
            status: 429,
            headers: { get: () => "120" },
            text: async () => "QUOTA_EXCEEDED",
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ items: [{ id: "p1", name: "Drive" }] }),
        };
      },
      async () => "tok"
    );

    const r1 = await client.request("/me/playlists?limit=50", { cacheTtlMs: 60_000 });
    const r2 = await client.request("/me/playlists?limit=50", { cacheTtlMs: 60_000 });
    expect(r1).toEqual(r2);
    expect(calls).toBe(1);
    expect(client.recentRequestCount("/me/playlists")).toBe(1);

    await expect(
      client.request("/playlists/1234567890123456789012/items")
    ).rejects.toThrow(/wait 2 min/i);
    expect(client.pausedForMs("/playlists/9999999999999999999999/items")).toBeGreaterThan(60_000);
  });

  it("prefers official ATV song over slowed/live mismatch in TrackMatcher", () => {
    const res = pickBestMatch(
      {
        title: "Blinding Lights",
        artist: "The Weeknd",
        durationMs: 200_000,
      },
      [
        {
          videoId: "bad1",
          title: "Blinding Lights (Slowed + Reverb)",
          artists: ["Random Uploader"],
          durationMs: 245_000,
          type: "MUSIC_VIDEO_TYPE_UGC",
        },
        {
          videoId: "good1",
          title: "Blinding Lights",
          artists: ["The Weeknd"],
          durationMs: 200_500,
          type: "MUSIC_VIDEO_TYPE_ATV",
        },
      ]
    );
    expect(res.best?.videoId).toBe("good1");
    expect(res.score).toBeGreaterThan(0.8);
  });

  it("matches Spotify metadata to local/iTunes library with normalization, variant, and duration gates", () => {
    const localLibrary = [
      {
        id: "loc1",
        title: "Nightcall",
        artist: "Kavinsky",
        album: "OutRun",
        durationMs: 258_000,
        playable: true,
      },
      {
        id: "loc2",
        title: "Crazy In Love",
        artist: "Beyonce",
        album: "Dangerously in Love",
        durationMs: 236_000,
        playable: true,
      },
      {
        id: "loc3",
        title: "Sandstorm",
        artist: "Darude",
        album: "Before the Storm",
        durationMs: 225_000,
        playable: true,
      },
      {
        id: "loc4",
        title: "Long Intro Track",
        artist: "Synth Band",
        album: "Cut",
        durationMs: 120_000,
        playable: true,
      },
      {
        id: "loc5",
        title: "Protected Old Purchase",
        artist: "DRM Artist",
        album: "Locked",
        durationMs: 190_000,
        playable: false,
      },
    ];

    const report = matchTracksToLocalLibrary(
      "Friday Synth Mix",
      [
        {
          title: "Nightcall",
          artists: ["Kavinsky"],
          album: "OutRun",
          durationMs: 258_500,
        },
        {
          title: "Crazy in Love (feat. JAY-Z) - 2014 Remaster",
          artists: ["Beyoncé", "JAY-Z"],
          album: "Dangerously in Love",
          durationMs: 235_000,
        },
        {
          title: "Sandstorm (Club Remix)",
          artists: ["Darude"],
          durationMs: 226_000,
        },
        {
          title: "Long Intro Track",
          artists: ["Synth Band"],
          durationMs: 210_000,
        },
        {
          title: "Protected Old Purchase",
          artists: ["DRM Artist"],
          durationMs: 190_000,
        },
        {
          title: "Unowned Rare Track",
          artists: ["Unknown Indie"],
          durationMs: 180_000,
        },
      ],
      localLibrary
    );

    expect(report.total).toBe(6);
    expect(report.matched.map((m) => m.local.id)).toEqual(["loc1", "loc2"]);
    expect(report.missing).toHaveLength(4);
    expect(report.missing[0]?.reason).toMatch(/Version mismatch/i);
    expect(report.missing[1]?.reason).toMatch(/Duration mismatch/i);
    expect(report.missing[2]?.source.title).toBe("Protected Old Purchase");
    expect(report.missing[3]?.reason).toMatch(/Not found/i);
  });

  it("parses Spotify playlist URLs and Exportify CSV metadata inputs", () => {
    expect(
      parsePlaylistMetadataInput(
        "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=xyz"
      )
    ).toEqual({
      kind: "spotify-playlist-id",
      playlistId: "37i9dQZF1DXcBWIGoYBM5M",
    });

    const csvParsed = parsePlaylistMetadataInput(
      'Track Name,Artist Name(s),Album Name,Track Duration (ms),ISRC\n"Kids","MGMT","Oracular Spectacular",302840,USSM10703609'
    );
    expect(csvParsed.kind).toBe("tracks");
    if (csvParsed.kind === "tracks") {
      expect(csvParsed.tracks[0]).toMatchObject({
        title: "Kids",
        artists: ["MGMT"],
        album: "Oracular Spectacular",
        durationMs: 302840,
        isrc: "USSM10703609",
      });
    }
  });

  it("builds PKCE S256 authorize URL with state and never sends a client_secret", async () => {
    const store = memoryStore();
    let capturedAuthUrl = "";
    let capturedTokenBody = "";

    const provider = new SpotifyPremiumProvider(
      store,
      async (url, init) => {
        if (url.includes("/api/token")) {
          capturedTokenBody = init?.body ?? "";
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () =>
              JSON.stringify({
                access_token: "acc123",
                refresh_token: "ref123",
                expires_in: 3600,
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ id: "u1", display_name: "Tester" }),
        };
      },
      {
        randomBytes: (len) => new Uint8Array(len).fill(7),
        sha256Base64Url: async () => "challenge_s256_test",
      },
      {
        authorizeWithPkce: async (authUrl) => {
          capturedAuthUrl = authUrl;
          return { code: "authcode1", redirectUri: "http://127.0.0.1:43821/callback" };
        },
      }
    );

    const auth = await provider.signIn({ clientId: "my-byocid-client-id" });
    expect(auth.connected).toBe(true);
    expect(capturedAuthUrl).toContain("code_challenge_method=S256");
    expect(capturedAuthUrl).toContain("state=");
    expect(capturedTokenBody).toContain("code_verifier=");
    expect(capturedTokenBody).not.toContain("client_secret");
    expect(capturedTokenBody).toContain("http%3A%2F%2F127.0.0.1%3A43821%2Fcallback");
  });

  it("rejects foreign/local playlist IDs before issuing any Spotify HTTP request", async () => {
    const store = memoryStore();
    store.set("sp:token", {
      access: "mock-access",
      refresh: "mock-refresh",
      exp: Date.now() + 3600_000,
      clientId: "byocid-test",
    });
    const requestedUrls: string[] = [];
    const provider = new SpotifyPremiumProvider(
      store,
      async (url) => {
        requestedUrls.push(url);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ items: [], total: 0 }),
        };
      },
      {
        randomBytes: (n) => new Uint8Array(n).fill(1),
        sha256Base64Url: async () => "challenge",
      },
      {
        authorizeWithPkce: async () => ({
          code: "c",
          redirectUri: "http://127.0.0.1:8888/callback",
        }),
      }
    );

    for (const foreignId of [
      "local:all",
      "folder:rock",
      "itunes:library",
      "m3u:roadtrip",
      "other:playlist",
    ]) {
      await expect(provider.getPlaylistTracks(foreignId)).rejects.toThrow(
        /Invalid Spotify playlist ID/i
      );
    }
    await expect(provider.getPlaylistMeta("local:all")).rejects.toThrow(
      /Invalid Spotify playlist ID/i
    );
    expect(requestedUrls).toEqual([]);

    const page = await provider.getPlaylistTracks("37i9dQZF1DXcBWIGoYBM5M");
    expect(page.items).toEqual([]);
    expect(requestedUrls).toEqual([
      "https://api.spotify.com/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items?limit=50",
    ]);
  });
});

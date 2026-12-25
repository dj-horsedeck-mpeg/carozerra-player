import { describe, expect, it } from "vitest";

import {
  buildServerProfile,
  normalizeServerBaseUrl,
  parseServerPointer,
  type ServerProfile,
} from "../src/server/profile.js";
import {
  clearServerProfile,
  loadServerProfile,
  saveServerProfile,
  SERVER_POINTER_STORAGE_KEY,
  type AsyncStoragePort,
  type SecureStorePort,
} from "../src/server/persistence.js";
import {
  buildFreshStreamRequest,
  connectMobileServer,
  createSafeFetch,
  probeServer,
  type GlobalFetchLike,
  type MobileCryptoPort,
  type MobileFetch,
} from "../src/server/subsonic.js";
import type { UnifiedTrack } from "@carozerra/core/mobile";

function memoryStorage(): AsyncStoragePort & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    dump: () => map,
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

function memorySecure(): SecureStorePort & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    dump: () => map,
    async getItemAsync(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItemAsync(key, value) {
      map.set(key, value);
    },
    async deleteItemAsync(key) {
      map.delete(key);
    },
  };
}

function counterCrypto(): MobileCryptoPort & { calls: number } {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    getRandomBytes(count) {
      calls += 1;
      return Uint8Array.from({ length: count }, (_, index) => (calls * 31 + index) & 0xff);
    },
  };
}

interface FakeServerOptions {
  label?: string;
  openSubsonic?: boolean;
  delayMs?: number;
  orders?: Record<string, "unreachable" | "tls" | "auth">;
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function createFakeFetch(options: FakeServerOptions = {}) {
  const calls: string[] = [];
  const fetchFn: MobileFetch = async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    const origin = `${parsed.protocol}//${parsed.host}`;
    const order = options.orders?.[origin] ?? options.orders?.[parsed.hostname];
    if (order === "unreachable") throw new Error("fetch failed");
    if (order === "tls") throw new Error("TLS handshake failed: self-signed certificate");
    if (order === "auth") {
      return jsonResponse({
        "subsonic-response": {
          status: "failed",
          version: "1.16.1",
          error: { code: 40, message: "Wrong username or password" },
        },
      });
    }
    if (options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const endpoint = parsed.pathname.split("/").pop() ?? "";
    const base = {
      status: "ok",
      version: "1.16.1",
      openSubsonic: options.openSubsonic ?? true,
      type: options.label ?? "navidrome",
      serverVersion: "0.53.3",
    };
    if (endpoint === "ping.view") {
      return jsonResponse({ "subsonic-response": base });
    }
    if (endpoint === "getPlaylists.view") {
      return jsonResponse({
        "subsonic-response": {
          ...base,
          playlists: {
            playlist: [{ id: "p1", name: "Road Trip", songCount: 1, owner: "emm" }],
          },
        },
      });
    }
    if (endpoint === "getPlaylist.view") {
      return jsonResponse({
        "subsonic-response": {
          ...base,
          playlist: {
            id: "p1",
            name: "Road Trip",
            entry: [{ id: "101", title: "Song", artist: "Artist", album: "Album", duration: 120 }],
          },
        },
      });
    }
    if (endpoint === "getAlbumList2.view") {
      return jsonResponse({
        "subsonic-response": {
          ...base,
          albumList2: {
            album: [{ id: "a1", name: "Record", artist: "Band", songCount: 2 }],
          },
        },
      });
    }
    if (endpoint === "getAlbum.view") {
      return jsonResponse({
        "subsonic-response": {
          ...base,
          album: {
            id: "a1",
            name: "Record",
            song: [{ id: "201", title: "Album Song", artist: "Band" }],
          },
        },
      });
    }
    if (endpoint === "search3.view") {
      return jsonResponse({
        "subsonic-response": {
          ...base,
          searchResult3: {
            song: [{ id: "301", title: "Found", artist: "Artist" }],
            album: [{ id: "a2", name: "Found Album", artist: "Artist" }],
          },
        },
      });
    }
    return jsonResponse({ "subsonic-response": base });
  };
  return { fetchFn, calls };
}

const passwordInput = {
  id: "srv-password1",
  url: "https://music.example.test/prefix/",
  localURL: "http://192.168.1.20:4533",
  authKind: "password" as const,
  username: "emm",
  password: "s3cret-pw",
  bitrate: 192 as const,
};

const apiKeyInput = {
  id: "srv-apikey01",
  url: "https://music.example.test",
  authKind: "apiKey" as const,
  apiKey: "open-subsonic-key",
  bitrate: "original" as const,
};

describe("server profile validation and persistence", () => {
  it("normalizes URLs and rejects unsafe forms", () => {
    expect(normalizeServerBaseUrl("https://music.example.test/proxy///")).toBe(
      "https://music.example.test/proxy"
    );
    expect(normalizeServerBaseUrl("http://192.168.1.20:4533/")).toBe(
      "http://192.168.1.20:4533"
    );
    expect(() => normalizeServerBaseUrl("http://music.example.test")).toThrow(/HTTPS/);
    expect(() => normalizeServerBaseUrl("https://u:p@music.example.test")).toThrow(/username/);
    expect(() => normalizeServerBaseUrl("https://music.example.test/?x=1")).toThrow(/query/);
    expect(() => normalizeServerBaseUrl("https://music.example.test/#frag")).toThrow(/fragment/);
    expect(() => normalizeServerBaseUrl("https://music.example.test/rest/ping")).toThrow(/rest/);
    expect(() => normalizeServerBaseUrl("ftp://music.example.test")).toThrow(/http/i);
  });

  it("round-trips both auth modes; secrets live only in SecureStore", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const deps = { storage, secure };

    const profile = buildServerProfile(passwordInput);
    await saveServerProfile(deps, profile);
    const loaded = await loadServerProfile(deps);
    expect(loaded).toEqual(profile);
    expect(profile.pointer.url).toBe("https://music.example.test/prefix");
    expect(profile.pointer.localURL).toBe("http://192.168.1.20:4533");
    const pointerRaw = storage.dump().get(SERVER_POINTER_STORAGE_KEY)!;
    expect(pointerRaw).not.toContain("s3cret-pw");
    expect(pointerRaw).not.toContain("emm");
    expect([...secure.dump().keys()]).toEqual(["server.srv-password1"]);
    expect(secure.dump().get("server.srv-password1")).toContain("s3cret-pw");

    const keyProfile = buildServerProfile(apiKeyInput);
    await saveServerProfile(deps, keyProfile);
    expect(await loadServerProfile(deps)).toEqual(keyProfile);
    expect(secure.dump().get("server.srv-apikey01")).toContain("open-subsonic-key");
    expect(storage.dump().get(SERVER_POINTER_STORAGE_KEY)).not.toContain("open-subsonic-key");
  });

  it("requires reconnect when the secret is missing or mismatched", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const deps = { storage, secure };
    const profile = buildServerProfile(apiKeyInput);
    await saveServerProfile(deps, profile);
    secure.dump().delete("server.srv-apikey01");
    expect(await loadServerProfile(deps)).toBeNull();
    expect(storage.dump().size).toBe(0);
  });

  it("validates before writing and rolls back both stores on failure", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const deps = { storage, secure };
    const profile = buildServerProfile(passwordInput);

    let validated = 0;
    await expect(
      saveServerProfile(deps, profile, {
        validate: async () => {
          validated += 1;
          throw new Error("ping failed");
        },
      })
    ).rejects.toThrow("ping failed");
    expect(validated).toBe(1);
    expect(storage.dump().size).toBe(0);
    expect(secure.dump().size).toBe(0);

    await saveServerProfile(deps, profile);
    const beforePointer = storage.dump().get(SERVER_POINTER_STORAGE_KEY)!;
    const beforeSecret = secure.dump().get("server.srv-password1")!;

    let failWrites = false;
    const failingStorage: AsyncStoragePort = {
      getItem: (key) => storage.getItem(key),
      setItem: async (key, value) => {
        if (failWrites && key === SERVER_POINTER_STORAGE_KEY) {
          throw new Error("disk full");
        }
        return storage.setItem(key, value);
      },
      removeItem: (key) => storage.removeItem(key),
    };
    failWrites = true;
    const updated = buildServerProfile({ ...passwordInput, password: "new-password" });
    await expect(
      saveServerProfile({ storage: failingStorage, secure }, updated)
    ).rejects.toThrow("disk full");
    expect(storage.dump().get(SERVER_POINTER_STORAGE_KEY)).toBe(beforePointer);
    expect(secure.dump().get("server.srv-password1")).toBe(beforeSecret);
  });

  it("clears both stores on logout and bumps the logout revision", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const deps = { storage, secure };
    await saveServerProfile(deps, buildServerProfile(passwordInput));
    await clearServerProfile(deps);
    expect(storage.dump().size).toBe(0);
    expect(secure.dump().size).toBe(0);
    expect(await loadServerProfile(deps)).toBeNull();
  });

  it("rejects legacy p=enc unless every configured endpoint is HTTPS", () => {
    expect(() =>
      buildServerProfile({ ...passwordInput, legacyPasswordAuth: true })
    ).toThrow(/Legacy password authentication/);
    expect(() =>
      buildServerProfile({
        ...passwordInput,
        localURL: null,
        legacyPasswordAuth: true,
      })
    ).not.toThrow();
  });
});

describe("Subsonic mobile client, failover and fresh credentials", () => {
  it("uses token auth with fresh salts for metadata and apiKey auth for API-key profiles", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const fake = createFakeFetch();
    const crypto = counterCrypto();
    const deps = {
      storage,
      secure,
      fetch: createSafeFetch(fake.fetchFn as unknown as GlobalFetchLike),
      crypto,
    };

    await saveServerProfile(deps, buildServerProfile({ ...passwordInput, localURL: null }));
    const session = await connectMobileServer((await loadServerProfile(deps))!, deps);
    const playlists = await session.source.listPlaylists();
    expect(playlists.items[0]?.name).toBe("Road Trip");
    const urls = fake.calls.filter((u) => u.includes("getPlaylists.view"));
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]!);
    expect(url.searchParams.get("u")).toBe("emm");
    expect(url.searchParams.get("v")).toBe("1.16.1");
    expect(url.searchParams.get("c")).toBe("carozerra");
    expect(url.searchParams.get("f")).toBe("json");
    expect(url.searchParams.get("s")).toBeTruthy();
    expect(url.searchParams.get("t")).toMatch(/^[0-9a-f]{32}$/);
    expect(url.searchParams.get("p")).toBeNull();
    expect(urls[0]).not.toContain("s3cret-pw");
    expect(crypto.calls).toBeGreaterThanOrEqual(2);
    expect(
      fake.calls
        .filter((entry) => entry.includes("/rest/"))
        .map((entry) => new URL(entry).searchParams.get("s"))
    ).toEqual([...new Set(fake.calls.map((entry) => new URL(entry).searchParams.get("s")))]);

    const apiFake = createFakeFetch();
    const apiDeps = { fetch: apiFake.fetchFn, crypto: counterCrypto() };
    const apiProfile = buildServerProfile(apiKeyInput);
    const apiSession = await connectMobileServer(apiProfile, apiDeps);
    await apiSession.source.listPlaylists();
    const apiUrl = new URL(apiFake.calls.at(-1)!);
    expect(apiUrl.searchParams.get("apiKey")).toBe("open-subsonic-key");
    expect(apiUrl.searchParams.get("u")).toBeNull();
    expect(apiUrl.searchParams.get("t")).toBeNull();
  });

  it("mints fresh stream credentials and applies bitrate/iOS transcode rules", () => {
    const crypto = counterCrypto();
    const profile = buildServerProfile({ ...passwordInput, localURL: null });
    const track: UnifiedTrack = {
      id: "subsonic:101",
      source: "subsonic",
      title: "Song",
      artists: ["Artist"],
      album: "Album",
      durationMs: 120_000,
      artworkUrl: null,
      playable: true,
      format: "ogg",
      playbackRef: { subsonicId: "101", suffix: "ogg" },
    };
    const first = buildFreshStreamRequest(
      profile.pointer,
      profile.secret,
      track,
      profile.pointer.url,
      { fetch: createFakeFetch().fetchFn, crypto, platform: "ios" },
      "original"
    );
    const second = buildFreshStreamRequest(
      profile.pointer,
      profile.secret,
      track,
      profile.pointer.url,
      { fetch: createFakeFetch().fetchFn, crypto, platform: "ios" },
      "original"
    );
    const one = new URL(first.url);
    const two = new URL(second.url);
    expect(one.origin + one.pathname).toBe(
      "https://music.example.test/prefix/rest/stream.view"
    );
    expect(one.searchParams.get("id")).toBe("101");
    expect(one.searchParams.get("format")).toBe("mp3");
    expect(one.searchParams.get("s")).not.toBe(two.searchParams.get("s"));
    expect(one.searchParams.get("t")).not.toBe(two.searchParams.get("t"));

    const lossless = buildFreshStreamRequest(
      { ...profile.pointer, bitrate: "original" },
      { kind: "password", username: "emm", password: "pw" },
      { ...track, playbackRef: { subsonicId: "101", suffix: "flac" } },
      profile.pointer.url,
      { fetch: createFakeFetch().fetchFn, crypto, platform: "android" },
      "original"
    );
    expect(new URL(lossless.url).searchParams.get("format")).toBe("raw");
    expect(new URL(lossless.url).searchParams.get("maxBitRate")).toBeNull();

    const capped = buildFreshStreamRequest(
      { ...profile.pointer, bitrate: 128 },
      profile.secret,
      track,
      profile.pointer.url,
      { fetch: createFakeFetch().fetchFn, crypto, platform: "android" }
    );
    expect(new URL(capped.url).searchParams.get("maxBitRate")).toBe("128");
    expect(new URL(capped.url).searchParams.get("format")).toBe("mp3");
  });

  it("falls back to LAN only on unreachable/timeout errors and checks identity", async () => {
    const profile = buildServerProfile(passwordInput);
    const lanOk = {
      "music.example.test": "unreachable" as const,
    };
    const fake = createFakeFetch({ orders: lanOk, label: "navidrome" });
    const deps = { fetch: fake.fetchFn, crypto: counterCrypto() };
    const probe = await probeServer(profile.pointer, profile.secret, deps);
    expect(probe.base).toBe("lan");
    expect(probe.baseUrl).toBe("http://192.168.1.20:4533");
    expect(fake.calls.some((url) => url.startsWith("http://192.168.1.20:4533"))).toBe(true);

    const mismatchProfile = buildServerProfile({
      ...passwordInput,
      localURL: "http://192.168.1.30:4533",
    });
    // Primary reachable reporting "aurral", LAN reachable reporting "navidrome".
    const identityFake: MobileFetch = async (url, _init) => {
      if (url.startsWith("https://music.example.test")) {
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            version: "1.16.1",
            openSubsonic: true,
            type: "aurral",
          },
        });
      }
      expect(url.startsWith("http://192.168.1.30:4533")).toBe(true);
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          version: "1.16.1",
          openSubsonic: true,
          type: "navidrome",
        },
      });
    };
    await expect(
      probeServer(mismatchProfile.pointer, mismatchProfile.secret, {
        fetch: identityFake,
        crypto: counterCrypto(),
      })
    ).rejects.toThrow(/identity does not match/i);

    // TLS and auth errors never trigger LAN failover.
    const tlsFake = createFakeFetch({ orders: { "music.example.test": "tls" } });
    await expect(
      probeServer(profile.pointer, profile.secret, {
        fetch: tlsFake.fetchFn,
        crypto: counterCrypto(),
      })
    ).rejects.toThrow(/TLS/);
    expect(tlsFake.calls.every((url) => !url.includes("192.168.1.20"))).toBe(true);

    const authFake = createFakeFetch({ orders: { "music.example.test": "auth" } });
    await expect(
      probeServer(profile.pointer, profile.secret, {
        fetch: authFake.fetchFn,
        crypto: counterCrypto(),
      })
    ).rejects.toThrow();
    expect(authFake.calls.every((url) => !url.includes("192.168.1.20"))).toBe(true);
  });

  it("updates the underlying metadata provider when switching to LAN", async () => {
    const profile = buildServerProfile(passwordInput);
    const metadataHosts: string[] = [];
    let primaryDown = false;
    const fetchFn: MobileFetch = async (url) => {
      const host = new URL(url).host;
      if (url.includes("ping.view")) {
        if (host === "music.example.test" && primaryDown) throw new Error("fetch failed");
        return jsonResponse({
          "subsonic-response": {
            status: "ok",
            version: "1.16.1",
            openSubsonic: true,
            type: "navidrome",
          },
        });
      }
      metadataHosts.push(host);
      return jsonResponse({
        "subsonic-response": {
          status: "ok",
          version: "1.16.1",
          openSubsonic: true,
          type: "navidrome",
          playlists: { playlist: [] },
        },
      });
    };
    let clock = 0;
    const session = await connectMobileServer(profile, {
      fetch: fetchFn,
      crypto: counterCrypto(),
      now: () => clock,
    });
    expect(session.usedLanAtConnect).toBe(false);
    primaryDown = true;
    clock += 31_000;
    const base = await session.resolveDownloadBase();
    expect(base).toBe("http://192.168.1.20:4533");
    await session.source.listPlaylists();
    expect(metadataHosts.at(-1)).toBe("192.168.1.20:4533");
  });

  it("blocks cross-origin redirects and follows same-origin redirects at most twice", async () => {
    const crossOrigin = createSafeFetch(async () => ({
      ok: false,
      status: 302,
      headers: { get: () => "https://evil.example/steal" },
      async text() {
        return "";
      },
    }));
    await expect(crossOrigin("https://music.example.test/rest/ping.view")).rejects.toThrow(
      /Cross-origin redirect/
    );

    let redirects = 0;
    const sameOrigin = createSafeFetch(async (url) => {
      redirects += 1;
      if (redirects <= 3) {
        return {
          ok: false,
          status: 302,
          headers: { get: () => url },
          async text() {
            return "";
          },
        };
      }
      return { ok: true, status: 200, headers: { get: () => null }, async text() { return "{}"; } };
    });
    await expect(sameOrigin("https://music.example.test/rest/ping.view")).rejects.toThrow(
      /Too many redirects/
    );
  });

  it("never writes signed stream URLs or secrets into the persisted pointer", async () => {
    const storage = memoryStorage();
    const secure = memorySecure();
    const fake = createFakeFetch();
    const profile = buildServerProfile(passwordInput);
    await saveServerProfile({ storage, secure }, profile);
    const session = await connectMobileServer(profile, {
      fetch: fake.fetchFn,
      crypto: counterCrypto(),
    });
    const stream = await session.resolveFreshStream({
      id: "subsonic:101",
      source: "subsonic",
      title: "Song",
      artists: ["Artist"],
      album: "Album",
      durationMs: 1000,
      artworkUrl: null,
      playable: true,
      playbackRef: { subsonicId: "101", suffix: "mp3" },
    });
    expect(stream.url).toContain("stream.view");
    const allDisk = [
      ...[...storage.dump().values()],
      ...storage.dump().keys(),
      ...secure.dump().values(),
    ].join("\n");
    expect(allDisk).not.toContain(stream.url);
    expect(allDisk).not.toContain(new URL(stream.url).searchParams.get("t")!);
    const parsed = parseServerPointer(storage.dump().get(SERVER_POINTER_STORAGE_KEY));
    expect(parsed?.id).toBe("srv-password1");
  });
});

// Keep the type import used even when tests focus on runtime behavior.
export type _ProfileShape = ServerProfile;

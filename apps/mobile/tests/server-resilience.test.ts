import { afterEach, describe, expect, it, vi } from "vitest";

import { buildServerProfile, type ServerFormInput } from "../src/server/profile.js";
import {
  createSecureStorePort,
  clearServerProfile,
  loadServerProfile,
  saveServerProfile,
  SecureStoreUnavailableError,
  type AsyncStoragePort,
  type SecureStorePort,
} from "../src/server/persistence.js";
import {
  connectMobileServer,
  createSafeFetch,
  type MobileFetch,
  type MobileServerDeps,
} from "../src/server/subsonic.js";

const PRIMARY = "music.example.test";
const LAN = "192.168.1.20:4533";

const passwordInput: ServerFormInput = {
  id: "srv-password1",
  url: `https://${PRIMARY}`,
  localURL: `http://${LAN}`,
  authKind: "password",
  username: "emm",
  password: "s3cret-pw",
};

interface Host {
  up: boolean | "tls";
  type?: string;
  folder?: string;
}

function network() {
  const hosts: Record<string, Host> = { [PRIMARY]: { up: true }, [LAN]: { up: true } };
  const calls: URL[] = [];
  let clock = 0;
  const fetch: MobileFetch = async (raw) => {
    const url = new URL(raw);
    calls.push(url);
    const host = hosts[url.host]!;
    if (host.up === "tls") throw new Error("TLS handshake failed: certificate");
    if (!host.up) throw new Error("Network request failed");
    const body = {
      status: "ok",
      version: "1.16.1",
      openSubsonic: true,
      type: host.type ?? "navidrome",
      openSubsonicExtensions: [{ name: "apiKeyAuthentication" }],
      musicFolders: { musicFolder: [{ id: 1, name: host.folder ?? "Music" }] },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ "subsonic-response": body }),
    };
  };
  let salt = 0;
  const deps: MobileServerDeps = {
    fetch,
    crypto: { getRandomBytes: (n) => new Uint8Array(n).fill(++salt % 255) },
    now: () => clock,
  };
  const credentialed = (host: string) =>
    calls.filter(
      (url) =>
        url.host === host &&
        ["u", "t", "p", "apiKey"].some((key) => url.searchParams.has(key))
    );
  const primaryPings = () =>
    calls.filter((url) => url.host === PRIMARY && url.pathname.endsWith("/ping.view"));
  return {
    hosts,
    calls,
    deps,
    credentialed,
    primaryPings,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function memory() {
  const disk = new Map<string, string>();
  const keychain = new Map<string, string>();
  const storage: AsyncStoragePort = {
    getItem: async (key) => disk.get(key) ?? null,
    setItem: async (key, value) => void disk.set(key, value),
    removeItem: async (key) => void disk.delete(key),
  };
  const secure: SecureStorePort = {
    getItemAsync: async (key) => keychain.get(key) ?? null,
    setItemAsync: async (key, value) => void keychain.set(key, value),
    deleteItemAsync: async (key) => void keychain.delete(key),
  };
  return { disk, keychain, storage, secure };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SecureStore safety", () => {
  const locked = async (): Promise<string | null> => {
    throw new Error("User interaction is not allowed.");
  };

  it("deletes nothing when the keychain read fails", async () => {
    const { disk, keychain, storage, secure } = memory();
    await saveServerProfile({ storage, secure }, buildServerProfile(passwordInput));
    const before = [[...disk], [...keychain]];
    await expect(
      loadServerProfile({ storage, secure: { ...secure, getItemAsync: locked } })
    ).rejects.toBeInstanceOf(SecureStoreUnavailableError);
    expect([[...disk], [...keychain]]).toEqual(before);
    expect((await loadServerProfile({ storage, secure }))?.pointer.id).toBe(passwordInput.id);
  });

  it("does not delete an unreadable secret when rolling back a failed save", async () => {
    const { keychain, storage, secure } = memory();
    const profile = buildServerProfile(passwordInput);
    await saveServerProfile({ storage, secure }, profile);
    await expect(
      saveServerProfile(
        {
          storage,
          secure: {
            ...secure,
            getItemAsync: locked,
            setItemAsync: async () => {
              throw new Error("locked");
            },
          },
        },
        profile
      )
    ).rejects.toThrow("locked");
    expect(keychain.size).toBe(1);
  });

  it("surfaces deletion errors, keeps the pointer for retry and uses the live id", async () => {
    const { storage, secure, keychain, disk } = memory();
    const profile = buildServerProfile(passwordInput);
    await saveServerProfile({ storage, secure }, profile);
    const unavailable = { ...storage, getItem: locked };
    const fail = async () => { throw new Error("deletion unavailable"); };
    await expect(clearServerProfile({ storage: unavailable, secure: { ...secure, deleteItemAsync: fail } }, profile.pointer.id)).rejects.toThrow(/deletion/);
    expect(disk.size).toBe(1);
    await expect(clearServerProfile({ storage: { ...unavailable, removeItem: fail }, secure }, profile.pointer.id)).rejects.toThrow(/deletion/);
    expect(keychain.size).toBe(0);
    await clearServerProfile({ storage: unavailable, secure }, profile.pointer.id);
    expect(disk.size).toBe(0);
  });

  it("writes device-only secrets accessible after first unlock", async () => {
    const setItemAsync = vi.fn(async () => {});
    const port = createSecureStorePort({
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 7,
      getItemAsync: async () => null,
      setItemAsync,
      deleteItemAsync: async () => {},
    });
    await port.setItemAsync("k", "v");
    expect(setItemAsync).toHaveBeenCalledWith("k", "v", { keychainAccessible: 7 });
  });
});

describe("LAN failover and pinning", () => {
  it("discards cross-origin responses already redirected by native fetch", async () => {
    const fetch = createSafeFetch(async () => ({
      status: 200, ok: true, url: "https://other.example/music", text: async () => "",
    }));
    await expect(fetch(`https://${PRIMARY}/music`)).rejects.toThrow(/cross-origin/i);
  });
  it("fails back to the primary within 60 s of it recovering", async () => {
    vi.useFakeTimers();
    const net = network();
    const session = await connectMobileServer(buildServerProfile(passwordInput), net.deps);
    net.hosts[PRIMARY]!.up = false;
    net.advance(31_000);
    expect(await session.resolveDownloadBase()).toBe(`http://${LAN}`);

    net.hosts[PRIMARY]!.up = true;
    net.advance(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await session.resolveDownloadBase()).toBe(`https://${PRIMARY}`);
    expect(session.source.getBaseUrl()).toBe(`https://${PRIMARY}`);
    session.dispose();
  });

  it("pings the primary at most once per 30 s across 1,000 resolves", async () => {
    const net = network();
    const session = await connectMobileServer(buildServerProfile(passwordInput), net.deps);
    net.calls.length = 0;
    for (let i = 0; i < 1000; i++) {
      net.advance(120);
      await session.resolveDownloadBase();
    }
    expect(net.primaryPings().length).toBeLessThanOrEqual(4);
  });

  it("re-verifies after a network change instead of trusting the old LAN", async () => {
    const net = network();
    const session = await connectMobileServer(buildServerProfile(passwordInput), net.deps);
    net.hosts[PRIMARY]!.up = false;
    net.advance(31_000);
    await session.resolveDownloadBase();

    net.hosts[LAN]!.type = "cafe-server";
    net.calls.length = 0;
    session.invalidateBase();
    // Browsing must not keep using the LAN while it is unverified.
    expect(session.source.getBaseUrl()).toBe(`https://${PRIMARY}`);
    await expect(session.resolveDownloadBase()).rejects.toThrow(/identity/i);
    expect(net.credentialed(LAN)).toEqual([]);
    session.dispose();
  });

  it("never contacts the LAN after a primary TLS failure", async () => {
    const net = network();
    const session = await connectMobileServer(buildServerProfile(passwordInput), net.deps);
    net.hosts[PRIMARY]!.up = "tls";
    net.advance(31_000);
    net.calls.length = 0;
    await expect(session.resolveDownloadBase()).rejects.toThrow(/TLS/);
    expect(net.calls.every((url) => url.host === PRIMARY)).toBe(true);
  });

  it("sends no credentials to a different server on the saved LAN address", async () => {
    const net = network();
    const first = await connectMobileServer(buildServerProfile(passwordInput), net.deps, {
      confirming: true,
    });
    expect(first.pointer.lanPin).toBeTruthy();
    first.dispose();

    net.hosts[PRIMARY]!.up = false;
    net.hosts[LAN]!.type = "cafe-server";
    net.calls.length = 0;
    await expect(
      connectMobileServer({ pointer: first.pointer, secret: first.secret }, net.deps)
    ).rejects.toThrow(/identity/i);
    expect(net.credentialed(LAN)).toEqual([]);
  });

  it("rejects a same-software server with a different library", async () => {
    const net = network();
    const first = await connectMobileServer(buildServerProfile(passwordInput), net.deps);
    first.dispose();
    net.hosts[PRIMARY]!.up = false;
    net.hosts[LAN]!.folder = "Someone else";
    await expect(
      connectMobileServer({ pointer: first.pointer, secret: first.secret }, net.deps)
    ).rejects.toThrow(/identity/i);
  });

  it("sends nothing to an unpinned LAN host", async () => {
    const net = network();
    net.hosts[PRIMARY]!.up = false;
    await expect(
      connectMobileServer(buildServerProfile(passwordInput), net.deps)
    ).rejects.toThrow(/not been confirmed/);
    expect(net.calls.every((url) => url.host === PRIMARY)).toBe(true);
  });

  it("never sends an API key to a plain-HTTP LAN host automatically", async () => {
    const net = network();
    const profile = buildServerProfile({
      ...passwordInput,
      authKind: "apiKey",
      apiKey: "secret-api-key",
    });
    const session = await connectMobileServer(profile, net.deps);
    expect(net.credentialed(LAN)).toEqual([]);
    net.hosts[PRIMARY]!.up = false;
    net.advance(31_000);
    await expect(session.resolveDownloadBase()).rejects.toThrow(/HTTPS/);
    expect(net.credentialed(LAN)).toEqual([]);
  });

  it("keeps the pin across save and load", async () => {
    const net = network();
    const { storage, secure } = memory();
    const session = await connectMobileServer(buildServerProfile(passwordInput), net.deps, {
      confirming: true,
    });
    await saveServerProfile(
      { storage, secure },
      { pointer: session.pointer, secret: session.secret }
    );
    const loaded = await loadServerProfile({ storage, secure });
    expect(loaded?.pointer.lanPin).toBe(session.pointer.lanPin);
  });
});

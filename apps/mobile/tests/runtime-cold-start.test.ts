import { describe, expect, it, vi } from "vitest";
import { device, MobileRuntime, seedDevice } from "./runtimeDevice";

describe("runtime cold start", () => {
  it("publishes only local cover art and reports a failed logout before retrying", async () => {
    device.disk.clear();
    device.keychain.clear();
    seedDevice();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      "subsonic-response": { status: "ok", version: "1.16.1", openSubsonic: true, type: "fixture" },
    })));
    const runtime = new MobileRuntime();
    try {
      await runtime.init();
      expect(runtime.getState().connection).toBe("connected");
      await vi.waitFor(() => expect(device.artwork.at(-1)).toBe("file:///cache/cover-uuid.jpg"));
      device.deletionFails = true;
      await expect(runtime.disconnect()).rejects.toThrow(/deletion failed/i);
      expect(runtime.getState().connection).toBe("connected");
      expect(device.keychain.size).toBe(1);
      device.deletionFails = false;
      await runtime.disconnect();
      expect(device.keychain.size).toBe(0);
      expect(runtime.getState().connection).toBe("local-only");
    } finally {
      device.deletionFails = false;
      vi.unstubAllGlobals();
      await runtime.dispose();
    }
  });

  it("shows the saved queue while the server is still connecting", async () => {
    seedDevice();
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const runtime = new MobileRuntime();
    void runtime.init();
    await vi.waitFor(() => {
      expect(runtime.getState().initialized).toBe(true);
      expect(runtime.getPlaybackSnapshot().current?.track.title).toBe("Saved Song");
    });
    expect(runtime.getState().connection).toBe("connecting");
    vi.unstubAllGlobals();
  });

  it("keeps a locked login and reconnects when the app becomes active", async () => {
    device.disk.clear();
    device.keychain.clear();
    seedDevice();
    device.keychainLocked = true;
    vi.stubGlobal("fetch", async () => {
      throw new Error("Network request failed");
    });
    const runtime = new MobileRuntime();
    await runtime.init();
    expect(runtime.getState().message).toMatch(/locked/i);
    expect(device.keychain.size).toBe(1);
    expect(device.disk.has("carozerra.mobile.server.pointer.v1")).toBe(true);
    expect(device.disk.has("carozerra.mobile.playback.v1")).toBe(true);

    device.keychainLocked = false;
    runtime.handleAppActive();
    await vi.waitFor(() =>
      expect(runtime.getState().message).toMatch(/Could not reconnect/)
    );
    vi.unstubAllGlobals();
  });
});

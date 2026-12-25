import { vi } from "vitest";

const device = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  keychain: new Map<string, string>(),
  keychainLocked: false,
  sources: [] as string[],
  writes: [] as number[],
  listener: null as null | ((status: Record<string, unknown>) => void),
  hangSeek: false,
  artwork: [] as string[],
  deletionFails: false,
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => device.disk.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      device.writes.push(Buffer.byteLength(value));
      device.disk.set(key, value);
    },
    removeItem: async (key: string) => void device.disk.delete(key),
  },
}));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => {
    if (device.keychainLocked) throw new Error("User interaction is not allowed.");
    return device.keychain.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => void device.keychain.set(key, value),
  deleteItemAsync: async (key: string) => {
    if (device.deletionFails) throw new Error("Keychain deletion failed");
    device.keychain.delete(key);
  },
}));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (n: number) => new Uint8Array(n).fill(7),
  randomUUID: () => "uuid",
}));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: async () => null }));
vi.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///docs/",
  cacheDirectory: "file:///cache/",
  FileSystemSessionType: { FOREGROUND: 1 },
  createDownloadResumable: (_url: string, uri: string) => ({
    downloadAsync: async () => ({ status: 200, uri }), cancelAsync: async () => {},
  }),
  getInfoAsync: async () => ({ exists: false }),
  makeDirectoryAsync: async () => {},
  deleteAsync: async () => {},
}));
vi.mock("expo-audio", () => ({
  createAudioPlayer: () => ({
    replace: (source: { uri: string }) => device.sources.push(source.uri),
    play: () => {},
    pause: () => {},
    seekTo: async () => { if (device.hangSeek) await new Promise(() => {}); },
    remove: () => {},
    setActiveForLockScreen: () => {},
    updateLockScreenMetadata: (metadata: { artworkUrl: string }) => device.artwork.push(metadata.artworkUrl),
    clearLockScreenControls: () => {},
    addListener: (_type: string, listener: typeof device.listener) => {
      device.listener = listener;
      return { remove: () => { device.listener = null; } };
    },
  }),
  clearAllPreloadedSources: async () => {},
  preload: async () => {},
  setAudioModeAsync: async () => {},
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@react-native-community/netinfo", () => ({ default: {
  fetch: async () => null, addEventListener: () => () => {},
} }));
vi.mock("../modules/backup-exclusion/index", () => ({
  excludeDirectoryFromBackup: async () => {},
  isBackupExclusionAvailable: () => true,
}));

const { MobileRuntime } = await import("../src/playback/bootstrap.js");
export { MobileRuntime, device };

export function seedDevice() {
  device.disk.set(
    "carozerra.mobile.server.pointer.v1",
    JSON.stringify({
      version: 1,
      id: "srv-cold01",
      url: "https://music.example.test",
      authKind: "password",
      bitrate: "original",
    })
  );
  device.keychain.set(
    "server.srv-cold01",
    JSON.stringify({ kind: "password", username: "emm", password: "pw" })
  );
  device.disk.set(
    "carozerra.mobile.playback.v1",
    JSON.stringify({
      version: 1,
      occurrenceIds: ["occ-1"],
      trackIds: ["subsonic:1"],
      currentId: "occ-1",
      shuffle: false,
      cursor: 0,
      positionSeconds: 12,
      tracks: [
        {
          id: "subsonic:1",
          title: "Saved Song",
          artists: ["Artist"],
          album: "Album",
          durationMs: 60_000,
          subsonicId: "1",
        },
      ],
    })
  );
}


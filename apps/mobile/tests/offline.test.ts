import { describe, expect, it, vi } from "vitest";

import type { AsyncStoragePort } from "../src/server/persistence.js";
import {
  OfflineFileStore,
  verifyAudioIntegrity,
  type DownloadProgress,
  type DownloadResult,
  type DownloadTaskHandle,
  type OfflineFsPort,
} from "../src/offline/files.js";
import {
  OfflineQueue,
  OFFLINE_QUEUE_STORAGE_KEY,
  type OfflineResolvedRequest,
} from "../src/offline/queue.js";

function memoryStorage(initial?: Record<string, string>): AsyncStoragePort & {
  dump(): Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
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

function sampleMp3(): Uint8Array {
  const bytes = new Uint8Array(2048);
  bytes.set([0xff, 0xfb, 0x90, 0x64]);
  for (let i = 4; i < bytes.length; i++) bytes[i] = i & 0xff;
  return bytes;
}

function mp3WithTitle(title: string): Uint8Array {
  const text = `\u0000${title}`;
  const frameBody = Uint8Array.from(Array.from(text, (ch) => ch.charCodeAt(0)));
  const frameSize = frameBody.length;
  const header = [0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, frameSize + 10];
  const frameHead = [
    0x54, 0x49, 0x54, 0x32, // TIT2
    0x00, 0x00, 0x00, frameSize,
    0x00, 0x00,
  ];
  return Uint8Array.from([...header, ...frameHead, ...frameBody, 0xff, 0xfb, 0x90, 0x64]);
}

interface BehaviorContext {
  options: Parameters<OfflineFsPort["downloadResumable"]>[0];
  resolve: (result: DownloadResult | undefined) => void;
  reject: (error: Error) => void;
  cancelled: () => boolean;
}

class FakeOfflineFs implements OfflineFsPort {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();
  readonly backupExcluded = new Set<string>();
  readonly removed: string[] = [];
  backupFail = false;
  behaviors: Array<(ctx: BehaviorContext) => void> = [];
  lastTask: DownloadTaskHandle | null = null;
  lastCanceled = false;
  defaultBytes: Uint8Array = sampleMp3();

  downloadResumable(options: Parameters<OfflineFsPort["downloadResumable"]>[0]) {
    let canceled = false;
    let settleResolve!: (result: DownloadResult | undefined) => void;
    let settleReject!: (error: Error) => void;
    const result = new Promise<DownloadResult | undefined>((resolve, reject) => {
      settleResolve = resolve;
      settleReject = reject;
    });
    const task: DownloadTaskHandle = {
      result,
      cancel: () => {
        canceled = true;
        this.lastCanceled = true;
        settleReject(new Error("Download cancelled"));
      },
    };
    this.lastTask = task;
    const behavior = this.behaviors.shift();
    if (behavior) {
      behavior({
        options,
        resolve: settleResolve,
        reject: settleReject,
        cancelled: () => canceled,
      });
    } else {
      queueMicrotask(() => {
        if (canceled) return;
        const bytes = this.defaultBytes;
        this.files.set(options.fileUri, bytes);
        options.onProgress?.({ bytes: bytes.length, expectedBytes: bytes.length });
        settleResolve({ status: 200, bytes: bytes.length });
      });
    }
    return task;
  }

  async getInfo(uri: string) {
    const bytes = this.files.get(uri);
    return { exists: Boolean(bytes), size: bytes?.length ?? 0 };
  }

  async listCacheFiles(root: string) {
    return [...this.files].filter(([uri]) => uri.startsWith(root) && !uri.endsWith(".part"))
      .map(([uri, data]) => ({ uri, size: data.length, modified: 0 }));
  }

  async readPrefix(uri: string, length: number) {
    const bytes = this.files.get(uri);
    if (!bytes) throw new Error("missing file");
    return bytes.slice(0, length);
  }

  async move(fromUri: string, toUri: string) {
    const bytes = this.files.get(fromUri);
    if (!bytes) throw new Error("missing source");
    this.files.set(toUri, bytes);
    this.files.delete(fromUri);
  }

  async remove(uri: string) {
    this.removed.push(uri);
    for (const key of [...this.files.keys()]) {
      if (key === uri || key.startsWith(`${uri}/`)) this.files.delete(key);
    }
    this.dirs.delete(uri);
  }

  async makeDirectory(uri: string) {
    this.dirs.add(uri);
  }

  async ensureBackupExcluded(dirUri: string) {
    if (this.backupFail) throw new Error("Backup exclusion unavailable");
    this.backupExcluded.add(dirUri);
  }
}

function setup(options: { platform?: "ios" | "android" | "other"; storage?: AsyncStoragePort } = {}) {
  const fs = new FakeOfflineFs();
  const store = new OfflineFileStore({
    fs,
    documentRoot: "file:///documents/",
    cacheRoot: "file:///cache/",
    platform: options.platform ?? "ios",
  });
  const storage = (options.storage ?? memoryStorage()) as ReturnType<typeof memoryStorage>;
  const resolveCalls: Array<{ serverId: string; trackId: string; quality: unknown }> = [];
  return { fs, store, storage, resolveCalls };
}

describe("offline file verification", () => {
  it("recognizes valid audio and rejects corrupt or mismatched files before commit", () => {
    const ok = verifyAudioIntegrity(sampleMp3(), 2048, { expectedFormat: "mp3" });
    expect(ok.format).toBe("mp3");
    expect(() => verifyAudioIntegrity(new Uint8Array([1, 2, 3, 4, 5]), 5)).toThrow(
      /not a recognized audio container/
    );
    expect(() =>
      verifyAudioIntegrity(sampleMp3(), 2048, { expectedBytes: 1024 })
    ).toThrow(/size mismatch/);
    expect(() =>
      verifyAudioIntegrity(sampleMp3(), 2048, { expectedFormat: "flac" })
    ).toThrow(/container mismatch/);
    expect(() =>
      verifyAudioIntegrity(mp3WithTitle("Other Song"), 2048 + 32, {
        expectedFormat: "mp3",
        identity: { title: "Expected Song" },
      })
    ).toThrow(/identity mismatch/);
    const matching = verifyAudioIntegrity(mp3WithTitle("Expected Song"), 2048 + 32, {
      expectedFormat: "mp3",
      identity: { title: "Expected Song" },
    });
    expect(matching.identity.title).toBe("Expected Song");
  });
});

describe("OfflineQueue", () => {
  it("downloads one job, persists only safe fields and emits progress", async () => {
    const { fs, store, storage, resolveCalls } = setup();
    const progress: DownloadProgress[] = [];
    fs.behaviors.push(({ options, resolve }) => {
      fs.files.set(options.fileUri, sampleMp3());
      for (let bytes = 1; bytes <= 1000; bytes++) options.onProgress?.({ bytes, expectedBytes: 2048 });
      resolve({ status: 200, bytes: 2048 });
    });
    const changes: number[] = [];
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async (job) => {
        resolveCalls.push(job);
        return {
          request: {
            url: "https://music.example.test/rest/stream.view?id=101&t=secret-token",
            headers: { Authorization: "Bearer secret" },
          },
          expectedFormat: "mp3",
        };
      },
      onChange: (records) => {
        changes.push(records.length);
        const first = records[0];
        if (first?.state === "downloading" && first.bytes > 0) progress.push({ bytes: first.bytes, expectedBytes: 2048 });
      },
    });
    await queue.start();
    const record = await queue.enqueue({
      serverId: "srv-abcdef",
      trackId: "subsonic:101",
      quality: 128,
    });
    expect(record.state).toBe("queued");
    await queue.whenIdle();
    const done = queue.getRecord("srv-abcdef", "subsonic:101")!;
    expect(done.state).toBe("ready");
    expect(done.bytes).toBe(2048);
    expect(done.relativePath).toMatch(/^saved-library\/server-[0-9a-f]+\/[0-9a-f]+\.mp3$/);
    expect(resolveCalls).toHaveLength(1);
    expect(fs.backupExcluded.has(store.savedDirUri("srv-abcdef"))).toBe(true);
    expect(fs.files.has(store.resolveSavedRelative(done.relativePath))).toBe(true);

    const persisted = storage.dump().get(OFFLINE_QUEUE_STORAGE_KEY)!;
    const parsed = JSON.parse(persisted) as { version: number; records: Array<Record<string, unknown>> };
    expect(parsed.version).toBe(1);
    expect(parsed.records).toEqual([
      {
        serverId: "srv-abcdef",
        trackId: "subsonic:101",
        quality: 128,
        state: "ready",
        bytes: 2048,
        relativePath: done.relativePath,
      },
    ]);
    expect(persisted).not.toContain("secret-token");
    expect(persisted).not.toContain("Bearer");
    expect(persisted).not.toContain("https://");
    expect(changes.length).toBeGreaterThan(0);
    expect(progress).toHaveLength(1);
  });

  it("cancels an in-flight transfer and removes the partial file", async () => {
    const { fs, store, storage } = setup();
    fs.behaviors.push((ctx) => {
      ctx.options.onProgress?.({ bytes: 100, expectedBytes: 1000 });
    });
    let releaseResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async () => {
        await gate;
        return {
          request: { url: "https://music.example.test/rest/stream.view?id=101" },
          expectedFormat: "mp3",
        };
      },
    });
    await queue.start();
    await queue.enqueue({ serverId: "srv-abcdef", trackId: "subsonic:101", quality: "original" });
    const cancelled = await queue.cancel("srv-abcdef", "subsonic:101");
    expect(cancelled).toBe(true);
    releaseResolve();
    await queue.whenIdle();
    expect(queue.getRecords()).toHaveLength(0);
    expect(fs.backupExcluded.size).toBe(0);
    const saved = [...fs.files.keys()].filter((key) => key.includes("saved-library"));
    expect(saved).toHaveLength(0);
    expect(JSON.parse(storage.dump().get(OFFLINE_QUEUE_STORAGE_KEY)!).records).toEqual([]);
  });

  it("fails corrupt partial downloads and supports retry", async () => {
    const { fs, store, storage } = setup();
    let attempt = 0;
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async (): Promise<OfflineResolvedRequest> => {
        attempt += 1;
        return {
          request: {
            url: `https://music.example.test/rest/stream.view?id=101&s=salt-${attempt}&t=token-${attempt}`,
          },
          expectedFormat: "mp3",
        };
      },
    });
    fs.behaviors.push((ctx) => {
      const bad = new Uint8Array([9, 8, 7, 6, 5]);
      fs.files.set(ctx.options.fileUri, bad);
      ctx.resolve({ status: 200, bytes: bad.length });
    });
    await queue.start();
    await queue.enqueue({ serverId: "srv-abcdef", trackId: "subsonic:101", quality: 128 });
    await queue.whenIdle();
    const failed = queue.getRecord("srv-abcdef", "subsonic:101")!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(/not a recognized audio container/);
    expect(failed.error).not.toContain("salt-1");
    expect(failed.error).not.toContain("token-1");
    expect([...fs.files.keys()].filter((k) => k.endsWith(".part"))).toHaveLength(0);

    expect(await queue.retry("srv-abcdef", "subsonic:101")).toBe(true);
    await queue.whenIdle();
    const ready = queue.getRecord("srv-abcdef", "subsonic:101")!;
    expect(ready.state).toBe("ready");
    expect(attempt).toBe(2);
  });

  it("fails closed when iOS backup exclusion is unavailable", async () => {
    const { fs, store, storage } = setup();
    fs.backupFail = true;
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async () => ({
        request: { url: "https://music.example.test/rest/stream.view?id=101" },
        expectedFormat: "mp3",
      }),
    });
    await queue.start();
    await queue.enqueue({ serverId: "srv-abcdef", trackId: "subsonic:101", quality: "original" });
    await queue.whenIdle();
    const record = queue.getRecord("srv-abcdef", "subsonic:101")!;
    expect(record.state).toBe("failed");
    expect(record.error).toMatch(/Backup exclusion unavailable/);
    expect([...fs.files.keys()]).toHaveLength(0);
  });

  it("requeues interrupted jobs on launch and deletes ready downloads", async () => {
    const storage = memoryStorage({
      [OFFLINE_QUEUE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        records: [
          {
            serverId: "srv-abcdef",
            trackId: "subsonic:101",
            quality: 128,
            state: "downloading",
            bytes: 512,
            relativePath: "",
          },
        ],
      }),
    });
    const { fs, store, resolveCalls } = setup({ storage });
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async (job) => {
        resolveCalls.push(job);
        return {
          request: { url: "https://music.example.test/rest/stream.view?id=101" },
          expectedFormat: "mp3",
        };
      },
    });
    await queue.start();
    await queue.whenIdle();
    expect(resolveCalls).toHaveLength(1);
    const ready = queue.getRecord("srv-abcdef", "subsonic:101")!;
    expect(ready.state).toBe("ready");
    const finalUri = store.resolveSavedRelative(ready.relativePath);
    expect(fs.files.has(finalUri)).toBe(true);

    expect(await queue.delete("srv-abcdef", "subsonic:101")).toBe(true);
    expect(queue.getRecord("srv-abcdef", "subsonic:101")).toBeNull();
    expect(fs.files.has(finalUri)).toBe(false);
  });

  it("purges pending jobs and private cache on logout while keeping explicit saves", async () => {
    const storage = memoryStorage({
      [OFFLINE_QUEUE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        records: [
          {
            serverId: "srv-abcdef",
            trackId: "subsonic:ready1",
            quality: "original",
            state: "ready",
            bytes: 2048,
            relativePath: "saved-library/server-00000000/00000000.mp3",
          },
          {
            serverId: "srv-abcdef",
            trackId: "subsonic:queued1",
            quality: 128,
            state: "failed",
            bytes: 0,
            relativePath: "",
          },
          {
            serverId: "srv-other",
            trackId: "subsonic:queued2",
            quality: 128,
            state: "failed",
            bytes: 0,
            relativePath: "",
          },
        ],
      }),
    });
    const { fs, store } = setup({ storage });
    await fs.makeDirectory(store.cacheDirUri("srv-abcdef"));
    await fs.makeDirectory(store.cacheDirUri("srv-other"));
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async () => ({
        request: { url: "https://music.example.test/rest/stream.view?id=x" },
      }),
    });
    await queue.start();
    await queue.whenIdle();
    await queue.purgeServer("srv-abcdef");
    expect(queue.getRecord("srv-abcdef", "subsonic:queued1")).toBeNull();
    expect(queue.getRecord("srv-abcdef", "subsonic:ready1")?.state).toBe("ready");
    expect(queue.getRecord("srv-other", "subsonic:queued2")).not.toBeNull();
    expect(fs.dirs.has(store.cacheDirUri("srv-abcdef"))).toBe(false);
    expect(fs.dirs.has(store.cacheDirUri("srv-other"))).toBe(true);
  });

  it("shares lookahead, partitions by quality and format, evicts and cancels at logout", async () => {
    const { fs, storage } = setup();
    const store = new OfflineFileStore({ fs, cacheLimitBytes: 4096, cacheRoot: "file:///cache", documentRoot: "file:///docs" });
    const request = { url: "https://music.example/stream" };
    const queue = new OfflineQueue({ storage, files: store, resolveRequest: async () => ({ request }) });
    await queue.start();
    const input = { serverId: "srv-abcdef", trackId: "subsonic:101", expectedFormat: "mp3", request };
    const download = vi.spyOn(fs, "downloadResumable");
    const [a, b] = await Promise.all([queue.prefetchCache(input), queue.prefetchCache(input)]);
    expect(a).toBe(b);
    expect(download).toHaveBeenCalledTimes(1);
    expect(await queue.resolveOfflineUri(input.serverId, input.trackId, "mp3", 96)).toBeNull();
    expect(await queue.resolveOfflineUri(input.serverId, input.trackId, "flac")).toBeNull();
    const second = await queue.prefetchCache({ ...input, quality: 96 });
    expect(second).not.toBe(a);
    await queue.prefetchCache({ ...input, quality: 320 });
    expect(fs.files.has(a!)).toBe(false);
    expect(fs.files.size).toBe(2);
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    fs.behaviors.push(() => started());
    const cancelled = expect(queue.prefetchCache(input)).rejects.toThrow(/cancel/i);
    await ready;
    await queue.purgeServer(input.serverId);
    await cancelled;
    expect(fs.lastCanceled).toBe(true);
    expect(fs.files.size).toBe(0);
  });

  it("resolves verified saved, cache or live sources in priority order", async () => {
    const { fs, store, storage } = setup();
    const queue = new OfflineQueue({
      storage,
      files: store,
      resolveRequest: async () => ({
        request: { url: "https://music.example.test/rest/stream.view?id=101" },
      }),
    });
    await queue.start();
    expect(await queue.resolveOfflineUri("srv-abcdef", "subsonic:101", "mp3")).toBeNull();

    const cached = await queue.prefetchCache({
      serverId: "srv-abcdef",
      trackId: "subsonic:101",
      request: { url: "https://music.example.test/rest/stream.view?id=101" },
      expectedFormat: "mp3",
    });
    expect(cached).toContain("audio-cache/server-");
    expect((await queue.resolveOfflineUri("srv-abcdef", "subsonic:101", "mp3"))?.kind).toBe(
      "cache"
    );
    // Corrupt cache entry is ignored.
    fs.files.set(cached, new Uint8Array([0, 1, 2, 3, 4]));
    expect(await queue.resolveOfflineUri("srv-abcdef", "subsonic:101", "mp3")).toBeNull();

    const saved = await store.downloadSaved({
      serverId: "srv-abcdef",
      trackId: "subsonic:101",
      request: { url: "https://music.example.test/rest/stream.view?id=101" },
      expectedFormat: "mp3",
    });
    expect(await store.findVerifiedSaved(saved.relativePath)).toBe(saved.uri);
    fs.files.set(saved.uri, new Uint8Array([1, 2, 3, 4]));
    expect(await store.findVerifiedSaved(saved.relativePath)).toBeNull();
  });
});

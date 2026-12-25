import { describe, expect, it, vi } from "vitest";
import {
  ProviderRegistry,
  QueueEngine,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  PlaybackController,
  createMemoryPlaybackPersistence,
  type BrowseItem,
  type PlaybackCatalogPort,
} from "../src/playback/controller.js";
import {
  MobileQueueAdapter,
  registerResolverProviders,
  type PlaybackAudioMetadata,
  type PlaybackAudioPort,
  type PlaybackAudioStatus,
  type PlaybackSource,
} from "../src/playback/queueAdapter.js";

function track(
  id: string,
  title: string,
  extra: Partial<UnifiedTrack> = {}
): UnifiedTrack {
  return {
    id: `subsonic:${id}`,
    source: "subsonic",
    title,
    artists: ["Artist"],
    album: "Album",
    durationMs: 100_000,
    artworkUrl: null,
    playable: true,
    playbackRef: { subsonicId: id },
    ...extra,
  };
}

class FakeAudioPort implements PlaybackAudioPort {
  readonly listeners = new Set<(status: PlaybackAudioStatus) => void>();
  readonly replaced: PlaybackSource[] = [];
  readonly preloaded: PlaybackSource[] = [];
  readonly seeks: number[] = [];
  readonly volumes: number[] = [];
  readonly lockCalls: PlaybackAudioMetadata[] = [];
  readonly lockUpdates: PlaybackAudioMetadata[] = [];
  lockActive = false;
  clearLockCalls = 0;
  clearedPreloads = 0;
  configureCalls = 0;
  playCalls = 0;
  pauseCalls = 0;
  disposed = false;
  setActiveGates: Array<Promise<void> | null> = [];
  failNextPlay: Error | null = null;

  async configure(): Promise<void> {
    this.configureCalls += 1;
  }

  replace(source: PlaybackSource): void {
    this.replaced.push(source);
  }

  async play(): Promise<void> {
    if (this.failNextPlay) {
      const err = this.failNextPlay;
      this.failNextPlay = null;
      throw err;
    }
    this.playCalls += 1;
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1;
  }

  async seek(seconds: number): Promise<void> {
    this.seeks.push(seconds);
  }

  async stop(): Promise<void> {
    await this.pause();
  }

  async setVolume(volume01: number): Promise<void> {
    this.volumes.push(volume01);
  }

  async preload(source: PlaybackSource): Promise<void> {
    this.preloaded.push(source);
  }

  clearPreload(): void {
    this.clearedPreloads += 1;
  }

  async setActiveForLockScreen(metadata: PlaybackAudioMetadata): Promise<void> {
    this.lockCalls.push(metadata);
    const gate = this.setActiveGates.shift();
    if (gate) await gate;
    this.lockActive = true;
  }

  updateLockScreenMetadata(metadata: PlaybackAudioMetadata): void {
    this.lockUpdates.push(metadata);
  }

  clearLockScreenControls(): void {
    this.lockActive = false;
    this.clearLockCalls += 1;
  }

  subscribeStatus(listener: (status: PlaybackAudioStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(partial: Partial<PlaybackAudioStatus>): void {
    const status: PlaybackAudioStatus = {
      currentTime: 0,
      duration: 0,
      playing: false,
      buffering: false,
      isLoaded: false,
      didJustFinish: false,
      ...partial,
    };
    for (const listener of Array.from(this.listeners)) listener(status);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
  }
}

class FakeCatalog implements PlaybackCatalogPort {
  async browse(): Promise<readonly BrowseItem[]> {
    return [
      {
        id: "album:1",
        title: "Album",
        subtitle: "Artist",
        playable: false,
        artworkUri: "https://server/art?u=me&t=secret",
      },
      {
        id: "local:1",
        title: "Local",
        subtitle: "Imported",
        playable: true,
        artworkUri: "file:///art.png",
      },
    ];
  }

  async search(query: string): Promise<readonly BrowseItem[]> {
    return query === "secret"
      ? [
          {
            id: "track:1",
            title: query,
            subtitle: "Result",
            playable: true,
          },
        ]
      : [];
  }
}

const fixedRandom = () => 0;

function setup(
  options: {
    persistence?: ReturnType<typeof createMemoryPlaybackPersistence>;
    resolveSource?: (t: UnifiedTrack) => Promise<PlaybackSource>;
  } = {}
) {
  const audio = new FakeAudioPort();
  const registry = new ProviderRegistry("store");
  const resolveSource =
    options.resolveSource ??
    (async (t: UnifiedTrack): Promise<PlaybackSource> => ({
      uri: `https://music.example/${encodeURIComponent(t.id)}.mp3`,
      headers: { Authorization: `Bearer ${t.id}` },
    }));
  registerResolverProviders(registry, resolveSource);
  const queueEngine = new QueueEngine(registry, fixedRandom);
  const persistence =
    options.persistence ?? createMemoryPlaybackPersistence();
  const controller = new PlaybackController({
    queueEngine,
    audio,
    resolveSource,
    catalog: new FakeCatalog(),
    random: fixedRandom,
    persistence,
  });
  return { audio, queueEngine, controller, persistence, resolveSource };
}

async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe("PlaybackController", () => {
  it("owns a single snapshot store with subscribe, cached revision and dispose cleanup", async () => {
    const { audio, controller } = setup();
    const initial = controller.getSnapshot();
    expect(initial.entries).toEqual([]);
    expect(initial.currentId).toBeNull();
    expect(initial.playing).toBe(false);
    expect(initial.actions.canPlay).toBe(false);
    expect(controller.getSnapshot()).toBe(initial);

    let notifications = 0;
    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });

    const a = track("a", "Alpha");
    const b = track("b", "Beta");
    await controller.dispatch({ type: "queue", tracks: [a, b], start: 0 });
    const playing = controller.getSnapshot();
    expect(playing.revision).toBeGreaterThan(initial.revision);
    expect(playing.entries.map((entry) => entry.track.title)).toEqual([
      "Alpha",
      "Beta",
    ]);
    expect(playing.currentId).toBe(playing.entries[0]!.id);
    expect(playing.playing).toBe(true);
    expect(playing.actions.canPause).toBe(true);
    expect(playing.actions.canNext).toBe(true);
    expect(audio.replaced).toHaveLength(1);
    expect(audio.playCalls).toBe(1);
    expect(audio.lockCalls.at(-1)).toMatchObject({
      title: "Alpha",
      artist: "Artist",
      albumTitle: "Album",
    });
    expect(notifications).toBeGreaterThan(0);
    expect(controller.getSnapshot()).toBe(playing);
    expect(controller.getSnapshot().entries[0]!.track).not.toBe(a);

    await controller.dispatch({ type: "pause" });
    expect(controller.getSnapshot().playing).toBe(false);
    expect(controller.getSnapshot().actions.canPlay).toBe(true);
    expect(audio.lockActive).toBe(true);

    unsubscribe();
    const before = notifications;
    await controller.dispatch({ type: "play" });
    expect(notifications).toBe(before);
    expect(controller.getSnapshot().playing).toBe(true);

    await controller.dispose();
    expect(audio.disposed).toBe(true);
    expect(audio.lockActive).toBe(false);
    await expect(
      controller.dispatch({ type: "play" })
    ).rejects.toThrow(/disposed/i);
  });

  it("creates distinct stable occurrence IDs for duplicate tracks and sanitizes credentials", async () => {
    const { audio, controller } = setup();
    const duplicate = track("dup", "Same Song", {
      artworkUrl: "https://server/cover?u=me&t=secret",
      playbackRef: {
        subsonicId: "dup",
        token: "do-not-leak",
        streamUrl: "https://server/stream?apiKey=secret",
      },
    });

    await controller.dispatch({
      type: "queue",
      tracks: [duplicate, duplicate],
      start: 0,
    });
    const snapshot = controller.getSnapshot();
    expect(snapshot.entries).toHaveLength(2);
    expect(snapshot.entries[0]!.id).not.toBe(snapshot.entries[1]!.id);
    expect(snapshot.entries[0]!.track.id).toBe(snapshot.entries[1]!.track.id);
    expect(snapshot.entries[0]!.track.artworkUrl).toBeNull();
    expect(snapshot.entries[0]!.track.playbackRef.token).toBeUndefined();
    expect(snapshot.entries[0]!.track.playbackRef.streamUrl).toBeNull();
    expect(JSON.stringify(snapshot)).not.toContain("do-not-leak");
    expect(JSON.stringify(snapshot)).not.toContain("apiKey");

    const firstId = snapshot.entries[0]!.id;
    const secondId = snapshot.entries[1]!.id;
    await controller.dispatch({ type: "next" });
    expect(controller.getSnapshot().currentId).toBe(secondId);
    expect(audio.lockCalls.at(-1)?.title).toBe("Same Song");
    await controller.dispatch({ type: "select", id: firstId });
    expect(controller.getSnapshot().currentId).toBe(firstId);
    expect(audio.replaced).toHaveLength(3);
  });

  it("uses seeded RDM occurrence order with previous history and restores unplayed order when off", async () => {
    const { controller } = setup();
    const tracks = [track("a", "A"), track("b", "B"), track("c", "C"), track("d", "D")];
    await controller.dispatch({ type: "queue", tracks, start: 0 });
    const ids = controller.getSnapshot().entries.map((entry) => entry.id);

    await controller.dispatch({ type: "shuffle", enabled: true });
    expect(controller.getSnapshot().shuffle).toBe(true);
    expect(controller.getSnapshot().currentId).toBe(ids[0]);

    // With rng() = 0 the pinned shuffle order is [0, 2, 3, 1].
    await controller.dispatch({ type: "next" });
    expect(controller.getSnapshot().currentId).toBe(ids[2]);
    await controller.dispatch({ type: "next" });
    expect(controller.getSnapshot().currentId).toBe(ids[3]);
    await controller.dispatch({ type: "previous" });
    expect(controller.getSnapshot().currentId).toBe(ids[2]);

    await controller.dispatch({ type: "shuffle", enabled: false });
    expect(controller.getSnapshot().shuffle).toBe(false);
    await controller.dispatch({ type: "next" });
    expect(controller.getSnapshot().currentId).toBe(ids[3]);

  });

  it("resolves lookahead once per window without native preload of signed streams", async () => {
    let resolves = 0;
    const { audio, controller } = setup({ resolveSource: async (t) => {
      if (t.id === "subsonic:b") resolves++;
      return { uri: `https://music.example/${t.id}` };
    } });
    const a = track("a", "Alpha");
    const b = track("b", "Beta");
    await controller.dispatch({ type: "queue", tracks: [a, b], start: 0 });
    expect(audio.preloaded).toHaveLength(0);

    audio.emit({ isLoaded: true, playing: true, currentTime: 0, duration: 100 });
    audio.emit({
      isLoaded: true,
      playing: true,
      currentTime: 85,
      duration: 100,
    });
    await settle();
    expect(resolves).toBe(1);
    expect(audio.preloaded).toHaveLength(0);

    audio.emit({
      isLoaded: true,
      playing: true,
      currentTime: 86,
      duration: 100,
    });
    await settle();
    expect(resolves).toBe(1);

    await controller.dispatch({ type: "seek", seconds: 10 });
    expect(audio.clearedPreloads).toBe(0);
    expect(audio.seeks.at(-1)).toBe(10);

    audio.emit({
      isLoaded: true,
      playing: true,
      currentTime: 85,
      duration: 100,
    });
    await settle();
    expect(resolves).toBe(2);
    expect(audio.preloaded).toHaveLength(0);
  });

  it("ignores stale loads and handles finish once per loaded generation", async () => {
    const audio = new FakeAudioPort();
    const adapter = new MobileQueueAdapter({ audio });
    const trackA = track("a", "Alpha");
    const trackB = track("b", "Beta");
    const eventsA = { onStatus: vi.fn(), onEnded: vi.fn(), onProgress: vi.fn() };
    const eventsB = { onStatus: vi.fn(), onEnded: vi.fn(), onProgress: vi.fn() };
    const resolved = (name: string) => ({
      kind: "stream-url" as const,
      url: `https://music.example/${name}.mp3`,
    });

    let releaseA!: () => void;
    audio.setActiveGates = [
      new Promise<void>((resolve) => {
        releaseA = resolve;
      }),
      null,
    ];
    const loadA = adapter.play(resolved("a"), trackA, eventsA);
    const loadB = adapter.play(resolved("b"), trackB, eventsB);
    await loadB;
    releaseA();
    await loadA;
    expect(audio.playCalls).toBe(1);
    expect(audio.replaced.at(-1)?.uri).toContain("/b.mp3");
    expect(audio.lockCalls.at(-1)?.title).toBe("Beta");
    expect(eventsA.onStatus).not.toHaveBeenCalledWith(
      "error",
      expect.anything()
    );

    // Old finish before the new generation load is confirmed must be ignored.
    audio.emit({ didJustFinish: true });
    expect(eventsB.onEnded).toHaveBeenCalledTimes(0);

    audio.emit({ isLoaded: true, playing: true, currentTime: 1, duration: 10 });
    audio.emit({ didJustFinish: true, isLoaded: true, duration: 10 });
    audio.emit({ didJustFinish: true, isLoaded: true, duration: 10 });
    expect(eventsB.onEnded).toHaveBeenCalledTimes(1);

    adapter.dispose();
  });

  it("updates lock-screen metadata safely, only for the active track, and clears controls on stop", async () => {
    const { audio, controller } = setup();
    const a = track("a", "Alpha");
    const b = track("b", "Beta", {
      artworkUrl: "https://server/cover?token=secret",
    });
    await controller.dispatch({ type: "queue", tracks: [a, b], start: 0 });
    const snapshot = controller.getSnapshot();
    const idA = snapshot.entries[0]!.id;
    const idB = snapshot.entries[1]!.id;
    expect(audio.lockCalls.at(-1)?.artworkUrl).toBeUndefined();

    controller.updateArtwork(b.id, "file:///not-current.png");
    expect(audio.lockUpdates).toHaveLength(0);
    controller.updateArtwork(idA, "file:///current-a.png");
    expect(audio.lockUpdates).toHaveLength(1);
    expect(audio.lockUpdates[0]!.artworkUrl).toBe("file:///current-a.png");

    await controller.dispatch({ type: "pause" });
    expect(audio.lockActive).toBe(true);
    await controller.dispatch({ type: "play" });
    expect(audio.lockActive).toBe(true);
    await controller.dispatch({ type: "stop" });
    expect(audio.lockActive).toBe(false);
    expect(audio.clearLockCalls).toBe(1);

    // Next play after stop keeps one lock-screen session with the new track.
    await controller.dispatch({ type: "select", id: idB });
    expect(audio.lockCalls.at(-1)?.title).toBe("Beta");
    expect(audio.lockCalls.at(-1)?.artworkUrl).toBeUndefined();
  });

  it("advances on end once, stops cleanly at queue end and surfaces sanitized errors", async () => {
    const { audio, controller } = setup();
    const a = track("a", "Alpha");
    const b = track("b", "Beta");
    await controller.dispatch({ type: "queue", tracks: [a, b], start: 0 });
    const entries = controller.getSnapshot().entries;

    audio.emit({ isLoaded: true, playing: true, currentTime: 1, duration: 10 });
    audio.emit({ didJustFinish: true, isLoaded: true, duration: 10 });
    audio.emit({ didJustFinish: true, isLoaded: true, duration: 10 });
    await settle();
    expect(controller.getSnapshot().currentId).toBe(entries[1]!.id);
    expect(controller.getSnapshot().playing).toBe(true);
    expect(audio.replaced).toHaveLength(2);
    expect(audio.lockCalls.at(-1)?.title).toBe("Beta");

    audio.emit({ isLoaded: true, playing: true, currentTime: 0, duration: 10 });
    audio.emit({ isLoaded: true, playing: true, currentTime: 9, duration: 10 });
    audio.emit({ didJustFinish: true, isLoaded: true, duration: 10 });
    await settle();
    expect(controller.getSnapshot().playing).toBe(false);
    expect(audio.lockActive).toBe(false);
    expect(controller.getSnapshot().actions.canStop).toBe(false);

    audio.failNextPlay = new Error(
      "Failed https://server/stream?u=me&t=abc with Bearer supersecret"
    );
    await controller.dispatch({ type: "select", id: entries[0]!.id });
    await settle();
    const failed = controller.getSnapshot();
    expect(failed.error).not.toContain("abc");
    expect(failed.error).not.toContain("supersecret");
    expect(failed.error).toContain("[redacted]");
  });

  it("persists order, position and credential-free track records and restores paused", async () => {
    const first = setup();
    const a = track("a", "Alpha");
    const b = track("b", "Beta");
    await first.controller.dispatch({ type: "queue", tracks: [a, b], start: 1 });
    await first.controller.dispatch({ type: "shuffle", enabled: true });
    await first.controller.dispatch({ type: "seek", seconds: 12 });
    await first.controller.dispatch({ type: "pause" });
    await first.controller.persistNow();
    const persisted = first.persistence.read();
    expect(persisted).not.toBeNull();
    expect(Object.keys(persisted!).sort()).toEqual(
      [
        "currentId",
        "cursor",
        "occurrenceIds",
        "positionSeconds",
        "shuffle",
        "trackIds",
        "tracks",
        "version",
      ].sort()
    );
    const raw = JSON.stringify(persisted);
    expect(raw).not.toContain("https://");
    expect(persisted!.positionSeconds).toBeCloseTo(12, 3);
    expect(persisted!.shuffle).toBe(true);
    const savedEntries = first.controller.getSnapshot().entries;
    const savedCurrentId = first.controller.getSnapshot().currentId;
    const savedIds = savedEntries.map((entry) => entry.id);
    await first.controller.dispose();

    const second = setup({ persistence: first.persistence });
    const lookup = (trackId: string) =>
      trackId === a.id ? a : trackId === b.id ? b : null;
    const restored = await second.controller.restore(lookup);
    expect(restored).toBe(true);
    const snapshot = second.controller.getSnapshot();
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(savedIds);
    expect(snapshot.currentId).toBe(savedCurrentId);
    expect(snapshot.shuffle).toBe(true);
    expect(snapshot.playing).toBe(false);
    expect(snapshot.position).toBeCloseTo(12, 3);
    expect(snapshot.duration).toBeCloseTo(100, 3);
    expect(second.audio.playCalls).toBe(0);
    expect(second.audio.replaced).toHaveLength(1);
    // The seek waits until the native item reports loaded.
    expect(second.audio.seeks).toEqual([]);
    second.audio.emit({ isLoaded: true, currentTime: 0, duration: 100 });
    expect(second.audio.seeks).toEqual([12]);
    expect(second.audio.lockActive).toBe(true);

    // Missing lookup leaves the saved state untouched and reports no restore.
    const { tracks: _records, ...withoutRecords } = first.persistence.read()!;
    const third = setup({
      persistence: createMemoryPlaybackPersistence(withoutRecords),
    });
    expect(await third.controller.restore(() => null)).toBe(false);
    expect(third.controller.getSnapshot().entries).toHaveLength(0);
  });

  it("sanitizes browse/search results and clamps paging", async () => {
    const { controller } = setup();
    const items = await controller.browse("root", -5, 5000);
    expect(items[0]).toEqual({
      id: "album:1",
      title: "Album",
      subtitle: "Artist",
      playable: false,
    });
    expect(items[1]!.artworkUri).toBe("file:///art.png");
    expect(JSON.stringify(items)).not.toContain("secret");
    expect(await controller.search("   ")).toEqual([]);
    expect(await controller.search("secret")).toHaveLength(1);
  });
});

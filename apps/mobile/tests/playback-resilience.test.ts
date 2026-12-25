import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderRegistry,
  QueueEngine,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  PlaybackController,
  createMemoryPlaybackPersistence,
  type PlaybackPersistencePort,
} from "../src/playback/controller.js";
import {
  registerResolverProviders,
  type PlaybackAudioPort,
  type PlaybackAudioStatus,
  type PlaybackSource,
} from "../src/playback/queueAdapter.js";

function track(id: string): UnifiedTrack {
  return {
    id: `subsonic:${id}`,
    source: "subsonic",
    title: `Title ${id}`,
    artists: ["Artist"],
    album: "Album",
    durationMs: 100_000,
    artworkUrl: null,
    playable: true,
    playbackRef: { subsonicId: id, suffix: "flac" },
  };
}

function fakeAudio() {
  let listener: (status: PlaybackAudioStatus) => void = () => {};
  const audio = {
    replace: vi.fn(),
    play: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    seek: vi.fn<(seconds: number) => Promise<void>>(async () => {}),
    stop: vi.fn(async () => {}),
    setActiveForLockScreen: vi.fn(),
    updateLockScreenMetadata: vi.fn(),
    clearLockScreenControls: vi.fn(),
    subscribeStatus(next: (status: PlaybackAudioStatus) => void) {
      listener = next;
      return () => {};
    },
    dispose: vi.fn(async () => {}),
  } satisfies PlaybackAudioPort;
  const emit = (partial: Partial<PlaybackAudioStatus>) =>
    listener({
      currentTime: 0,
      duration: 100,
      playing: true,
      buffering: false,
      isLoaded: true,
      didJustFinish: false,
      ...partial,
    });
  return { audio, emit };
}

const source = async (t: UnifiedTrack): Promise<PlaybackSource> => ({
  uri: `https://music.example/${t.playbackRef.subsonicId}`,
});

function setup(
  options: {
    persistence?: PlaybackPersistencePort;
    resolveSource?: (t: UnifiedTrack) => Promise<PlaybackSource>;
    now?: () => number;
  } = {}
) {
  const { audio, emit } = fakeAudio();
  const registry = new ProviderRegistry("store");
  const resolveSource = vi.fn(options.resolveSource ?? source);
  registerResolverProviders(registry, resolveSource);
  const controller = new PlaybackController({
    queueEngine: new QueueEngine(registry, () => 0),
    audio,
    resolveSource,
    catalog: { browse: async () => [], search: async () => [] },
    random: () => 0,
    ...(options.persistence ? { persistence: options.persistence } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { audio, emit, controller, resolveSource };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const never = () => new Promise<never>(() => {});

afterEach(() => {
  vi.useRealTimers();
});

describe("cold-start restore", () => {
  async function savedQueue() {
    const persistence = createMemoryPlaybackPersistence();
    const first = setup({ persistence });
    await first.controller.dispatch({
      type: "queue",
      tracks: [track("a"), track("b")],
      start: 1,
    });
    await first.controller.dispatch({ type: "seek", seconds: 30 });
    await first.controller.dispose();
    return persistence;
  }

  it("rebuilds server tracks from the saved records without any lookup", async () => {
    const persistence = await savedQueue();
    expect(JSON.stringify(persistence.read())).not.toContain("https://");

    const second = setup({ persistence });
    // Constructing a runtime must not wipe the saved queue before restore runs.
    await tick();
    expect(persistence.read()).not.toBeNull();

    expect(await second.controller.restore()).toBe(true);
    const snapshot = second.controller.getSnapshot();
    expect(snapshot.current?.track.title).toBe("Title b");
    expect(snapshot.position).toBe(30);
    expect(snapshot.playing).toBe(false);
  });

  it("shows the queue while the stream URL is still waiting on the network", async () => {
    const persistence = await savedQueue();
    let connect!: () => void;
    const connected = new Promise<void>((resolve) => {
      connect = resolve;
    });
    const second = setup({
      persistence,
      resolveSource: async (t) => {
        await connected;
        return source(t);
      },
    });
    const restored = second.controller.restore();
    await tick();
    expect(second.controller.getSnapshot().entries).toHaveLength(2);
    expect(second.audio.replace).not.toHaveBeenCalled();
    expect(persistence.read()?.positionSeconds).toBe(30);
    connect();
    expect(await restored).toBe(true);
    expect(second.audio.play).not.toHaveBeenCalled();
  });

  it("lets a command issued during restore win", async () => {
    const persistence = await savedQueue();
    let connect!: () => void;
    const connected = new Promise<void>((resolve) => {
      connect = resolve;
    });
    const second = setup({
      persistence,
      resolveSource: async (t) => {
        await connected;
        return source(t);
      },
    });
    const restored = second.controller.restore();
    await tick();
    const queued = second.controller.dispatch({
      type: "queue",
      tracks: [track("z")],
      start: 0,
    });
    await tick();
    connect();
    await Promise.all([restored, queued]);
    expect(second.controller.getSnapshot().current?.track.title).toBe("Title z");
    expect(second.controller.getSnapshot().playing).toBe(true);
  });
});

describe("watchdogs, coalescing and generation tags", () => {
  it("releases the command chain when the native seek hangs", async () => {
    vi.useFakeTimers();
    const { audio, emit, controller } = setup();
    await controller.dispatch({ type: "queue", tracks: [track("a")], start: 0 });
    emit({});
    audio.seek.mockImplementationOnce(never);
    const seek = controller.dispatch({ type: "seek", seconds: 5 });
    const failed = expect(seek).rejects.toThrow(/did not respond/);
    const pause = controller.dispatch({ type: "pause" });
    await vi.advanceTimersByTimeAsync(13_000);
    await failed;
    await pause;
  });

  it("abandons a hung source resolve and stays usable", async () => {
    vi.useFakeTimers();
    let hang = true;
    const { controller } = setup({
      resolveSource: (t) => (hang ? never() : source(t)),
    });
    const queued = controller.dispatch({ type: "queue", tracks: [track("a")], start: 0 });
    const failed = expect(queued).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(13_000);
    await failed;
    expect(controller.getSnapshot().buffering).toBe(false);
    expect(controller.getSnapshot().error).toMatch(/did not respond/);
    hang = false;
    await controller.dispatch({ type: "play" });
    expect(controller.getSnapshot().playing).toBe(true);
  });

  it("reports an item that never loads and holds seeks until it does", async () => {
    vi.useFakeTimers();
    const { audio, controller } = setup();
    await controller.dispatch({ type: "queue", tracks: [track("a")], start: 0 });
    await controller.dispatch({ type: "seek", seconds: 40 });
    expect(audio.seek).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(controller.getSnapshot().error).toMatch(/did not load/);
  });

  it("coalesces rapid skips into one load of the final track", async () => {
    const { audio, controller, resolveSource } = setup();
    const tracks = ["a", "b", "c", "d", "e"].map(track);
    await controller.dispatch({ type: "queue", tracks, start: 0 });
    audio.replace.mockClear();
    resolveSource.mockClear();
    await Promise.all(
      [1, 2, 3, 4].map(() => controller.dispatch({ type: "next" }))
    );
    expect(controller.getSnapshot().current?.track.title).toBe("Title e");
    expect(resolveSource).toHaveBeenCalledTimes(1);
    expect(audio.replace).toHaveBeenCalledTimes(1);
  });

  it("debounces transient pauses and cancels pending status on teardown", async () => {
    vi.useFakeTimers();
    const { emit, controller } = setup();
    await controller.dispatch({ type: "queue", tracks: [track("a")], start: 0 });
    emit({ playing: false });
    await vi.advanceTimersByTimeAsync(200);
    emit({ buffering: true, playing: false });
    await vi.advanceTimersByTimeAsync(400);
    expect(controller.getSnapshot().playing).toBe(true);
    emit({ playing: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(controller.getSnapshot().playing).toBe(false);
    emit({ playing: true });
    emit({ playing: false });
    await controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores status and finish events left over from the replaced item", async () => {
    const { audio, emit, controller } = setup();
    const tracks = ["a", "b", "c"].map(track);
    tracks[1] = { ...tracks[1]!, durationMs: 150_000 };
    await controller.dispatch({ type: "queue", tracks, start: 0 });
    emit({ currentTime: 1 });
    await controller.dispatch({ type: "next" });
    emit({ currentTime: 99 });
    emit({ currentTime: 0, duration: 100 });
    emit({ currentTime: 100, didJustFinish: true });
    await tick();
    expect(controller.getSnapshot().current?.track.title).toBe("Title b");
    expect(controller.getSnapshot().position).toBe(0);
    expect(audio.replace).toHaveBeenCalledTimes(2);
  });
});

describe("10k-track queue persistence", () => {
  it("writes the queue once and only small positions while playing", async () => {
    let clock = 0;
    const persistence = createMemoryPlaybackPersistence();
    const { emit, controller } = setup({ persistence, now: () => clock });
    const tracks = Array.from({ length: 10_000 }, (_, i) => track(String(i)));
    await controller.dispatch({ type: "queue", tracks, start: 0 });
    await tick();
    persistence.writes.length = 0;
    persistence.positionWrites.length = 0;
    const entries = controller.getSnapshot().entries;

    for (let i = 1; i <= 120; i++) {
      clock += 500;
      emit({ currentTime: i / 2 });
      await tick();
    }

    expect(controller.getSnapshot().entries).toBe(entries);
    expect(persistence.writes).toHaveLength(0);
    expect(persistence.positionWrites.length).toBeGreaterThan(0);
    expect(persistence.positionWrites.length).toBeLessThanOrEqual(13);
    expect(JSON.stringify(persistence.positionWrites).length).toBeLessThan(3_000);
  }, 30_000);
});

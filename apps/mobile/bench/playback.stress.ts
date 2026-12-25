import { expect, it, vi } from "vitest";
import { ProviderRegistry, QueueEngine, type UnifiedTrack } from "@carozerra/core/mobile";
import { registerResolverProviders } from "../src/playback/queueAdapter";
import { MobileRuntime, device } from "../tests/runtimeDevice";
import { createOelClipSession } from "../src/dashboard/frames";
import type { Command } from "../src/playback/controller";

function tracks(count: number): UnifiedTrack[] {
  return Array.from({ length: count }, (_, i) => {
    const id = `file:${i % Math.ceil(count * 0.99)}`;
    return { id, title: id, source: "local", artists: ["Fixture"], album: "Bench",
      durationMs: 100_000, artworkUrl: null, playable: true,
      playbackRef: { streamUrl: `file:///audio/${id.slice(5)}.wav` } };
  });
}

function start() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  let seed = 0x3b;
  vi.spyOn(Math, "random").mockImplementation(() => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  });
  device.disk.clear();
  device.writes.length = device.sources.length = 0;
  return new MobileRuntime();
}

function tick(currentTime: number) {
  device.listener!({ isLoaded: true, playing: true, currentTime, duration: 100 });
}

async function finish(runtime: InstanceType<typeof MobileRuntime>) {
  try {
    await runtime.dispose();
    expect(device.listener).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    device.hangSeek = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
}

it("traverses all 10k shuffled occurrences and reverses 1k steps", async () => {
  const registry = new ProviderRegistry("store");
  registerResolverProviders(registry, async track => ({ uri: String(track.playbackRef.streamUrl) }));
  let seed = 59;
  const engine = new QueueEngine(registry, () => ((seed = Math.imul(seed, 16807) >>> 0) / 2 ** 32));
  const noop = async () => {};
  engine.registerAdapter({ id: "bench", supports: () => true, play: noop, pause: noop,
    resume: noop, stop: noop, seek: noop, setVolume: noop });
  const queue = tracks(10_000);
  const start = performance.now();
  await engine.setQueue(queue);
  const setup = performance.now() - start;
  const initial = engine.getState();
  expect(initial.status).toBe("playing");
  engine.setShuffle(true);
  const order = [engine.getState().currentIndex];
  const times = [];
  for (let i = 1; i < queue.length; i++) {
    const then = performance.now();
    await engine.next();
    times.push(performance.now() - then);
    order.push(engine.getState().currentIndex);
  }
  expect(order[0]).toBe(0);
  expect(new Set(order).size).toBe(queue.length);
  expect(engine.getState().queue).toBe(initial.queue);
  for (let i = 0; i < 1000; i++) {
    await engine.previous();
    expect(engine.getState().currentIndex).toBe(order.at(-2 - i));
  }
  const p99 = times.sort((a,b) => a - b)[Math.ceil(.99 * times.length) - 1]!;
  console.log(`QueueEngine: setQueue ${setup.toFixed(3)} ms; next p99 ${p99.toFixed(4)} ms; 10k unique occurrences, 1k previous`);
  expect(setup).toBeLessThanOrEqual(20);
  expect(p99).toBeLessThanOrEqual(1);
});

it("10k RDM, 1% duplicate IDs, 20 half-second ticks", async () => {
  const runtime = start();
  try {
    const { controller } = runtime;
    const queue = tracks(10_000);
    const before = performance.now();
    await controller.dispatch({ type: "queue", tracks: queue, start: 0 });
    const setup = performance.now() - before;
    const { entries, currentId } = controller.getSnapshot();
    expect(new Set(entries.map(e => e.id)).size).toBe(10_000);
    const begin = performance.now();
    for (let i = 0; i < 100; i++) await controller.dispatch({ type: "shuffle", enabled: i % 2 === 0 });
    const shuffle = (performance.now() - begin) / 100;
    await controller.dispatch({ type: "shuffle", enabled: true });
    expect(controller.getSnapshot().currentId).toBe(currentId);
    expect(device.writes.filter(n => n > 4096)).toHaveLength(1);
    device.writes.length = 0;
    let elapsed = 0;
    for (let i = 1; i <= 20; i++) {
      await vi.advanceTimersByTimeAsync(500);
      const then = performance.now();
      tick(i / 2);
      await Promise.resolve();
      const state = controller.getSnapshot();
      elapsed += performance.now() - then;
      expect(state.entries).toBe(entries);
      expect(state.position).toBe(i / 2);
    }
    const bytes = device.writes.reduce((a, b) => a + b, 0);
    console.log(`10k: controller setup ${setup.toFixed(2)} ms; RDM toggle ${shuffle.toFixed(3)} ms; tick ${ (elapsed / 20).toFixed(4)} ms; 10s AsyncStorage ${device.writes.length} writes / ${bytes} bytes`);
    expect(shuffle).toBeLessThanOrEqual(10);
    expect(device.writes).toHaveLength(2);
    expect(bytes).toBeLessThan(1024);
  } finally { await finish(runtime); }
});

async function chaos() {
  const runtime = start();
  const { controller } = runtime;
  const queue = tracks(12);
  const times: number[] = [];
  const dispatch = (command: Command) => controller.dispatch(command);
  const reset = () => dispatch({ type: "queue", tracks: queue, start: 2 });
  const unhandled: unknown[] = [];
  const capture = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", capture);
  try {
    await runtime.init();
    vi.spyOn(QueueEngine.prototype, "setQueue").mockImplementationOnce(() => new Promise(() => {}));
    const watchdog = expect(reset()).rejects.toThrow(/respond/);
    await vi.advanceTimersByTimeAsync(12_000);
    await watchdog;
    await reset();
    tick(0);
    device.hangSeek = true;
    const timeout = expect(dispatch({ type: "seek", seconds: 33 })).rejects.toThrow(/respond/);
    await vi.advanceTimersByTimeAsync(6_000);
    await timeout;
    device.hangSeek = false;
    const snapshots: string[] = [];
    for (let burst = 0; burst < 8; burst++) {
      const jobs = [
        () => dispatch({ type: "play" }), () => dispatch({ type: "pause" }),
        () => dispatch({ type: "next" }), () => dispatch({ type: "previous" }),
        () => dispatch({ type: "seek", seconds: Math.floor(Math.random() * 70) }),
        () => controller.restore(), () => runtime.disconnect(), reset,
      ];
      const pending = [];
      while (jobs.length) {
        const [job] = jobs.splice(Math.floor(Math.random() * jobs.length), 1);
        const start = Date.now();
        pending.push(job!().then(() => times.push(Date.now() - start)));
        await vi.advanceTimersByTimeAsync(10);
      }
      const malformed = createOelClipSession(new Uint8Array([122, 76, 75, 68, burst]));
      expect(malformed.fallback).toBe(true);
      malformed.dispose();
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all(pending);
      snapshots.push(JSON.stringify(controller.getSnapshot()));
    }
    await reset();
    const skips = Promise.all(["next", "next", "previous", "next"].map(type =>
      dispatch({ type: type as "next" | "previous" })));
    await vi.advanceTimersByTimeAsync(200);
    await skips;
    expect(controller.getSnapshot().current?.track.id).toBe("file:4");
    expect(device.sources.at(-1)).toBe("file:///audio/4.wav");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);
    expect(times).toHaveLength(64);
    expect(Math.max(...times)).toBeLessThanOrEqual(12_000);
    return { snapshots, max: Math.max(...times), final: controller.getSnapshot() };
  } finally {
    process.off("unhandledRejection", capture);
    await finish(runtime);
  }
}

it("seed 0x3b: playback, logout, restore and malformed clips replay identically", async () => {
  const first = await chaos();
  expect(await chaos()).toEqual(first);
  console.log(`Chaos: 2 × 64 commands, max ${first.max} ms simulated, hung seek bounded at 6000 ms, hung queue at 12000 ms; final file:4, zero unhandled rejections`);
});

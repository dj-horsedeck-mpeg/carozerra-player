import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startCompanionServer, type CompanionServer } from "../src/index.js";
import { makeWavBytes } from "../src/__tests__/fixtures.js";

function latency(values: number[]) {
  values.sort((a, b) => a - b);
  const percentile = (p: number) => values[Math.ceil(p * values.length) - 1]!.toFixed(2);
  return `${percentile(.5)}/${percentile(.95)} ms`;
}

it("serves byte-exact parallel HTTP seeks while searching SQLite", async () => {
  const root = mkdtempSync(join(process.cwd(), ".phase3b-"));
  let server: CompanionServer | undefined;
  try {
    const audio = makeWavBytes(128);
    for (let i = 44; i < audio.length; i++) audio[i] = (i ^ (i >>> 11)) & 255;
    writeFileSync(join(root, "Artist - Fixture.wav"), audio);
    const apiKey = "local-benchmark";
    server = await startCompanionServer({ config: {
      port: 0, host: "127.0.0.1", musicDirs: [root], user: "fixture", pass: "fixture", apiKey,
      dbPath: join(root, "bench.db"), itunesXml: null, ffmpegPath: "ffmpeg", scanOnStart: true,
    }, ffmpegAvailable: () => false });
    const base = `${server.url}/rest/`;
    const auth = `f=json&apiKey=${apiKey}&v=1.16.1&c=bench`;
    const seeks: number[] = [], searches: number[] = [], headers: number[] = [];
    const search = async () => {
      const start = performance.now();
      const res = await fetch(`${base}search3.view?${auth}&query=Fixture`, { signal: AbortSignal.timeout(5000) });
      const body = (await res.json())["subsonic-response"];
      searches.push(performance.now() - start);
      if (!res.ok || body.status !== "ok" || !body.searchResult3?.song?.[0]?.id) throw new Error(JSON.stringify(body));
      return String(body.searchResult3.song[0].id);
    };
    const id = await search();
    // Establish the loopback connection pool before timing steady-state seeks.
    await Promise.all(Array.from({ length: 40 }, search));
    searches.length = 0;
    const url = `${base}stream.view?${auth}&id=${encodeURIComponent(id)}`;
    const seek = async (i: number) => {
      const from = (i * 104729) % (audio.length - 65536);
      const end = from + 65535;
      const start = performance.now();
      const res = await fetch(url, { headers: { Range: `bytes=${from}-${end}` }, signal: AbortSignal.timeout(5000) });
      headers.push(performance.now() - start);
      const bytes = Buffer.from(await res.arrayBuffer());
      seeks.push(performance.now() - start);
      if (res.status !== 206) throw new Error(`HTTP ${res.status}: ${bytes.toString("utf8", 0, 500)}`);
      expect(res.headers.get("content-range")).toBe(`bytes ${from}-${end}/${audio.length}`);
      expect(res.headers.get("content-length")).toBe("65536");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(bytes.equals(audio.subarray(from, end + 1))).toBe(true);
    };
    const rss = process.memoryUsage().rss;
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => [seek(i), search()]).flat());
    const delta = (process.memoryUsage().rss - rss) / 2 ** 20;
    const errors = results.filter(r => r.status === "rejected").map(r => String(r.reason));
    const locks = errors.filter(e => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(e));
    console.log(`20 seeks + 20 searches p50/p95: headers ${latency(headers)}, seeks ${latency(seeks)}, search ${latency(searches)}; RSS delta ${delta.toFixed(2)} MiB; ${errors.length} errors, ${locks.length} locks`);
    expect(errors).toEqual([]);
    expect(delta).toBeLessThanOrEqual(50);
    const invalid = await fetch(url, { headers: { Range: `bytes=${audio.length}-` } });
    expect(invalid.status).toBe(416);
    await invalid.body?.cancel();
  } finally {
    try { await server?.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
});

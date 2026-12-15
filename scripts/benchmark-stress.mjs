import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const require = createRequire(path.resolve(import.meta.dirname, "../apps/desktop/package.json"));
const esbuild = require("esbuild");

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-bench-"));

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function mb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

async function bundleModule(entryAbs, outName, platform = "node", external = []) {
  const outfile = path.join(TMP_ROOT, outName);
  await esbuild.build({
    entryPoints: [entryAbs],
    bundle: true,
    platform,
    format: "esm",
    target: "node22",
    external,
    outfile,
    logLevel: "silent",
  });
  return import(pathToFileURL(outfile).href);
}

async function runLkdBenchAndFuzz(faceplateMod) {
  const { decodeLkd, encodeLkd, loadBuiltinClips } = faceplateMod;
  const builtins = loadBuiltinClips();
  const encodedBuiltins = builtins.map((c) => ({
    name: c.name,
    bytes: encodeLkd(c.frames, c.width, c.height, `${c.name}.bmp`),
  }));

  // Warmup
  for (const item of encodedBuiltins) decodeLkd(item.bytes, item.name);

  if (global.gc) global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  let peakHeap = heapBefore;
  const times = [];

  for (let iter = 0; iter < 50; iter++) {
    for (const item of encodedBuiltins) {
      const t0 = performance.now();
      const clip = decodeLkd(item.bytes, item.name);
      times.push(performance.now() - t0);
      if (clip.frames.length !== 60) throw new Error(`Unexpected frame count: ${clip.frames.length}`);
      const h = process.memoryUsage().heapUsed;
      if (h > peakHeap) peakHeap = h;
    }
  }

  // Also test local staged 83 clips if present (never touching references/)
  const localClipsDir = path.join(REPO_ROOT, "apps/desktop/local-assets/clips");
  let localClipStats = null;
  if (fs.existsSync(localClipsDir)) {
    const files = fs.readdirSync(localClipsDir).filter((f) => /\.lkd$/i.test(f));
    const localTimes = [];
    for (const f of files) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(localClipsDir, f)));
      const t0 = performance.now();
      decodeLkd(bytes, f);
      localTimes.push(performance.now() - t0);
    }
    localTimes.sort((a, b) => a - b);
    localClipStats = {
      count: files.length,
      avgMs: Number((localTimes.reduce((a, b) => a + b, 0) / Math.max(1, localTimes.length)).toFixed(3)),
      p95Ms: Number(percentile(localTimes, 95).toFixed(3)),
    };
  }

  times.sort((a, b) => a - b);
  const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
  const p95Ms = percentile(times, 95);

  // Build fuzz inputs (60 cases)
  const makeTarWithBmp = (bmp) => {
    const padded = Math.ceil(bmp.length / 512) * 512;
    const tar = new Uint8Array(512 + padded + 1024);
    const enc = new TextEncoder();
    tar.set(enc.encode("fuzz.bmp"), 0);
    tar.set(enc.encode(bmp.length.toString(8).padStart(11, "0") + "\0"), 124);
    tar.set(bmp, 512);
    return tar;
  };
  const wrapLkd = (payload, declaredFrames = 1) => {
    const out = new Uint8Array(20 + payload.length);
    out.set([0x7a, 0x4c, 0x4b, 0x44], 0); // zLKD
    out[4] = 3;
    out[16] = declaredFrames & 0xff;
    out[17] = (declaredFrames >>> 8) & 0xff;
    out[18] = (declaredFrames >>> 16) & 0xff;
    out[19] = (declaredFrames >>> 24) & 0xff;
    out.set(payload, 20);
    return out;
  };
  const makeBmpHeader = (w, h, bpp = 24, pixOffset = 54, bodyLen = 100) => {
    const bmp = new Uint8Array(pixOffset + bodyLen);
    const dv = new DataView(bmp.buffer);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    dv.setUint32(0x0a, pixOffset, true);
    dv.setInt32(0x12, w, true);
    dv.setInt32(0x16, h, true);
    dv.setUint16(0x1c, bpp, true);
    return bmp;
  };

  const fuzzCases = [];
  fuzzCases.push({ name: "empty-0B", buf: new Uint8Array(0), expectErr: true });
  for (let len = 1; len <= 19; len++) {
    fuzzCases.push({ name: `short-${len}B`, buf: new Uint8Array(len), expectErr: true });
  }
  fuzzCases.push({ name: "bad-magic-XXXX", buf: new TextEncoder().encode("XXXX" + "0".repeat(30)), expectErr: true });
  fuzzCases.push({ name: "bad-magic-case", buf: new TextEncoder().encode("zLKd" + "0".repeat(30)), expectErr: true });
  fuzzCases.push({ name: "invalid-gzip", buf: wrapLkd(new Uint8Array([0xff, 0x00, 0xfe, 0x11])), expectErr: true });
  fuzzCases.push({
    name: "truncated-gzip",
    buf: wrapLkd(encodedBuiltins[0].bytes.slice(20, 45)),
    expectErr: true,
  });
  fuzzCases.push({
    name: "short-tar-100B",
    buf: wrapLkd(gzipSync(new Uint8Array(100))),
    expectErr: true,
  });
  fuzzCases.push({
    name: "tar-zero-size",
    buf: wrapLkd(gzipSync(new Uint8Array(512))),
    expectErr: true,
  });
  {
    const badTar = new Uint8Array(1024);
    badTar.set(new TextEncoder().encode("77777777777\0"), 124);
    fuzzCases.push({ name: "tar-overrun-size", buf: wrapLkd(gzipSync(badTar)), expectErr: true });
  }
  {
    const badOct = new Uint8Array(1024);
    badOct.set(new TextEncoder().encode("ZZZZZZ\0"), 124);
    fuzzCases.push({ name: "tar-non-octal", buf: wrapLkd(gzipSync(badOct)), expectErr: true });
  }
  fuzzCases.push({
    name: "tar-not-bmp",
    buf: wrapLkd(gzipSync(makeTarWithBmp(new TextEncoder().encode("NOT_A_BMP_" + "A".repeat(80))))),
    expectErr: true,
  });
  for (const bpp of [1, 4, 8, 16, 32]) {
    fuzzCases.push({
      name: `bmp-bpp-${bpp}`,
      buf: wrapLkd(gzipSync(makeTarWithBmp(makeBmpHeader(4, 4, bpp, 54, 128)))),
      expectErr: true,
    });
  }
  for (const [label, w, h] of [
    ["w0", 0, 64],
    ["h0", 64, 0],
    ["neg-w", -256, 64],
    ["giant-w-overrun", 50000, 64],
    ["giant-h-overrun", 256, 50000],
  ]) {
    fuzzCases.push({
      name: `bmp-dim-${label}`,
      buf: wrapLkd(gzipSync(makeTarWithBmp(makeBmpHeader(w, h, 24, 54, 128)))),
      expectErr: true,
    });
  }
  // Signed 32-bit stride overflow probe: tested in an isolated subprocess with 2s timeout
  // because width=0x55555556 overflows `(width*3+3)&~3` to 4, bypassing bounds check and
  // hanging/allocating ~5.7 GB!
  const overflowProbeBuf = wrapLkd(gzipSync(makeTarWithBmp(makeBmpHeader(0x55555556, 1, 24, 54, 64))), 1);
  // Gzip bomb probe: 20 MB of zeros gzipped (~20 KB compressed)
  fuzzCases.push({
    name: "gzip-bomb-20MB-zeros",
    buf: wrapLkd(gzipSync(new Uint8Array(20 * 1024 * 1024), { level: 9 })),
    expectErr: true,
  });
  fuzzCases.push({
    name: "bmp-indivisible-frames",
    buf: wrapLkd(gzipSync(makeTarWithBmp(makeBmpHeader(4, 5, 24, 54, 128))), 3),
    expectErr: true,
  });
  fuzzCases.push({
    name: "bmp-pixoffset-overrun",
    buf: wrapLkd(gzipSync(makeTarWithBmp(makeBmpHeader(4, 4, 24, 5000, 10))), 1),
    expectErr: true,
  });
  // Random noise payloads (26 cases)
  for (let i = 0; i < 26; i++) {
    const noise = new Uint8Array(20 + i * 7);
    crypto.randomFillSync(noise);
    if (i % 2 === 0) noise.set([0x7a, 0x4c, 0x4b, 0x44], 0);
    fuzzCases.push({ name: `random-noise-${i}`, buf: noise, expectErr: true });
  }

  let fuzzPassed = 0;
  const fuzzAnomalies = [];
  for (const fc of fuzzCases) {
    const h0 = process.memoryUsage().heapUsed;
    let threw = false;
    let errMsg = "";
    try {
      decodeLkd(fc.buf, fc.name);
    } catch (e) {
      threw = true;
      errMsg = e instanceof Error ? e.message : String(e);
    }
    const deltaMb = mb(process.memoryUsage().heapUsed - h0);
    if (fc.expectErr && !threw) {
      fuzzAnomalies.push(`${fc.name}: DID NOT THROW`);
    } else if (/RangeError|Array buffer allocation failed/i.test(errMsg)) {
      fuzzAnomalies.push(`${fc.name}: V8 OOM/RangeError instead of clean validation error (${errMsg})`);
    } else if (deltaMb > 50) {
      fuzzAnomalies.push(`${fc.name}: high heap spike +${deltaMb} MB (${errMsg})`);
    } else {
      fuzzPassed++;
    }
  }

  // Isolated subprocess probe for bmp-stride-int32-overflow (2s timeout)
  const overflowScript = `import { decodeLkd } from ${JSON.stringify(pathToFileURL(path.join(TMP_ROOT, "faceplate.mjs")).href)}; decodeLkd(Uint8Array.from(${JSON.stringify(Array.from(overflowProbeBuf))}), "overflow");`;
  const overflowScriptPath = path.join(TMP_ROOT, "overflow-probe.mjs");
  fs.writeFileSync(overflowScriptPath, overflowScript, "utf8");
  const ovRes = spawnSync(process.execPath, [overflowScriptPath], { timeout: 2000, encoding: "utf8" });
  if (ovRes.error?.code === "ETIMEDOUT" || ovRes.status !== 0) {
    if (ovRes.error?.code === "ETIMEDOUT") {
      fuzzAnomalies.push("bmp-stride-int32-overflow: CPU/RAM DoS hang >2000ms (stride bitwise & ~3 overflowed 32-bit int, bypassed buffer bounds check)");
    } else if (/RangeError|allocation failed|out of memory/i.test(ovRes.stderr || "")) {
      fuzzAnomalies.push(`bmp-stride-int32-overflow: V8 OOM/RangeError instead of validation error (${(ovRes.stderr || "").trim().split(/\r?\n/)[0]})`);
    } else {
      fuzzPassed++;
    }
  } else {
    fuzzAnomalies.push("bmp-stride-int32-overflow: DID NOT THROW");
  }

  return {
    builtinCount: encodedBuiltins.length,
    totalDecodes: times.length,
    avgMs: Number(avgMs.toFixed(3)),
    p95Ms: Number(p95Ms.toFixed(3)),
    peakHeapDeltaMb: mb(peakHeap - heapBefore),
    localClipStats,
    fuzzTotal: fuzzCases.length + 1,
    fuzzPassed,
    fuzzAnomalies,
  };
}

async function runLargeLibraryStress(coreMod, itunesMod, localLibMod) {
  const { parseItunesLibraryXml } = itunesMod;
  const { LocalLibraryService } = localLibMod;
  const { LocalMusicProvider } = coreMod;

  const libRoot = path.join(TMP_ROOT, "lib10k");
  fs.mkdirSync(libRoot, { recursive: true });

  // Create 50 folders (some deep, some Unicode/emoji) and 10,000 tiny audio files (9,500 valid + 500 .m4p)
  const folders = [];
  for (let f = 0; f < 50; f++) {
    const dir =
      f % 5 === 0
        ? path.join(libRoot, `Artist_${f}`, "Disc_1", "💿_日本の音楽_Été")
        : path.join(libRoot, `Folder_${String(f).padStart(2, "0")}`);
    fs.mkdirSync(dir, { recursive: true });
    folders.push(dir);
  }

  const xmlParts = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Tracks</key><dict>\n',
  ];
  const xmlPlaylistIds = [[], [], []];
  const emptyMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]); // 10B ID3v2 header

  for (let i = 0; i < 10_000; i++) {
    const dir = folders[i % folders.length];
    const isDrm = i < 500;
    const ext = isDrm ? ".m4p" : i % 3 === 0 ? ".m4a" : i % 3 === 1 ? ".mp3" : ".flac";
    const fname = `Track_${String(i).padStart(5, "0")}_${i % 10 === 0 ? "東京🎵" : "Song"}${ext}`;
    const full = path.join(dir, fname);
    fs.writeFileSync(full, emptyMp3);

    const urlPath = full.replaceAll("\\", "/");
    const fileUrl = `file://localhost/${encodeURI(urlPath)}`;
    const id = String(1000 + i);
    xmlParts.push(
      `<key>${id}</key><dict><key>Track ID</key><integer>${id}</integer><key>Name</key><string>Song &amp; Title ${i} 🎵</string><key>Artist</key><string>Artist ${i % 200}</string><key>Album</key><string>Album ${i % 500}</string><key>Total Time</key><integer>210000</integer><key>Kind</key><string>${isDrm ? "Protected AAC audio file" : "MPEG audio file"}</string>${isDrm ? "<key>Protected</key><true/>" : ""}<key>Location</key><string>${fileUrl}</string></dict>\n`
    );
    xmlPlaylistIds[i % 3].push(id);
  }
  xmlParts.push("</dict><key>Playlists</key><array>\n");
  for (let p = 0; p < 3; p++) {
    xmlParts.push(`<dict><key>Name</key><string>Mega Mix ${p + 1}</string><key>Playlist Items</key><array>`);
    for (const tid of xmlPlaylistIds[p]) {
      xmlParts.push(`<dict><key>Track ID</key><integer>${tid}</integer></dict>`);
    }
    xmlParts.push("</array></dict>\n");
  }
  xmlParts.push("</array></dict></plist>");
  const xmlText = xmlParts.join("");
  const xmlPath = path.join(TMP_ROOT, "iTunes Music Library.xml");
  fs.writeFileSync(xmlPath, xmlText, "utf8");

  if (global.gc) global.gc();
  const heap0 = process.memoryUsage().heapUsed;
  const tXml0 = performance.now();
  const parsedXml = parseItunesLibraryXml(xmlText);
  const xmlParseMs = performance.now() - tXml0;
  const xmlHeapDeltaMb = mb(process.memoryUsage().heapUsed - heap0);

  const svc = new LocalLibraryService(path.join(TMP_ROOT, "local-lib-10k.json"));
  const heapIdx0 = process.memoryUsage().heapUsed;
  const tIdx0 = performance.now();
  await svc.addFolder(libRoot);
  const snap = await svc.addItunesXml(xmlPath);
  const indexMs = performance.now() - tIdx0;
  const indexHeapDeltaMb = mb(process.memoryUsage().heapUsed - heapIdx0);

  const provider = new LocalMusicProvider({
    getLibrary: async () => svc.getSnapshot(),
    rescan: async () => svc.rescan(),
    detectItunes: async () => ({ musicDirs: [], xmlLibraries: [], importedDirs: [], importedXmls: [] }),
  });

  const searchTimes = [];
  const terms = ["9999", "Artist 42", "東京", "Song", "Album 123", "nonexistent_xyz"];
  for (let i = 0; i < 50; i++) {
    const q = terms[i % terms.length];
    const ts0 = performance.now();
    await provider.search(q);
    searchTimes.push(performance.now() - ts0);
  }
  searchTimes.sort((a, b) => a - b);

  await svc.stopHttpServer();

  return {
    xmlSizeMb: mb(Buffer.byteLength(xmlText, "utf8")),
    xmlTracksParsed: parsedXml.tracks.size,
    xmlPlaylistsParsed: parsedXml.playlists.length,
    xmlParseMs: Number(xmlParseMs.toFixed(1)),
    xmlHeapDeltaMb,
    indexedTracks: snap.tracks.length,
    drmSkippedCount: snap.drmSkippedCount,
    playableCount: snap.tracks.filter((t) => t.playable).length,
    indexMs: Number(indexMs.toFixed(1)),
    indexHeapDeltaMb,
    searchAvgMs: Number((searchTimes.reduce((a, b) => a + b, 0) / searchTimes.length).toFixed(2)),
    searchP95Ms: Number(percentile(searchTimes, 95).toFixed(2)),
  };
}

async function runQueueStress(coreMod) {
  const { ProviderRegistry, QueueEngine } = coreMod;
  const registry = new ProviderRegistry("store");
  const noopProvider = (id) => ({
    id,
    displayName: id,
    capabilities: {
      compliance: "store-safe",
      canBrowsePlaylists: true,
      canEditPlaylists: false,
      canSearch: true,
      canStreamDirect: true,
      canRemoteControl: false,
      supportsOfflineCache: false,
    },
    getAuthState: async () => ({ connected: true }),
    signIn: async () => ({ connected: true }),
    signOut: async () => {},
    listPlaylists: async () => ({ items: [], total: 0, nextCursor: null }),
    getPlaylistTracks: async () => ({ items: [], total: 0, nextCursor: null }),
    search: async () => ({
      tracks: { items: [], total: 0, nextCursor: null },
      playlists: { items: [], total: 0, nextCursor: null },
    }),
    resolvePlayback: async (t) => ({ kind: "stream-url", url: `http://127.0.0.1/mock/${t.id}` }),
  });
  registry.register(noopProvider("local"));
  registry.register(noopProvider("spotify-premium"));

  const qe = new QueueEngine(registry);
  qe.registerAdapter({
    id: "mock",
    supports: () => true,
    play: async () => {},
    pause: async () => {},
    resume: async () => {},
    stop: async () => {},
    seek: async () => {},
    setVolume: async () => {},
  });

  const makeTracks = (n, withDrm = true) =>
    Array.from({ length: n }, (_, i) => ({
      id: `t:${i}`,
      source: i % 2 === 0 ? "local" : "spotify-premium",
      title: `Track ${i}`,
      artists: ["Artist"],
      album: "Album",
      durationMs: 180_000,
      playable: withDrm ? i % 10 !== 0 : true,
      playbackRef: withDrm && i % 10 === 0 ? { drmReason: "m4p" } : {},
    }));

  // 1. Edge cases: empty queue & 1-track queue
  await qe.setQueue([], 0);
  await qe.next();
  await qe.previous();
  await qe.playRandomTrack();

  await qe.setQueue(makeTracks(1, false), 0);
  for (let i = 0; i < 10; i++) {
    await qe.playRandomTrack();
    await qe.next();
  }

  // 2. Fisher-Yates cycle non-repeat check on 25-track playable queue
  const cycleQueue = makeTracks(25, false);
  await qe.setQueue(cycleQueue, 0);
  const firstCycle = new Set([qe.getState().currentTrack.id]);
  let backToBackRepeats = 0;
  let prevId = qe.getState().currentTrack.id;
  for (let i = 0; i < 24; i++) {
    const picked = await qe.playRandomTrack();
    if (picked.id === prevId) backToBackRepeats++;
    prevId = picked.id;
    firstCycle.add(picked.id);
  }
  const uniqueFirstCycle = firstCycle.size;

  // 3. 10,000 rapid mixed operations
  const mixed = makeTracks(200, true);
  await qe.setQueue(mixed, 1);
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i++) {
    const op = i % 7;
    if (op === 0) await qe.playRandomTrack();
    else if (op === 1) await qe.next();
    else if (op === 2) await qe.previous();
    else if (op === 3) qe.toggleShuffle();
    else if (op === 4) qe.cycleRepeat();
    else if (op === 5) await qe.setVolume((i * 17) % 101);
    else if (i % 700 === 6) await qe.setQueue(makeTracks(150 + (i % 50), true), 0);
    else await qe.toggleMute();
  }
  const elapsedMs = performance.now() - t0;

  return {
    ops: 10_000,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    opsPerSec: Math.round(10_000 / (elapsedMs / 1000)),
    uniqueFirstCycleOf25: uniqueFirstCycle,
    backToBackRepeats,
  };
}

async function runHttpRangeStress(localLibMod) {
  const { LocalLibraryService } = localLibMod;
  const audioDir = path.join(TMP_ROOT, "http-audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const sampleFile = path.join(audioDir, "sample.mp3");
  const payload = Buffer.alloc(512 * 1024, 0x41);
  fs.writeFileSync(sampleFile, payload);

  const svc = new LocalLibraryService(path.join(TMP_ROOT, "http-lib.json"));
  const snap = await svc.addFolder(audioDir);
  const streamUrl = snap.tracks[0].streamUrl;
  const baseUrl = new URL(streamUrl).origin;

  const rawHttp = (urlPath, headers = {}, abortAfterFirstChunk = false) =>
    new Promise((resolve) => {
      const u = new URL(urlPath, baseUrl);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "GET",
          agent: false,
          headers: { Connection: "close", ...headers },
        },
        (res) => {
          let bytes = 0;
          res.on("data", (chunk) => {
            bytes += chunk.length;
            if (abortAfterFirstChunk) {
              req.destroy();
              resolve({ status: res.statusCode, bytes, aborted: true });
            }
          });
          res.on("end", () => resolve({ status: res.statusCode, bytes, aborted: false }));
          res.on("error", () => resolve({ status: res.statusCode, bytes, aborted: true }));
        }
      );
      req.on("error", (err) => resolve({ status: 0, error: err.message }));
      req.end();
    });

  // Fire 20 concurrent range / abort / traversal requests
  const jobs = [];
  for (let i = 0; i < 10; i++) {
    jobs.push(rawHttp(new URL(streamUrl).pathname, { Range: `bytes=${i * 1024}-${i * 1024 + 4095}` }));
  }
  for (let i = 0; i < 4; i++) {
    jobs.push(rawHttp(new URL(streamUrl).pathname, { Range: "bytes=99999999-" })); // 416
  }
  for (let i = 0; i < 3; i++) {
    jobs.push(rawHttp(new URL(streamUrl).pathname, { Range: "bytes=0-524287" }, true)); // mid-stream abort
  }
  jobs.push(rawHttp("/lf/../../.env"));
  jobs.push(rawHttp("/lf/%2e%2e%2f.env"));
  jobs.push(rawHttp("/lf-art/../../.env"));

  const results = await Promise.all(jobs);

  // Also test malformed percent-encoding `/lf/%ZZ` in an isolated check!
  let malformedUriSurvives = false;
  let uncaughtErr = null;
  const onUncaught = (err) => {
    uncaughtErr = err.message;
  };
  process.once("uncaughtException", onUncaught);
  const badPctPromise = Promise.race([
    rawHttp("/lf/%ZZ"),
    new Promise((r) => setTimeout(() => r({ status: -1, error: "timeout/crashed" }), 1000)),
  ]);
  const badPctRes = await badPctPromise;
  process.removeListener("uncaughtException", onUncaught);
  malformedUriSurvives = !uncaughtErr && badPctRes.status >= 400;

  const stopStatus = await Promise.race([
    svc.stopHttpServer().then(() => "closed"),
    new Promise((r) => setTimeout(() => r("stopHttpServer-hung-3s"), 3000)),
  ]);

  return {
    concurrentTotal: results.length,
    ok206Count: results.filter((r) => r.status === 206 && r.bytes === 4096).length,
    err416Count: results.filter((r) => r.status === 416).length,
    abortedCount: results.filter((r) => r.aborted).length,
    traversalStatuses: results.slice(17).map((r) => r.status),
    malformedPercentEncoding: { result: badPctRes, uncaughtErr, survivedCleanly: malformedUriSurvives },
    stopStatus,
  };
}

async function runFaultInjection(coreMod, adapterMod) {
  const { SpotifyPremiumProvider, SpotifyApiError } = coreMod;
  const { SpotifyPlaybackAdapter } = adapterMod;

  const memKv = () => {
    const m = new Map();
    return {
      get: (k) => (m.has(k) ? m.get(k) : null),
      set: (k, v) => m.set(k, v),
      del: (k) => m.delete(k),
    };
  };
  const cryptoStub = {
    randomBytes: (n) => new Uint8Array(n).fill(1),
    sha256Base64Url: async () => "challenge",
  };
  const makeResp = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? headers[k] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });

  const findings = {};

  // 1. Spotify HTTP 429 (Retry-After = 1s backoff -> succeeds) + long 429 (>60s -> persistent cooldown)
  {
    const store = memKv();
    store.set("sp:clientId", "test-cid");
    store.set("sp:token", { access: "tok1", refresh: "ref1", exp: Date.now() + 600_000, clientId: "test-cid" });
    let calls = 0;
    const prov = new SpotifyPremiumProvider(
      store,
      async () => {
        calls++;
        if (calls === 1) return makeResp(429, "rate limit", { "retry-after": "1" });
        return makeResp(200, { items: [], total: 0 });
      },
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    const t0 = performance.now();
    const res = await prov.listPlaylists();
    const backoffMs = Math.round(performance.now() - t0);

    // Long Retry-After (120s)
    const provLong = new SpotifyPremiumProvider(
      store,
      async () => makeResp(429, "QUOTA_EXCEEDED", { "retry-after": "120" }),
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    let longErr = "";
    try {
      await provLong.getPlaylistMeta("abc");
    } catch (e) {
      longErr = e instanceof SpotifyApiError ? `${e.status}: ${e.message}` : String(e);
    }
    findings.http429 = { retryBackoffSucceeded: res.items.length === 1 && calls === 2, backoffMs, longCooldownError: longErr };
  }

  // 2. Expired access token auto-refresh
  {
    const store = memKv();
    store.set("sp:clientId", "test-cid");
    store.set("sp:token", { access: "old", refresh: "ref1", exp: 1, clientId: "test-cid" });
    let refreshed = false;
    const prov = new SpotifyPremiumProvider(
      store,
      async (url) => {
        if (url.includes("/api/token")) {
          refreshed = true;
          return makeResp(200, { access_token: "fresh-tok", refresh_token: "ref2", expires_in: 3600 });
        }
        return makeResp(200, { id: "pl1", name: "Ok" });
      },
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    const meta = await prov.getPlaylistMeta("pl1");
    findings.tokenRefresh = { refreshed, ok: meta.name === "Ok", newToken: store.get("sp:token").access };
  }

  // 3. Offline network drop mid-track / API call
  {
    const store = memKv();
    store.set("sp:clientId", "test-cid");
    store.set("sp:token", { access: "tok1", refresh: "ref1", exp: Date.now() + 600_000, clientId: "test-cid" });
    const prov = new SpotifyPremiumProvider(
      store,
      async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      },
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    let errMsg = "";
    try {
      await prov.search("daft punk");
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    findings.networkDrop = { caughtGracefully: /fetch failed/i.test(errMsg), error: errMsg };
  }

  // 4. Zero Widevine + Spotify Connect fallback test
  {
    const store = memKv();
    store.set("sp:clientId", "test-cid");
    store.set("sp:token", { access: "tok1", refresh: "ref1", exp: Date.now() + 600_000, clientId: "test-cid" });
    let deviceLookupCalled = false;
    const prov = new SpotifyPremiumProvider(
      store,
      async (url) => {
        if (url.includes("/me/player/devices")) {
          deviceLookupCalled = true;
          return makeResp(200, { devices: [{ id: "dev1", name: "My PC", type: "Computer", is_active: true, volume_percent: 50 }] });
        }
        return makeResp(204, "");
      },
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    const adapter = new SpotifyPlaybackAdapter(prov);
    let playError = "";
    try {
      await adapter.play(
        { kind: "sdk-uri", sdk: "spotify-eme", uri: "spotify:track:123" },
        { id: "spotify:track:123", source: "spotify-premium", title: "T", artists: ["A"], album: "Al", durationMs: 1000, playable: true, playbackRef: {} },
        {}
      );
    } catch (e) {
      playError = e instanceof Error ? e.message : String(e);
    }

    // Also test 0 Connect devices returned
    const provNoDev = new SpotifyPremiumProvider(
      store,
      async () => makeResp(200, { devices: [] }),
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    const devs = await provNoDev.listConnectDevices();
    findings.widevineFallbackAndZeroDevices = {
      autoFallbackReachedConnectDevices: deviceLookupCalled,
      autoFallbackErrorWhenNoWidevine: playError,
      zeroConnectDevicesLength: devs.length,
    };
  }

  // 5. Invalid SPOTIFY_CLIENT_ID
  {
    const store = memKv();
    const prov = new SpotifyPremiumProvider(
      store,
      async () => makeResp(400, { error: "invalid_client", error_description: "Invalid client" }),
      cryptoStub,
      { authorizeWithPkce: async () => ({ code: "c", redirectUri: "http://127.0.0.1:43821/callback" }) }
    );
    let emptyErr = "";
    let badCidErr = "";
    try {
      await prov.signIn({ clientId: "" });
    } catch (e) {
      emptyErr = e instanceof Error ? e.message : String(e);
    }
    try {
      await prov.signIn({ clientId: "bad-id" });
    } catch (e) {
      badCidErr = e instanceof Error ? e.message : String(e);
    }
    findings.invalidClientId = { emptyErr, badCidErr };
  }

  return findings;
}

async function runElectronEndurance() {
  const exePath = path.join(REPO_ROOT, "apps/desktop/release/win-unpacked/Carozerra.exe");
  if (!fs.existsSync(exePath)) {
    return { skipped: true, reason: "Packaged Carozerra.exe not found" };
  }

  const fakeAppData = path.join(TMP_ROOT, "appdata");
  const userDataDir = path.join(fakeAppData, "carozerra-player");
  fs.mkdirSync(userDataDir, { recursive: true });
  // Seed 20 playable dummy tracks in a local folder? Even simpler: pre-seed kv-store with ui:onboardingDone=false first to verify wizard auto-opens, OR test clean first-run wizard!
  const cdpPort = 49222;
  const tSpawn = performance.now();
  const proc = spawn(
    exePath,
    [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${cdpPort}`,
      "--enable-precise-memory-info",
    ],
    {
      env: { ...process.env, APPDATA: fakeAppData },
      stdio: "ignore",
    }
  );

  try {
    // Poll CDP /json endpoint
    let pageTarget = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        const list = await res.json();
        pageTarget = list.find((t) => t.type === "page" && t.url.includes("index.html"));
        if (pageTarget?.webSocketDebuggerUrl) break;
      } catch {
        // waiting for Chromium CDP
      }
    }
    if (!pageTarget) throw new Error("Timed out waiting for Electron CDP target");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    const consoleErrors = [];
    const exceptions = [];

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        consoleErrors.push(msg.params.args?.map((a) => a.value ?? a.description).join(" ") || "console.error");
      } else if (msg.method === "Runtime.exceptionThrown") {
        exceptions.push(msg.params?.exceptionDetails?.text || "exceptionThrown");
      }
    });

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++msgId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Runtime.enable");

    // Wait until bootstrap & widget finish initializing
    let startupMs = 0;
    let wizardAutoOpened = false;
    let debugDom = null;
    for (let i = 0; i < 40; i++) {
      const evalRes = await cdp("Runtime.evaluate", {
        expression: `({ ready: document.querySelectorAll('#faceplate-wrap canvas').length >= 1, wizardOpen: document.getElementById('setup-wizard')?.classList.contains('open') || false, childCount: document.getElementById('faceplate-wrap')?.children.length ?? -1, url: location.href })`,
        returnByValue: true,
      });
      const val = evalRes.result?.value;
      debugDom = val;
      if (val?.ready) {
        if (!startupMs) startupMs = Math.round(performance.now() - tSpawn);
        wizardAutoOpened = Boolean(val.wizardOpen);
        if (i >= 5 || wizardAutoOpened) break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    // Open Setup Wizard manually if not auto-opened (e.g. existing APPDATA config) to test Step 3 corrupt skin + invalid .lkd drop
    let corruptDropTest = null;
    if (!wizardAutoOpened) {
      await cdp("Runtime.evaluate", {
        expression: `document.getElementById('setup-badge')?.click()`,
      });
      await new Promise((r) => setTimeout(r, 250));
    }
    const wizNowOpen = await cdp("Runtime.evaluate", {
      expression: `document.getElementById('setup-wizard')?.classList.contains('open') || false`,
      returnByValue: true,
    });
    if (wizNowOpen.result?.value) {
      await cdp("Runtime.evaluate", {
        expression: `(() => {
          document.querySelector('[data-wiz-step="3"]')?.click();
        })()`,
      });
      await new Promise((r) => setTimeout(r, 200));
      const dropRes = await cdp("Runtime.evaluate", {
        expression: `(async () => {
          const dz = document.getElementById('wiz-dropzone');
          if (!dz) return { skipped: true };
          const prevSkin = await window.carozerraDesktop.kvGet('ui:customSkin');
          const dt = new DataTransfer();
          dt.items.add(new File([new Uint8Array([0x89,0x50,0x4e,0x47,0x00,0xff])], 'corrupt.png', { type: 'image/png' }));
          dt.items.add(new File([new Uint8Array([0x00,0x01,0x02,0x03])], 'broken.lkd', { type: 'application/octet-stream' }));
          dz.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
          await new Promise(r => setTimeout(r, 350));
          const status = document.getElementById('wiz-status')?.textContent || '';
          const storedSkin = await window.carozerraDesktop.kvGet('ui:customSkin');
          // Restore previous skin state so user's real APPDATA stays untouched
          if (prevSkin) await window.carozerraDesktop.kvSet('ui:customSkin', prevSkin);
          else await window.carozerraDesktop.kvDel('ui:customSkin');
          return { status, storedCorruptSkinInKv: typeof storedSkin === 'string' && storedSkin.startsWith('data:image/png;base64,iVBORwAA') };
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      corruptDropTest = dropRes.result?.value ?? null;
      await cdp("Runtime.evaluate", {
        expression: `document.getElementById('wiz-skip')?.click()`,
      });
      await new Promise((r) => setTimeout(r, 250));
    }

    const memStartRes = await cdp("Runtime.evaluate", {
      expression: `performance.memory ? performance.memory.usedJSHeapSize : 0`,
      returnByValue: true,
    });
    const heapStartMb = mb(memStartRes.result?.value || 0);

    // Cycle .lkd animations (']') and RDM ('s') rapidly 100 times
    for (let i = 0; i < 100; i++) {
      const key = i % 2 === 0 ? "]" : "s";
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, text: key });
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 400));

    const memEndRes = await cdp("Runtime.evaluate", {
      expression: `performance.memory ? performance.memory.usedJSHeapSize : 0`,
      returnByValue: true,
    });
    const heapEndMb = mb(memEndRes.result?.value || 0);

    ws.close();
    return {
      startupMs,
      wizardAutoOpened,
      debugDom,
      corruptDropTest,
      heapStartMb,
      heapEndMb,
      heapDeltaMb: Number((heapEndMb - heapStartMb).toFixed(2)),
      consoleErrors,
      exceptions,
    };
  } finally {
    if (proc.pid) {
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const onlyElectron = process.argv.includes("--only-electron");
  try {
    if (onlyElectron) {
      const electronEndurance = await runElectronEndurance();
      console.log(JSON.stringify({ electronEndurance }, null, 2));
      return;
    }
    const coreMod = await bundleModule(path.join(REPO_ROOT, "packages/core/src/index.ts"), "core.mjs");
    const faceplateMod = await bundleModule(path.join(REPO_ROOT, "packages/faceplate/src/index.ts"), "faceplate.mjs");
    const itunesMod = await bundleModule(path.join(REPO_ROOT, "apps/desktop/src/main/itunes-xml.ts"), "itunes.mjs");
    const localLibMod = await bundleModule(path.join(REPO_ROOT, "apps/desktop/src/main/local-library.ts"), "local-lib.mjs");
    const adapterMod = await bundleModule(path.join(REPO_ROOT, "apps/desktop/src/renderer/adapters/spotify-adapter.ts"), "sp-adapter.mjs");

    console.error("[bench] 1/6 LKD bench & fuzz...");
    const lkd = await runLkdBenchAndFuzz(faceplateMod);
    console.error("[bench] 2/6 Library 10k stress...");
    const library10k = await runLargeLibraryStress(coreMod, itunesMod, localLibMod);
    console.error("[bench] 3/6 Queue 10k stress...");
    const queue10k = await runQueueStress(coreMod);
    console.error("[bench] 4/6 HTTP range concurrency...");
    const httpRange = await runHttpRangeStress(localLibMod);
    console.error("[bench] 5/6 Fault injection...");
    const faults = await runFaultInjection(coreMod, adapterMod);
    console.error("[bench] 6/6 Electron CDP endurance...");
    const electronEndurance = await runElectronEndurance();

    console.log(JSON.stringify({ lkd, library10k, queue10k, httpRange, faults, electronEndurance }, null, 2));
  } finally {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    process.exit(0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

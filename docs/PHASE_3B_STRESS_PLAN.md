# Phase 3B — Adversarial Review & Stress/Benchmark Plan

Scope reviewed: `docs/PHASE_3B_MOBILE_PLAN.md`, `apps/mobile/**` (src, modules, scripts, config, tests, generated `android/` and `dist/`), `packages/core/src/mobile.ts`, `packages/faceplate/src/mobile.ts`, `packages/faceplate/src/svg/mobile-bezel.ts`.
**Not inspected (out of scope, so findings that depend on them are marked "verify"):** `queue-engine.ts` internals, `lkd/decoder.ts`, `apps/companion`, `node_modules/expo-audio` native behaviour, and any generated iOS project. There is no `apps/mobile/ios/` (Windows host), so iOS native config is **unverified**.

Measured baseline: 61/61 vitest tests pass; typecheck and lint print no diagnostics; `check-store.cjs dist` PASS. Green means the logic holds against fakes, not that it works on an iPhone 13 Pro.

## 0. Verdicts

| Area | Verdict |
|---|---|
| Playback races / lifecycle / error paths | **FAIL** (6 High, many Medium) |
| LAN→WAN failover | **FAIL** (no failback, ping per stream, spoofable identity) |
| SecureStore / AsyncStorage error paths | **FAIL** (transient keychain error wipes credentials) |
| OEL SVG node count / timer leaks | **PASS** (about 15 nodes, 7 `<Path>`; scheduler disposed on unmount) |
| OEL per-frame cost / cache / decode limits | **FAIL** (cache thrash, decompression bomb) |
| iOS ATS / Local Network / native config | **UNVERIFIED** (no `ios/`; scanner passes vacuously) |
| Android manifest hygiene | **WARN** (`SYSTEM_ALERT_WINDOW`, external-storage perms, `allowBackup=true`, cleartext LAN blocked) |
| No Node-only imports in bundles | **PASS** (763 map sources; no `node:*`; fflate resolves to `esm/browser.js`) |
| Store forbidden tokens | **PASS** on `dist/android` + `dist/ios` and the stale `dist/_expo` bundle (manual grep) |
| Bundle size | **PASS** (Hermes 1,453 KB android / 1,447 KB ios) |

## 1. Fix first (exact files)

### High

| # | Problem | Where | Fix |
|---|---|---|---|
| H1 | A **transient SecureStore read error is treated as "missing secret"**, which deletes both the secret and the pointer. SecureStore is also used without `keychainAccessible`, so the default is `WHEN_UNLOCKED`. A background or locked launch (certain once CarPlay lands in Phase 4) wipes the saved login. | `src/server/persistence.ts:72-86`; wrappers in `src/playback/bootstrap.ts:299-303` | Separate `null` (missing) from a thrown error. On a throw, return a `locked/unavailable` result and delete nothing. Write with `keychainAccessible: AFTER_FIRST_UNLOCK`. |
| H2 | **Server-track queue restore is impossible after a cold start.** `lookupTrack` resolves only `file:` IDs and the in-memory cache is empty at launch. This fails the plan's airplane-mode restart gate. `runInit` also awaits the network connect (5 s primary + 5 s LAN) before restoring. | `bootstrap.ts:539-553`, `455-478`; `controller.ts:610-698` | Persist a minimal sanitized track record (id, title, artists, album, durationMs, `subsonicId`, `suffix`; no URLs). Run restore in parallel with connect, and gate only the network resolve on connect. |
| H3 | **Nothing bounds a hung native call.** The command chain waits forever on `seekTo`. Restore seeks immediately after `replace()`, before the item is loaded. One lost promise freezes every control and `initialized` never flips. | `controller.ts:368-378`, `675-687`; `expoAudio.ts:79-82` | Add a per-command watchdog (about 8 s) that rejects, bumps the generation and releases the chain. Seek only after `isLoaded`. Wrap `audio.*` awaits with timeouts. |
| H4 | **LAN→WAN never fails back.** `primaryFailedThisSession` is sticky, and `useLan()` skips the ping once approved, so after leaving home every stream goes to a dead LAN IP until the app restarts. In the opposite direction, `resolveDownloadBase` pings the primary before **every** `resolveFreshStream` (each skip, lookahead and download), adding a full RTT, or 5 s when flaky. | `src/server/subsonic.ts:608-642`, `654-664` | Add a single-flight health cache (30-60 s TTL) and a background primary re-probe with failback. Never ping per stream. Reset on network-change events. |
| H5 | **The LAN "identity" is spoofable and credentials follow it.** The key is `type\|version\|open`, so any Navidrome of the same version matches. Combined with fallback to an RFC1918 IP when the primary is down (a café subnet), a salted token or a raw `apiKey` goes to an arbitrary host. TLS failures on RN surface only as "Network request failed", so `isUnreachableOrTimeout` also triggers LAN fallback on cert errors, contradicting the plan. | `subsonic.ts:458-472`, `487-494`, `172-186` | Use trust-on-first-use pinning: persist a fingerprint such as a hash of `getMusicFolders` ids plus OpenSubsonic extensions at first user confirmation, and require a match before any LAN call. Never send `apiKey` to an unpinned host. |
| H6 | **`.lkd` decompression bomb.** The header check covers only gzip magic and frame count (≤512). Dimensions are validated **after** `decodeLkd` has inflated everything. Accepted worst case is 1024×512×4×512 = **1 GiB**, synchronously on the JS thread, which means jetsam on iPhone 13 Pro. The plan said limits are enforced before allocation. | `src/dashboard/frames.ts:61-129` (verify `decoder.ts`) | Parse width, height and frames from the header before inflating. Pass a `maxOutputBytes` (for example 256×64×4×512 = 32 MiB) to the decoder. Use streaming gunzip and abort at the cap. |
| H7 | **iOS cleartext LAN and ATS are unverified.** `profile.ts:104` accepts `http://192.168.x.x:4533`, but `app.config.ts:42-49` sets no `NSAppTransportSecurity`. `check-store.cjs:389-391` silently skips iOS when no `ios/` exists, so PASS is vacuous. | `app.config.ts`, `scripts/check-store.cjs` | Set `ios.infoPlist.NSAppTransportSecurity = { NSAllowsLocalNetworking: true }` explicitly. It is narrow and not a global exception. Run `expo prebuild` on macOS or EAS and assert the key in the scanner. Forbid `NSAllowsArbitraryLoads`. Test on-device with Local Network permission granted and denied. |

### Medium

| # | Problem | Where | Fix |
|---|---|---|---|
| M1 | **O(n) work every tick for big queues.** The snapshot rebuilds `entries.map(...)` on each 500 ms revision. `persistThrottled` writes the full occurrence and track ID arrays to AsyncStorage at about 1 Hz while playing (10k tracks is roughly 0.5 MB of JSON per second). `Oel.tsx` runs `entries.find` on every 15 fps render. | `controller.ts:321-324`, `576-600`; `Oel.tsx:32` | Keep the `entries` reference stable unless the queue changed. Persist the queue only on change and the position every 5-10 s or on pause/background. Pass the current entry directly instead of searching. |
| M2 | **Rapid skips are not coalesced.** N taps become N serial loads (resolve + ping + `replace` + `setActiveForLockScreen` + `play`), so every intermediate track streams and blips. | `controller.ts:368-378` | Last-wins coalescing for consecutive `next/previous/select`, with about 150 ms debounce before the network load. Abort superseded resolves via the generation. |
| M3 | **Preload is dead weight and doubles data.** Each resolve mints a fresh salt, so the URL expo-audio preloaded never equals the URL later played. `prefetchCache` also downloads the entire next track with no Wi-Fi or unmetered guard. | `queueAdapter.ts:281-310`; `expoAudio.ts:94-97`; `bootstrap.ts:604-621` | Drop `audio.preload` for server tracks and rely on the verified cache. Add a metered-network guard and a cache size cap. |
| M4 | **Prefetch is racy and unbounded.** There is no in-flight map, so a re-armed lookahead after a seek writes the same `.part` path twice. Prefetch cannot be cancelled on disconnect or logout. There is no LRU or size cap. The cache key ignores bitrate, so a stale 96 kbps file is served after switching to 320. | `offline/queue.ts:445-469`; `offline/files.ts:121-125`, `606-660`, `683-711`; `bootstrap.ts:847-872` | Keep a single-flight map per key and attach a cancel handle. Include quality and format in the cache key. Add LRU eviction (for example 500 MB). |
| M5 | **Progress-callback storm.** `emit()` runs on every native progress tick, copying all records twice (`snapshot()` plus the `records.map` in bootstrap) and re-rendering subscribers. | `offline/queue.ts:553-566`; `bootstrap.ts:403-405` | Throttle UI emits to 4 Hz. |
| M6 | **Stale audio status can confirm a load.** After `replace()`, an old item's `isLoaded=true` event sets `loadConfirmed` for the new generation, so a stale `didJustFinish` can advance twice. The `!playing && !buffering && isLoaded` rule can emit a false "paused" between `play()` and the first buffering event. | `queueAdapter.ts:434-483` | Tag events with a source ID or require `currentTime` reset plus a duration change. Debounce "paused" by about 300 ms. Verify on device. |
| M7 | **`redirect: "manual"` is a no-op in RN.** XHR and NSURLSession follow redirects silently, so the cross-origin redirect block never fires and query-string auth can leak. Tests pass only because the fake fetch honours it. | `subsonic.ts:131-165` | After the fact, check `response.url` origin and discard on mismatch. Document that AVPlayer follows redirects regardless. |
| M8 | **Fast Refresh or StrictMode leaves the OEL blank.** `useMemo` creates the session and the effect cleanup sets `disposed=true`. A re-run of the effect reuses the disposed memo, so `getFrameLayers` returns `[]` forever. | `Dashboard.tsx:59-70`; `frames.ts:346-349` | Create the session in an effect or state, or make dispose re-armable. |
| M9 | **Frame cache thrash and cadence jitter.** `FRAME_CACHE_LIMIT = 6` with a sequential loop LRU gives 0% hits for clips over 6 frames, so every frame is rebuilt **inside render**. A 15 Hz timer against an 80 ms frame step yields uneven 66/133 ms frames. | `frames.ts:16`, `387-405`; `Oel.tsx:60-79` | Use a byte-budgeted cache or precompute the loop at idle. Drive the frame index from its own timer at `frameDurationMs`. |
| M10 | **Rotation remounts everything.** `PortraitScreen` unmounts in landscape, losing the Connection form (typed password), scroll position and the selected playlist, and refetching lists on return. `Dashboard` re-renders at 2 Hz and re-renders the whole `SvgXml` bezel. | `App.tsx:73-105`; `Dashboard.tsx:80-83` | Hoist form and list state, or keep portrait mounted and hidden. `React.memo` the bezel. |
| M11 | **Logout can silently fail.** If the AsyncStorage read fails, `clearServerProfile` learns no secret key and deletes nothing, then swallows the pointer removal error. `disconnect()` reports success but the credentials survive. | `server/persistence.ts:203-222`; `bootstrap.ts:847-872` | Derive the secret key from the in-memory `session.pointer.id` and surface failures. |
| M12 | **Lock-screen artwork is never set for server tracks.** `stripCredentialedArtwork` nulls every signed URL, and `updateArtwork` is called only from tests. `RdmNavigator` is likewise exercised only by tests while production uses engine shuffle. | `controller.ts:131-146`, `507`; `queueAdapter.ts:126` | Download cover art to a `file://` cache path, then call `updateArtwork`. Delete or wire `RdmNavigator`. |
| M13 | **Android manifest and cleartext.** `SYSTEM_ALERT_WINDOW`, `VIBRATE` and `READ/WRITE_EXTERNAL_STORAGE` (≤32) are present. `allowBackup="true"` covers saved audio. Cleartext is not enabled, so `http://192.168.x.x` always fails on API 28+, and Android cannot whitelist IP ranges. | `android/app/src/main/AndroidManifest.xml:5-17` | Set `android.blockedPermissions` and `allowBackup:false`. Reject `http` LAN on Android in `normalizeServerBaseUrl`, or document the limitation. |
| M14 | **Scanner blind spots.** It does not check ATS keys, `usesCleartextTraffic`, dangerous permissions or bundle size. It only walks `dist/android` and `dist/ios`, so the stale `dist/_expo/...hbc` is never scanned. | `scripts/check-store.cjs:389-489`, `534-576` | Scan all of `dist/**`, add the checks above, and add a size budget. |

### Low

- L1: `files.ts:312-316` has both branches returning `"m4a"`, so a MOV `qt  ` brand passes. `identityMatches` accepts substrings, so a 1-char title always matches (`files.ts:341-346`).
- L2: `files.ts:592-593` does delete-then-move, which is not atomic.
- L3: `files.ts:524-526` names parts `*.part.part`, and orphan `.part` files are never swept on launch.
- L4: `bootstrap.ts` runs `resolveOfflineUri` on every play. That is up to 10 `getInfo` probes plus a 128 KB base64 read and a JS decode loop (`bootstrap.ts:101-129`, `files.ts:683-711`). Use an in-memory index.
- L5: The runtime is built inside a React `useState` initializer and there is no ErrorBoundary (`bootstrap.ts:955-958`, `App.tsx:30`), so a constructor throw is a white screen.
- L6: `mobile-bezel.ts` uses `font-family="sans-serif"`, which is not an iOS family. Verify the ▲▼◀▶ glyphs and metrics on device.
- L7: `metro.config.js:17` `isBuiltin()` also blocks npm packages shadowing builtins (`events`, `buffer`, `url`, `process`), and the error omits the importer.
- L8: `@types/node` in `apps/mobile` devDependencies hides Node-global misuse at typecheck.
- L9: `controller.ts:128` `CREDENTIAL_KEY` silently drops legitimate keys containing `auth`, `session` or `token`.
- L10: `controller.ts:672-694` sets `this.entries` before `setQueue`, so a throw leaves entries populated with an empty engine. Restore also runs outside the command chain and can clobber an early user `queue` command.
- L11: `setActiveForLockScreen` is re-invoked on every track (`queueAdapter.ts:373-374`), and the plan says once plus `updateLockScreenMetadata`.

## 2. Automated stress tests and micro-benchmarks to add

Rules: synthetic fixtures only (never commit third-party `.lkd` or audio), seeded PRNG, fake clocks, terse reporter. Bench numbers from V8 are a proxy only; Hermes is typically 3-10× slower, so every budget below is also run on-device in release mode.

### A. 10k-track QueueEngine / RDM shuffle (`packages/core/tests/queue-engine.bench.ts`, plus `apps/mobile/tests/stress/rdm-10k.test.ts`)
- Fixture: 10,000 tracks, 1% duplicate ids.
- Measure: `setQueue(10k)`, `setShuffle(on/off)` ×100, `next()` ×10,000 full traversal, `previous()` ×1,000, heap delta.
- Budgets (Node): `setQueue` ≤ 20 ms, `setShuffle` ≤ 10 ms, `next()` p99 ≤ 1 ms excluding adapter, heap ≤ 5 MB. On-device Hermes: ×5 allowance.
- Correctness: chi-square on first-position uniformity over 20k seeded runs (p > 0.001), no immediate repeats, no skipped or duplicated occurrence, shuffle-off restores the original unplayed order, current track pinned.
- Controller large queue (`apps/mobile/tests/stress/controller-large.test.ts`): 10k queue plus 240 fake 500 ms ticks. Assert `getSnapshot().entries` is reference-equal across position-only revisions (currently fails), persisted bytes per minute stay at or below a few KB, and no `entries.find` per render.

### B. Rapid async playback chaos (`apps/mobile/tests/stress/playback-chaos.test.ts`)
- Fake audio port with a fake clock. 5,000 random commands: `next/previous/select/seek/pause/play/shuffle/queue/stop`. Resolve and load latency 0-400 ms. Injected faults: stale `didJustFinish`, duplicate finish, status events after `replace`, rejected loads, and a never-resolving `seekTo`.
- Invariants:
  1. At most one load outstanding per generation.
  2. Final `currentId` equals the last-wins expectation.
  3. At most one advance per loaded generation.
  4. `audio.replace` count ≤ 1.2× the coalesced command count (after fix M2).
  5. The chain drains within the watchdog window (H3).
  6. After `dispose()`: 0 listeners, `vi.getTimerCount() === 0`, no unhandled rejections.
  7. Lock-screen metadata equals `currentId` at quiescence.
- Run 200 seeds in CI and 10,000 nightly. Print the failing seed.
- Related unit tests: SecureStore fake throwing "user interaction not allowed" must leave both stores untouched (H1). Table-driven failover simulation covering home, cellular, primary down, flapping, primary TLS failure (must NOT fall back) and LAN spoof (must not receive credentials), with assertions of failback ≤ 60 s after recovery and ≤ 1 primary ping per 30 s across 1,000 stream resolves (H4/H5).

### C. `.lkd` → SVG frame budget (`apps/mobile/bench/oel-frame.bench.ts`, plus a dev-only on-device harness using `performance.now()` under Hermes)
Measured V8 proxy on one 256×64 frame (reimplementation of `buildFrameLayers`):

| Frame content | ms/frame | runs | path chars | KB/s at 15 fps |
|---|---|---|---|---|
| banded | 0.14 | 448 | 7,354 | 108 |
| smooth | 0.28 | 2,368 | 34,318 | 503 |
| noise (worst) | 1.40 | 13,436 | 193,662 | 2,837 |

- CPU on V8 is cheap. The unmeasured risk is the path string size crossing to native, native parsing, and CoreGraphics rasterization on the main thread. Node count is not a risk.
- Measure per frame: `buildFrameLayers` p50/p95/p99, path chars, run count, cache hit rate, heap, and Oel commit time. Clips: smooth, banded, noise, and a 512-frame loop. Personal clips are used locally only.
- Device budgets (iPhone 13 Pro, release): build p95 ≤ 4 ms, path ≤ 64 KB per frame on typical content, JS commit p95 ≤ 8 ms, UI-thread draw p95 ≤ 10 ms (Instruments), dropped frames ≤ 1% over 5 min at 15 fps, `ProcessInfo.thermalState` ≤ `.fair` after 15 min landscape. Noise-class frames on Hermes are expected to exceed budget, so precompute (M9) is required.
- Bomb test: generate a synthetic gzip in the test (8 MB input that inflates to ≥ 1 GiB). It must be rejected in < 50 ms with peak heap growth < 64 MB (H6).
- Rotation soak (Maestro on device): 50 rotations in 60 s during playback. Assert exactly one `createAudioPlayer`, RSS growth ≤ 20 MB, no refetch, and the Connection draft retained (M10).

### D. Companion concurrent HTTP 206 load (`apps/companion/bench/range-load.ts`; companion was not reviewed, so this assumes standard `/rest/stream`)
- Fixture: generated 50 MB synthetic MP3 and FLAC (no third-party audio).
- Load: 200 concurrent clients for 60 s. Each opens `Range: bytes=0-`, then random 64 KiB-2 MiB seeks. 30% abort mid-stream. Concurrently 50 rps `getAlbumList2`. Both `u/t/s` (fresh salt per request) and `apiKey` auth.
- Assertions:
  - Every ranged request returns `206` (never `200`) with correct `Content-Range`, `Content-Length` and `Accept-Ranges: bytes`.
  - 1,000 sampled ranges are byte-exact (checksum).
  - Out-of-range returns `416`.
  - Loopback TTFB p95 ≤ 50 ms and p99 ≤ 250 ms.
  - RSS growth ≤ 50 MB, so streams are not buffered.
  - Server-side active-stream counter returns to baseline ≤ 5 s after aborts.
  - 0 SQLite `SQLITE_BUSY` errors.
  - `format=mp3` transcode concurrency is capped and does not starve plain ranges.

### E. Bundle and store gates (extend `scripts/check-store.cjs`)
- Scan all of `dist/**`, not just platform dirs.
- Hermes bytecode size budget: ≤ 1.6 MB per platform (baseline 1,453 / 1,447 KB, +10%).
- Assert in generated native config: iOS `NSAllowsLocalNetworking`, `UIBackgroundModes` contains `audio`, no `NSAllowsArbitraryLoads`, no microphone key. Android: no `SYSTEM_ALERT_WINDOW`, no external-storage perms, `allowBackup=false`.
- CI runs a second export without `--source-maps` using `--release`. Audit maps (5.5 MB each) must never ship.

## 3. Bundle and dependency findings (`apps/mobile/dist`)

- Hermes bytecode 1,453 KB android and 1,447 KB ios; source maps about 5.5 MB each (audit only, gitignored). `0` emitted assets.
- Source composition of 763 sources: `react-native` 2.3 MB, app 300 KB, `react-native-svg` 249 KB, virtualized-lists 152 KB, expo 118 KB, **fflate 93 KB (browser entry)**, core 67 KB, faceplate 20 KB. No `personal`, web widget, clip catalog or `node:*` is reachable. Core contributes 10 files and faceplate 4.
- Red flags: `dist/_expo/static/js/android/*.hbc` (2,397 KB, no map) is a stale export outside the scanned dirs. Delete `dist/` and re-export cleanly. Also `expo-dev-client` is a production dependency (confirm its `debugOnly` exclusion in release on the first store archive) and `@types/node` leaks into RN typechecking (L8). Generated Android manifest permissions: M13.

## 4. Real-device gate (cannot be mocked)

On iPhone 13 Pro, release build, store flavor:
- Locked screen, 5 min, across 2 track boundaries.
- Phone call and Siri interruption, Bluetooth route change, headphone unplug.
- Wi-Fi→cellular and cellular→Wi-Fi mid-stream, and airplane-mode cold start with a downloaded track.
- Local Network permission denied, and a LAN `http://192.168.x.x:4533` fallback.
- Lock-screen artwork and metadata refresh, rotation soak (C), and a 15-min landscape thermal run.

## 5. Suggested order

1. H1, H4, H5, H3.
2. H2, H6, H7 (macOS/EAS prebuild needed to verify).
3. M1, M2, M3, M4, M6, M9.
4. The chaos, failover, keychain and bomb tests (B, C) land with the fixes.
5. Companion benchmark (D) and scanner gates (E).
6. Medium UX items (M10-M12), then the Low list.

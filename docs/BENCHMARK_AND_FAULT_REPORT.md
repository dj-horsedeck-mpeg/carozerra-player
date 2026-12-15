# Carozerra Player — Phase 2.5 Benchmark, Fuzz & Fault-Injection Report

**Date:** 2026-12-14  
**Scope:** Phase 1–2.5 (`@carozerra/core`, `@carozerra/faceplate`, `@carozerra/desktop`, `BUILD_FLAVOR=store` NSIS packaging)  
**Test Harness:** [scripts/benchmark-stress.mjs](../scripts/benchmark-stress.mjs)

> [!CAUTION]
> **Top Security & Reliability Flags (No Critical Asset/Secret Leaks Found):**
> 1. **Zero Store-Build Asset Leaks:** `Carozerra-Setup-0.1.0-x64.exe` (`app.asar`) contains **0** files from `references/`, `apps/desktop/local-assets/`, `.env`, tests, or `personal-only` providers (`SpotifyFreeProvider`, `ytm-bridge`).
> 2. **High — `.lkd` BMP `stride` 32-bit Integer Overflow DoS:** Crafted `.lkd` with `width = 0x55555556` overflows `(width * 3 + 3) & ~3` to `4`, bypassing bounds checks and triggering multi-GB allocation / >2s thread hang.
> 3. **High — Uncaught `URIError` in Local HTTP Server:** `GET /lf/%ZZ` throws an uncaught `URIError: URI malformed` out of `http.createServer`, crashing/hanging the server socket.
> 4. **High — Dead Spotify Connect Auto-Fallback Without Widevine:** When Widevine is unavailable (`BUILD_FLAVOR=store` non-VMP), `SpotifyPlaybackAdapter.play()` throws `lastSdkError` before calling `listConnectDevices()`.

---

## 1. Installer, Uninstaller & Package Hygiene Audit

| Check | Measured Value | Threshold / Expectation | Status |
| :--- | :--- | :--- | :--- |
| NSIS Installer Size (`Carozerra-Setup-0.1.0-x64.exe`) | **107.76 MB** | ~95–120 MB target | **PASS** |
| Unpacked App Size (`release/win-unpacked`) | **309.42 MB** | ~290–320 MB (with `en-US.pak` only) | **PASS** |
| Chromium `locales/` Pruning | `en-US.pak` only (1 file) | `en-US` only | **PASS** |
| `SHA256SUMS.txt` Verification | `63da16abc6fb01789d9df7e9f907f0c43ce2589df501a15ac502385301674ac4` | Exact match with `.exe` | **PASS** |
| `app.asar` File Inventory | **6 files** (`carozerra.ico`, `index.html`, `main.cjs`, `preload.cjs`, `renderer.js`, `package.json`) | Zero `src/`, tests, `*.map`, `node_modules/` | **PASS** |
| Store Forbidden Asset / Code Scan | **0** `references/`, `local-assets/`, `.env` files, `SpotifyFreeProvider`, `ytm-bridge` | Zero leaks | **PASS** |
| Uninstaller & `%APPDATA%` Retention | Registered via `UNINSTALL_APP_KEY`; `deleteAppDataOnUninstall` defaults to `false` | Preserves `%APPDATA%` on upgrade & uninstall | **PASS** |

*Note on ASAR string scan:* The literal `".env"` appears in `dist/main.cjs` only as the runtime lookup `path.join(dir, ".env")` inside `loadLocalDotEnv`; zero `.env` files or secrets are bundled.

---

## 2. Performance Benchmarks & Stress Metrics

| Category | Metric | Measured Value | Pass / Warn / Fail | Status |
| :--- | :--- | :--- | :--- | :--- |
| **`.lkd` Decoder (6 built-in, 300 decodes)** | Avg / P95 decode time | **9.206 ms** / **10.141 ms** | Pass < 25 ms | **PASS** |
| **`.lkd` Decoder (6 built-in, 300 decodes)** | Peak heap delta | **+0.23 MB** | Pass < 10 MB | **PASS** |
| **`.lkd` Decoder (83 local clips)** | Avg / P95 decode time | **4.769 ms** / **17.586 ms** | Pass < 30 ms | **PASS** |
| **`.lkd` Decoder Fuzzing (69 cases)** | Clean typed errors | **68 / 69** passed (`bmp-stride-int32-overflow` hung >2000 ms) | Pass = 69 / 69 | **FAIL** |
| **10k iTunes XML (`5.04 MB`, 3 playlists)** | `parseItunesLibraryXml` time / heap | **90.7 ms** / **+21.28 MB** | Pass < 1000 ms | **PASS** |
| **10k Local + XML Index (`rescan`)** | Total index time / heap (`500` `.m4p` skipped) | **42,349.1 ms** / **+9.03 MB** (`10,000` tracks, `9,500` playable) | Warn > 10s (`O(N²)` array `.includes`) | **WARN** |
| **10k Library Search (50 queries)** | Avg / P95 query latency | **1.90 ms** / **2.31 ms** | Pass < 50 ms | **PASS** |
| **`QueueEngine` & `RDM` (10,000 ops)** | Throughput / elapsed | **665,965 ops/sec** (**15.0 ms**) | Pass > 50k ops/sec | **PASS** |
| **`QueueEngine` Fisher-Yates Cycle (25 tracks)** | Unique tracks / back-to-back repeats | **25 / 25** unique, **0** repeats | Pass = 25 / 0 | **PASS** |
| **HTTP Range Concurrency (20 reqs)** | `206` / `416` / mid-stream aborts | **10/10** `206`, **4/4** `416`, **3/3** aborts | Pass = all match | **PASS** |
| **HTTP Traversal Probes (3 reqs)** | `/lf/../../.env`, `%2e%2e%2f`, `/lf-art/..` | **404 / 404 / 404** | Pass = 404 | **PASS** |
| **HTTP Malformed URI (`/lf/%ZZ`) & Shutdown** | Clean error & `stopHttpServer()` | Uncaught `URIError: URI malformed`; `stopHttpServer()` hung >3s | Pass = 400 + clean close | **FAIL** |
| **Electron CDP Startup (`Carozerra.exe`)** | Cold start to canvas ready | **12,518 ms** | Warn > 4000 ms (10s Widevine wait + sync rescan) | **WARN** |
| **Electron Renderer Endurance (100 cycles)** | Heap start → end (`]` + `S` keys) | **48.40 MB → 49.36 MB** (**+0.96 MB**), **0** console errors/exceptions | Pass < +10 MB, 0 errors | **PASS** |

---

## 3. Fault Injection Results

| Fault Scenario | Observed Behavior | Status |
| :--- | :--- | :--- |
| **Spotify `429` (`Retry-After: 1`)** | Slept **1,001 ms**, retried automatically, succeeded on attempt 2. | **PASS** |
| **Spotify `429 QUOTA_EXCEEDED` (`Retry-After: 120`)** | Threw `SpotifyApiError(429: Spotify asked to wait 2 min)` immediately and persisted cooldown. | **PASS** |
| **Expired Access Token (`exp = 1`)** | Refreshed via `refresh_token` grant to `fresh-tok` and retried request seamlessly. | **PASS** |
| **Offline Network Drop (`ECONNRESET`)** | Surfaced `"fetch failed: ECONNRESET"` cleanly with zero unhandled rejections. | **PASS** |
| **Zero Widevine → Spotify Connect Fallback** | `SpotifyPlaybackAdapter.play()` threw `"Widevine DRM unavailable in this runtime."` before querying `listConnectDevices()`. | **FAIL** |
| **Zero Spotify Connect Devices** | `listConnectDevices()` returned `[]` cleanly; manual fallback path displays wakeup prompt. | **PASS** |
| **Invalid `SPOTIFY_CLIENT_ID`** | Empty ID threw BYOCID guidance; `400 invalid_client` surfaced `"Invalid client"`. | **PASS** |
| **Corrupt PNG Skin + Invalid `.lkd` Drop (Wizard Step 3)** | `FaceplateWidget` reverted to SVG via `img.onerror`, but Wizard still persisted corrupt `ui:customSkin` and showed `"Custom faceplate skin applied"`. | **WARN** |

---

## 4. Ranked Findings Table (Awaiting Approval Before Fixes)

| Severity | Component & File | Description | Reproduction Steps |
| :--- | :--- | :--- | :--- |
| **High** | `.lkd` BMP Decoder — [decoder.ts](file:///C:/Users/EMM/Projects/carozerra-player/packages/faceplate/src/lkd/decoder.ts#L105-L112) | `(width * 3 + 3) & ~3` overflows 32-bit signed int for `width = 0x55555556`, yielding `stride = 4`, bypassing `pixOffset + stride * height > bmp.length`, and triggering multi-GB allocation / CPU DoS. `gunzipSync` at line 157 also lacks an uncompressed byte cap. | Pass a gzipped tar/BMP with `width = 0x55555556, height = 1` to `decodeLkd()` (or run `node --expose-gc scripts/benchmark-stress.mjs`). |
| **High** | Local HTTP Server — [local-library.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/local-library.ts#L170-L172) | `decodeURIComponent(new URL(...).pathname)` has no `try/catch`; malformed `%ZZ` throws uncaught `URIError` in `http.createServer`, crashing the process or leaving the socket half-open. | Send `GET http://127.0.0.1:<port>/lf/%ZZ`. |
| **High** | Spotify Playback Adapter — [spotify-adapter.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/renderer/adapters/spotify-adapter.ts#L100-L103) & [spotify-adapter.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/renderer/adapters/spotify-adapter.ts#L199-L203) | `ensureSdkDevice()` sets `this.lastSdkError = "Widevine DRM unavailable in this runtime."` when `!hasWv`, causing `play()` line 200 to throw immediately before reaching automatic `listConnectDevices()` fallback on line 203. | Call `SpotifyPlaybackAdapter.play()` in a non-VMP / no-EME runtime without pre-selecting a Connect device. |
| **Medium** | Library Indexer `O(N²)` — [local-library.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/local-library.ts#L458-L462) | `folderTrackIds` deduplicates with `arr.includes(id)` inside a per-track loop (`O(N²)`), contributing to **42.3 s** total indexing time across 10,000 tracks. | Run `addFolder()` + `addItunesXml()` on a 10,000-track directory. |
| **Medium** | Blocking Startup Path — [main.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/main.ts#L580-L593) | `app.whenReady()` awaits `components.whenReady()` (up to 10s timeout) and `libraryService.rescan()` synchronously before `createWindow()`, causing **12.5 s** cold startup latency. | Launch packaged `Carozerra.exe` and time until `#faceplate-wrap canvas` mounts. |
| **Medium** | HTTP Stream & Shutdown — [local-library.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/local-library.ts#L163-L167) & [local-library.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/local-library.ts#L263) | `serveAudioRange` `.pipe(res)` does not destroy `ReadStream` on aborted client sockets, and `stopHttpServer()` does not call `server.closeAllConnections()`, causing shutdown hangs (>3s). | Fire aborted range requests + malformed requests, then await `svc.stopHttpServer()`. |
| **Medium** | Setup Wizard Skin Validation — [setup-wizard.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/renderer/setup-wizard.ts#L352-L377) | Dropped corrupt PNG/WebP files are saved to `kvStore` (`ui:customSkin`) and show `"Custom faceplate skin applied"` before `Image` decoding verifies validity. | Drop a 6-byte invalid `.png` onto `#wiz-dropzone` in Setup Wizard Step 3. |
| **Low** | NSIS / Electron Dist Hygiene — [electron-builder.yml](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/electron-builder.yml) & [main.ts](file:///C:/Users/EMM/Projects/carozerra-player/apps/desktop/src/main/main.ts#L12-L16) | 1) `win-unpacked/resources/default_app.asar` (~250 KB unused Electron artifact) remains packaged. 2) `main.ts` calls `loadLocalDotEnv([process.cwd(), ...])` even in `BUILD_FLAVOR=store`. 3) `deleteAppDataOnUninstall` is omitted (defaults `false`, preserving `%APPDATA%\carozerra-player` on upgrade & uninstall). | Inspect `release/win-unpacked/resources/` and `main.ts` lines 12–16. |

# Carozerra Player — Cross-Platform Architecture Plan

## 1. Current Baseline & Finalized Decisions

### 1.1 Implemented Baseline (Phases 1–2 Desktop)
As documented in [README.md](../README.md), the repository already has a working Desktop baseline:
- **Shared Core (`packages/core`) & Faceplate (`packages/faceplate`):** `.lkd` decoder, `256 × 64` OEL phosphor glow/scanline renderer, MIT-clean SVG vector faceplate, 18-control geometry (`RDM` Fisher-Yates shuffle included), `QueueEngine`, Spotify rate-limiter/cache, and `LocalMusicProvider` / `SpotifyPremiumProvider` / `AppleMusicProvider` (`MusicKit JS v3`) / `SubsonicProvider` (OpenSubsonic `1.16.1`) + `BUILD_FLAVOR=personal` stubs (`SpotifyFreeProvider`, `YouTubeMusicProvider`).
- **Desktop (`apps/desktop`):** Castlabs Electron (`v45.2.1+wvcus`), iTunes/Apple Music folder & `Library.xml` auto-detect, HTTP byte-range streaming, PKCE loopback OAuth (`127.0.0.1:43821/callback`), Clip Gallery, and VMP packaging script (`apps/desktop/scripts/package-vmp.mjs`).
- **Implemented Mobile Baseline (Phase 3B):** `apps/companion` (OpenSubsonic `1.16.1`) and the store-safe Expo SDK 55 mobile client in `apps/mobile` (portrait library/offline UI + landscape OEL dashboard, single `expo-audio` playback owner, BYOS server profiles, runtime skin/`.lkd` import, and store-bundle scanner). CarPlay/Android Auto native modules remain Phase 4.

### 1.2 Finalized Architectural Decisions
1. **Stack:** **Shared TypeScript Core (`packages/core`) + Castlabs Electron Desktop (`apps/desktop`) + Expo SDK 55 / React Native (`expo-audio`, `react-native-svg`) Mobile (`apps/mobile`)** for Phase 3B, with CarPlay/Android Auto templates and native audio/browse modules added in Phase 4 (`pnpm` workspace monorepo).
2. **Distribution & Compliance:** **Dual-mode build flavors (`BUILD_FLAVOR=store` vs. `BUILD_FLAVOR=personal`)**.
   - Public GitHub Releases (`.exe`) and App Store / Google Play builds strictly use `BUILD_FLAVOR=store` (MIT SVG faceplate, 6 procedural `.lkd` clips, runtime drag-and-drop custom skin/clip import, zero `yt-dlp`/scraping, zero Pioneer photos/trademarks).
3. **Server Strategy ($0 Cost & Interoperability):**
   - **Step 3A.1 (Zero-Server-Maintenance Path):** Implement `SubsonicProvider` first so `carozerra-player` connects directly to existing free, open-source **Navidrome** or **Aurral** servers at `$0` cost.
   - **Step 3A.2 (Optional All-in-One `apps/companion`):** Build a standalone Hono + SQLite OpenSubsonic `1.16.1` server supporting **both** `u/t/s` (MD5+salt) and `apiKey` auth so `carozerra-player`, `Aura`, and `aurral-pocket` share one server—with optional `personal`-mode Spotify Free / YTM stream resolution for iOS and CarPlay.

---

## 2. Monorepo Workspace Layout

```text
carozerra-player/
├── AGENTS.md
├── .gitignore                  # ignores references/, dist/, release/, build/, .env, local-assets/
├── package.json                # pnpm workspace root + BUILD_FLAVOR scripts
├── pnpm-workspace.yaml
├── docs/
│   ├── REPO_ANALYSIS.md
│   └── ARCHITECTURE_PLAN.md
├── packages/
│   ├── core/                   # Pure TypeScript: providers, queue, .lkd, rate-limiter, matcher
│   └── faceplate/              # MIT vector/SVG Pioneer-style faceplate + OEL 256x64 renderer
├── apps/
│   ├── desktop/                # Castlabs Electron (Windows, macOS, Linux) + electron-builder NSIS
│   ├── mobile/                 # Expo / React Native + react-native-nitro-player (iOS, Android, CarPlay, Android Auto)
│   └── companion/              # Optional Hono + SQLite OpenSubsonic 1.16.1 + stream-resolver server
└── references/                 # Cloned reference repos (gitignored; aura is strict clean-room GPL-3.0)
```

---

## 3. Core Abstractions

### 3.1 `MusicSourceProvider` Interface (`packages/core/src/providers/types.ts`)
All UI layers (Desktop faceplate/drawer, Mobile portrait/landscape, CarPlay templates, Android Auto) consume `UnifiedTrack`, `UnifiedPlaylist`, `QueueEngine`, and `MusicSourceProvider` without branching on provider internals:
- **Sources:** `local`, `subsonic`, `spotify-premium`, `apple-music` (`store-safe`); `spotify-free`, `youtube-music` (`personal-only`).
- **Playback payloads (`ResolvedPlayback`):** `stream-url` (Local HTTP, Subsonic/Companion, YTM audio), `sdk-uri` (`spotify-eme`, `spotify-connect`, `apple-musickit`), or `webview-bridge` (`personal` desktop).

### 3.2 Mixed-Source `QueueEngine` (Zero-Reload Handoff)
Replaces Soranix's `location.reload()` transitions with in-place `PlaybackAdapter` switching (`html-audio`, `spotify-web-playback`, `spotify-connect`, `musickit-js`, `ytm-bridge`, `nitro-player`), pre-warming `queue[currentIndex + 1]` 20 seconds before track end.

### 3.3 Spotify Rate-Limit & Caching Engine (`packages/core/src/spotify/`)
- Concurrency cap (`3` interactive / `110 ms` gap, `1` bulk / `350 ms` gap), 30-minute rolling endpoint budgets, persistent `429` `Retry-After` / `QUOTA_EXCEEDED` cooldowns, 400-entry LRU cache, and user-supplied `Client ID` PKCE (`http://127.0.0.1:43821/callback` on Desktop).

---

## 4. Phase 2.5: Windows `.exe` Packaging & Non-Tech Onboarding Spec

### 4.1 Why the Current Bundle Is Large & Size-Reduction Checklist
Measured on the current baseline:
- `apps/desktop/node_modules/electron/dist` is **357.3 MB** uncompressed (`locales/` alone = **48.8 MB** across 55 `.pak` files).
- `apps/desktop/release/Carozerra` staged by `apps/desktop/scripts/package-vmp.mjs` is **369.7 MB** uncompressed.

Target optimizations using `electron-builder` (free, MIT):
1. **Prune Chromium Locales:** Keep only `en-US.pak` (`electronLanguages: ["en-US"]`) → saves **~47 MB** uncompressed immediately.
2. **Exclude Maps, DevDeps & Unstaged Assets:** Never bundle `*.map`, `devDependencies`, `references/`, or `local-assets/` in public `BUILD_FLAVOR=store` builds (`asar: true`, `npmRebuild: false` since `apps/desktop` has zero native Node addons).
3. **LZMA Maximum Compression (`compression: "maximum"`):** Compresses the ~300 MB pruned Electron runtime + ASAR payload into a compact installer.

### 4.2 Packaging Options & Size/Cost Trade-Offs

| Packaging Option | Est. Download Size | Build Cost | Non-Tech UX & Trade-Offs |
| :--- | :--- | :--- | :--- |
| **1. `electron-builder` NSIS 1-Click Installer (`Carozerra-Setup-<ver>.exe`) *(Primary)*** | **~95–120 MB** (~290 MB on disk) | **$0** (GitHub Actions `windows-latest`) | **Easiest for non-tech users:** Double-click installs silently (`oneClick: true`), creates Start Menu & Desktop shortcuts, registers uninstaller, works offline, and preserves user `%APPDATA%` across updates. |
| **2. `electron-builder` Portable `.exe` (`Carozerra-Portable-<ver>.exe`) *(Optional Secondary)*** | **~100–130 MB** | **$0** | **No install step:** Runs from USB/Downloads, but unpacks ~300 MB into `%TEMP%` on every cold launch (slow startup) and triggers stricter heuristic AV flags. |
| **3. Web-Bootstrapper Stub (`~3 MB`)** | **~3 MB** stub + ~100 MB fetch | **$0** | Fails without internet during install, requires maintaining download/checksum mirror logic, and draws more Windows SmartScreen/AV suspicion on tiny unsigned stubs. |

### 4.3 `electron-builder` Configuration & Build Flavor Rules
- **Flavor Enforcement:** Public CI always builds `BUILD_FLAVOR=store` (the existing `stripPersonalPlugin` + forbidden-token assertion in `apps/desktop/scripts/build.mjs` acts as a hard build gate).
- **NSIS Settings (`apps/desktop/electron-builder.yml`):**
  - `appId: dev.carozerra.player`, `productName: Carozerra`, `artifactName: Carozerra-Setup-${version}-x64.exe`
  - `asar: true`, `compression: maximum`, `electronLanguages: ["en-US"]`
  - `nsis`: `oneClick: true`, `perMachine: false` (no UAC admin prompt required), `createDesktopShortcut: true`, `createStartMenuShortcut: true`, `shortcutName: Carozerra`
  - `extraResources`: only `assets/carozerra.ico` (plus `dist/main.cjs`, `dist/preload.cjs`, `dist/renderer.js`, `dist/index.html` inside `app.asar`).
  - Users can still drag-and-drop custom faceplate PNG/WebP skins and `.lkd` animation packs at runtime (persisted in `userData`), keeping the distributed `.exe` 100% MIT-clean.

### 4.4 Castlabs Widevine / VMP Signing & Windows SmartScreen ($0 Strategy)
- **Castlabs VMP on Public GitHub Releases:**
  - *Constraint:* Distributing a maintainer-VMP-signed public binary requires storing `EVS_ACCOUNT_NAME`/`EVS_PASSWD` in GitHub Secrets and relying on castLabs EVS redistribution permissions for your project; without VMP signing, Castlabs Electron still runs **Local/iTunes**, **Spotify PKCE + Spotify Connect** (controlling the user's open Spotify Desktop/Phone app), and **Subsonic** with zero errors—only in-app Widevine EME (`Carozerra Built-in`) requires VMP.
  - *Pragmatic Release Design ($0):*
    - Keep `package:vmp` working for local/maintainer builds and support an optional `afterPack` hook in CI that runs `castlabs_evs.vmp sign-pkg` **only** when `EVS_ACCOUNT_NAME` / `EVS_PASSWD` repository secrets are configured (otherwise emits a clean non-VMP build where Spotify Connect + Local/iTunes work immediately and in-app Widevine explains the optional 1-click VMP setup or falls back smoothly to Spotify Connect).
- **Windows SmartScreen ($0 Handling):**
  - Paid EV/OV certificates cost ~$100–$400/yr. To keep cost strictly **$0**:
    1. Apply for **SignPath.io Free Open-Source Code Signing** (SignPath Foundation provides free OV signing for approved MIT OSS repos via GitHub Actions).
    2. Until SignPath approval is granted (or for unsigned forks), publish SHA-256 checksums on every GitHub Release and document the 2-click SmartScreen bypass (*More info → Run anyway*) clearly in Release Notes and `README.md`.

### 4.5 First-Run Setup Wizard UX (Zero Terminal / Zero PowerShell)
Add an in-app **First-Run Setup Wizard** in `apps/desktop/src/renderer/` triggered when `kv:get("ui:onboardingDone")` is false (and reopenable from Context Menu → `Setup Wizard`):
1. **Step 1 — Welcome & Local/iTunes Auto-Scan:** One-click **"Scan My Music & iTunes"** (calls `local:detect-itunes`) plus **"Add Music Folder"** (`local:pick-folder`), showing immediate playable track count.
2. **Step 2 — Connect Spotify (Optional, Guided):**
   - Plain-language 3-step cards: *(a)* Open Spotify Developer Dashboard button (`shell.openExternal`), *(b)* **1-Click Copy** button for `http://127.0.0.1:43821/callback`, *(c)* Paste `Client ID` input + **Save & Sign In with Spotify** button.
   - Explains clearly: works with Spotify Connect right away (keep Spotify open on PC/phone), or built-in Widevine if VMP-signed.
3. **Step 3 — Custom Look (Optional):** Lets users keep the crisp MIT SVG Pioneer faceplate or drag-and-drop their own PNG/WebP skin & `.lkd` pack, then opens straight into the floating faceplate.

### 4.6 GitHub Actions Windows Release Workflow (`.github/workflows/release-desktop.yml`)
- Trigger: `push` tags `v*` (or `workflow_dispatch`).
- Runs on `windows-latest` (**$0** for public repos):
  1. `pnpm install --frozen-lockfile`
  2. `pnpm -r typecheck && pnpm -r lint && pnpm -r test`
  3. `BUILD_FLAVOR=store pnpm --filter @carozerra/desktop build` (enforces store-cleanliness gate)
  4. `pnpm --filter @carozerra/desktop dist:win` (`electron-builder --win nsis portable`; runs `afterPack` VMP sign if `EVS_*` secrets exist; optionally signs via SignPath if configured)
  5. Smoke test installed/unpacked binary with `--selftest dist/selftest.png`
  6. Upload `Carozerra-Setup-<ver>-x64.exe`, `Carozerra-Portable-<ver>-x64.exe`, and `SHA256SUMS.txt` to GitHub Releases.

---

## 5. Phase 3A: Unified OpenSubsonic `1.16.1` Server & Interoperability Contract

### 5.1 Two-Step Delivery ($0 Cost First, All-in-One Companion Second)
1. **Phase 3A.1 (`SubsonicProvider` Client in `packages/core`):** Implement the Subsonic `1.16.1` / OpenSubsonic client first, enabling `carozerra-player` Desktop to stream immediately from any existing **Navidrome** or **Aurral** instance at `$0` extra server complexity.
2. **Phase 3A.2 (`apps/companion` Hono + SQLite Server):** Provide an optional, single-binary/Docker self-hosted server that mirrors Local/iTunes folders, validates/tags audio (`ffmpeg` + `music-metadata`), imports Spotify/YTM playlists, and serves **both** `carozerra-player` and third-party OpenSubsonic clients (`Aura`, `aurral-pocket`, Feishin, Symfonium).

### 5.2 OpenSubsonic `1.16.1` Server & Client Endpoint Contract

Every endpoint responds under `/rest/<endpoint>` and `/rest/<endpoint>.view` in `json` (when `f=json`) or `xml` (`subsonic-response` with `status="ok"`, `version="1.16.1"`, `openSubsonic: true`):

- **Authentication (Must accept all 3):**
  1. Subsonic token+salt: `u`, `t = md5(password + salt)`, `s` (used by `Aura` and standard clients)
  2. Subsonic password: `u`, `p` (plain or `enc:<hex>`)
  3. OpenSubsonic API key: `apiKey=<key>` (`apiKeyAuthentication` extension, used by `aurral`/`aurral-pocket`)
  - **Query Sanitization:** Strip/handle `;` safely in `search3` (Navidrome/Go compatibility note from `Aura`).
- **Required Endpoints:**
  - **System & Extensions:** `ping`, `getLicense`, `getOpenSubsonicExtensions` (advertise `apiKeyAuthentication`, `formPost`, `songLyrics`, `transcodeOffset`, `indexBasedQueue`).
  - **Library & Browse:** `getMusicFolders`, `getIndexes`, `getArtists`, `getArtist`, `getAlbum`, `getAlbumList2` (`newest`, `recent`, `frequent`, `highest`, `alphabeticalByName`, `starred`, `random`), `getSong`, `getGenres`, `getSongsByGenre`, `getRandomSongs`, `getStarred2`, `getTopSongs`, `getSimilarSongs2`, `getArtistInfo2`, `getInternetRadioStations`, `search3`.
  - **Playlists & Writeback:** `getPlaylists`, `getPlaylist`, `createPlaylist`, `updatePlaylist` (rename/public/add/remove indexes), `deletePlaylist`, `star`, `unstar`, `setRating`, `scrobble` (`submission=true|false`), `savePlayQueue`, `getPlayQueue`.
  - **Media & Lyrics:**
    - `stream` (`id`, `maxBitRate`, `format=raw|mp3|aac`, `timeOffset`) — supports HTTP `206 Partial Content` byte-range seeking and optional `ffmpeg` transcoding for iOS-unplayable formats (`ogg`, `opus`, `wma`, `ape`, `wv`, `dsf`).
    - `download` (`id`) — raw file download for offline sync (`DownloadManager` / `audio-cache`).
    - `getCoverArt` (`id`, `size`) — resized cover image with caching headers.
    - `getLyrics` & OpenSubsonic `getLyricsBySongId` (`songLyrics` v1/v2 structured/word timing + `offset`, with optional LRCLIB fallback).
- **Network Resilience (Client-Side `SubsonicProvider` & Mobile):**
  - Dual `localURL` (LAN) + `url` (WAN/Tailscale) configuration with 2-second LAN probe on reconnect (clean-room design inspired by `Aura`'s `ServerManager`).
  - Reverse-proxy custom HTTP headers stored securely in Keychain / `expo-secure-store`.
  - Offline mutation queue (`star`, `unstar`, `scrobble`, `playlistEdit`) flushed on reconnect.

### 5.3 Client × Server Interoperability Matrix

| Client \ Server | `apps/companion` (Carozerra Server) | Navidrome (`0.53+`) | Aurral (`lklynet/aurral`) |
| :--- | :--- | :--- | :--- |
| **`carozerra-player` Desktop** | **Full:** `u/t/s` & `apiKey`, Local/iTunes mirror, OpenSubsonic `songLyrics`/`replayGain`, `savePlayQueue`, + optional `personal` Spotify Free/YTM stream bridges | **Full:** Native Subsonic `1.16.1` + OpenSubsonic extensions (`songLyrics`, `replayGain`, `releaseTypes`, `sortName`) | **Full:** `apiKey` or `u/t/s`, Subsonic `1.16.1` + Aurral Flows/Discovery playlists |
| **`carozerra-player` Mobile + CarPlay** | **Full:** LAN/WAN failover, lossless/MP3 transcode negotiation, offline prefetch cache, CarPlay `CPListTemplate`, + server-resolved personal bridges | **Full (`store-safe`):** Direct Subsonic `1.16.1` streaming, offline sync, CarPlay browsing & `CPNowPlayingTemplate` | **Full (`store-safe`):** Direct Subsonic `1.16.1` / OpenSubsonic streaming & offline cache |
| **`adrbn/aura` (iOS / macOS / CarPlay)** | **Full:** Connects via `u/t/s` (`c=Aura`, `f=json`); receives `openSubsonic: true`, `getAlbumList2`, `getArtists`, `getPlaylists`, `getLyricsBySongId`, `replayGain`, `savePlayQueue`, and `format=raw`/MP3 `stream` | **Full (Native Reference Target):** 100% supported | **Compatible:** `u/t/s` + Subsonic `1.16.1` endpoints (`getAlbumList2`, `getPlaylists`, `search3`, `stream`, `getLyricsBySongId`) |
| **`aurral-pocket` (Expo Mobile + CarPlay)** | **Full:** Connects via `u/t/s` or `apiKey`; core Subsonic endpoints work cleanly *(Aurral-specific `/api/*` Flows/Discovery routes require Aurral itself)* | **Subsonic Mode / Limited:** Pocket expects Aurral's extended `/api/*` endpoints for Flows/Discover | **Full (Native Reference Target):** 100% supported |

### 5.4 Delivered: Phase 3A.2 (`apps/companion` Hono + SQLite Server)

`apps/companion` is an optional MIT-licensed OpenSubsonic `1.16.1` server built with Hono, Node's built-in SQLite (`node:sqlite`), and `music-metadata`:

- **Library mirroring:** Scans `.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.opus` (plus `.aac`, `.aiff`, `.wma`, `.ape`, `.wv`, `.dsf`), skips FairPlay `.m4p` / DRM files, reads folder covers and sidecar `.lrc` lyrics, and imports iTunes `Library.xml` playlists by matching file paths/metadata.
- **OpenSubsonic contract:** `/rest/<endpoint>` and `/rest/<endpoint>.view` with `f=json` or XML fallback; `u/t/s` token, `p` plain/`enc:<hex>`, and `apiKey` auth; `getOpenSubsonicExtensions` advertises `apiKeyAuthentication`, `formPost`, `songLyrics`, `transcodeOffset`, `indexBasedQueue`.
- **Streaming:** Raw files served with HTTP `206` Partial Content + CORS for Web Audio meters; optional `ffmpeg` transcoding to MP3/AAC when `maxBitRate` / `format=mp3` is requested (covers iOS-unplayable Ogg/Opus/WMA/APE/WV/DSF).
- **Quickstart:**
  ```powershell
  $env:COMPANION_MUSIC_DIRS = "C:\Users\You\Music"
  $env:COMPANION_USER = "carozerra"
  $env:COMPANION_PASS = "change-me"   # or COMPANION_API_KEY for apiKey auth
  pnpm --filter @carozerra/companion dev
  ```
  Then point Carozerra Desktop's **Subsonic** panel at `http://127.0.0.1:4533` (or the printed LAN URL for **Aura** on iPhone/CarPlay and **aurral-pocket**) with the same credentials. See `apps/companion/README.md` for all env vars and firewall notes.
- **Verification:** `apps/companion` Vitest suite covers JSON/XML contracts, all three auth modes, HTTP `206` byte-range streaming, cover art, lyrics, playlists, `.m4p` skipping, and a cross-package round-trip through `@carozerra/core`'s `SubsonicProvider`.

---

## 6. Cross-Platform Feasibility Matrix (All 4 Sources × All 4 Targets)

| Music Source | Desktop (Windows / macOS / Linux) | iOS (Standalone vs. + Companion) | Android (Phone & Head Unit) | Apple CarPlay (iOS Connected) |
| :--- | :--- | :--- | :--- | :--- |
| **1. Local Files & Subsonic / Companion** | **Full Support (`store-safe`)**<br>Direct folder + iTunes/Apple Music auto-detect + `Library.xml` + `127.0.0.1` byte-range stream + OpenSubsonic `1.16.1` client (`Navidrome`/`Aurral`/`companion`). | **Full Support (`store-safe`)**<br>Synced iTunes/Music libraries via `MPMediaLibrary` + Files (`UIDocumentPicker`) + OpenSubsonic streaming with `expo-file-system` lookahead cache & `isExcludedFromBackup`. | **Full Support (`store-safe`)**<br>MediaStore / SAF folder access + OpenSubsonic streaming + `DownloadManager` offline saves via `react-native-nitro-player`. | **Full Support (`store-safe`)**<br>Local, `MPMediaLibrary`, & Subsonic/Companion playlists browse via `CPListTemplate` (`A–Z`/`#` letter buckets) and play through `CPNowPlayingTemplate`. |
| **2a. Spotify (Premium)** | **Full Support (`store-safe` with BYOCID)**<br>OAuth PKCE (`127.0.0.1:43821/callback`) + Castlabs Widevine Web Playback SDK (when VMP-signed) + Spotify Connect remote + `Import to Local`. | **Partial / Hybrid (`store-safe`)**<br>Browse playlists via PKCE Web API (BYOCID). Audio plays via **Spotify Connect** or **Spotify iOS App Remote SDK** (cannot stream Spotify DRM inside our own CarPlay `CPNowPlayingTemplate`). | **Partial / Hybrid (`store-safe`)**<br>Browse playlists via PKCE Web API (BYOCID). Audio plays via **Spotify Connect** or **Spotify Android App Remote SDK**. | **Limited (`store-safe`)**<br>Can trigger **Spotify Connect** / App Remote from phone, handing audio focus to Spotify's app; cannot render inside Carozerra's CarPlay `CPNowPlayingTemplate`. |
| **2b. Spotify (Free)** | **Experimental (`personal-only`)**<br>Opt-in hidden `open.spotify.com` Pathfinder session + YTM track matcher (`matching/`) + 30d match cache. | **Standalone:** Metadata only (no background audio).<br>**With Companion (`personal-only`):** Companion resolves Spotify playlists → OpenSubsonic HTTP stream → **Full playback & offline cache.** | **Standalone (`personal-only`):** Fragile in background.<br>**With Companion (`personal-only`):** Clean native `NitroPlayer` OpenSubsonic HTTP streaming. | **Standalone:** Not possible.<br>**With Companion (`personal-only`):** **Full Support** — Companion exposes resolved playlists as standard OpenSubsonic streams for CarPlay. |
| **3. Apple Music** | **Supported (`store-safe`, untested live)**<br>Apple **MusicKit JS v3** (`Developer Token` + `Music User Token`). | **Full Support (`store-safe`)**<br>Native **MusicKit (`ApplicationMusicPlayer`)** via Expo Swift module with system FairPlay DRM. | **Supported (`store-safe`)**<br>Apple MusicKit Android SDK (requires Apple Developer subscription for tokens). | **Partial (`store-safe`)**<br>MusicKit plays via iOS system player; CarPlay templates can browse MusicKit catalog, though Apple Music's own CarPlay app owns system-player handoff. |
| **4. YouTube Music** | **Supported (`personal-only`, untested live)**<br>Hidden Electron `music.youtube.com` window (`ytm-bridge` InnerTube API + ad-pruning) or `yt-dlp`. | **Standalone:** **Not App Store compliant** & hidden WebViews suspend in background.<br>**With Companion (`personal-only`):** Companion serves HTTP audio streams → **Full playback.** | **Standalone (`personal-only`):** InnerTube extraction into `NitroPlayer` (not Play Store compliant).<br>**With Companion:** Clean OpenSubsonic HTTP streaming. | **Standalone:** Not possible.<br>**With Companion (`personal-only`):** **Full Support** — Companion streams resolved YTM playlists via OpenSubsonic HTTP to `CPNowPlayingTemplate`. |

---

## 7. Mobile, CarPlay & Apple App Store Compliance Blueprint (Phases 3B–4)

### 7.1 Expo React Native Stack & OEL Faceplate Performance
- **Audio & Car Engine (Phase 3B delivered):** `apps/mobile` builds on Expo SDK 55 + `expo-audio` (one headless `createAudioPlayer(null, { updateInterval: 500 })` adapter with lock-screen metadata/controls, 20 s lookahead preload, stale load/finish guards) and `expo-secure-store` / AsyncStorage. `app.config.ts` declares background playback with microphone/recording disabled and `NSLocalNetworkUsageDescription`; `modules/backup-exclusion` is an Apple-only local Expo module for `isExcludedFromBackup`. Phase 4 adds the CarPlay/Android Auto config plugin (`with-car-audio.js`) and native browse/session bridge.
- **Portrait vs. Landscape Dashboard Mode:**
  - **Portrait:** Library, Playlists, Search, Offline Downloads, and BYOS Server / Source setup.
  - **Landscape (Dashboard Mount Mode, delivered in Phase 3B):** Full-screen interactive original SVG faceplate (or validated imported PNG/JPEG/WebP skin) contain-fitted to `1559×503`, `256×64` OEL rendered as grouped integer-cell SVG paths per intensity at <=15 fps with elapsed-time frame skipping and bounded cache, synthetic fallback on `.lkd` decode failure, normalized touch inversion rejecting letterbox taps, all 18 Geometry hitboxes as accessible non-overlapping targets, black HUD cutouts + clipped pixel-font ticker, `expo-keep-awake` only while foreground, and cleanup on rotation/background/dispose. `@shopify/react-native-skia` remains a future optimization only if dense clips need profiling on low-end phones.
- **CarPlay Template Structure (Apple-Compliant):**
  - **4 `CPTabBarTemplate` tabs:** `Home` (Recent + Mixes/Presets), `Playlists` (Pinned + Offline-available fallback when disconnected), `Library` (Shuffle, Artists `A–Z`/`#` with two-level letter push past `200`/`500` items, Albums, Radio), `Downloaded` (Shuffle Downloaded + offline albums).
  - **`CPNowPlayingTemplate.shared`:** Favorite star/heart, Shuffle, Repeat, Radio/Mix continuation, `Up Next` queue, and `Album` jump.

### 7.2 App Store & CarPlay Compliance Checklist (Lessons from `adrbn/aura` & `aurral-pocket`)

1. **Apple Developer Program & Entitlements:**
   - Requires an **Apple Developer Program account ($99/yr)** to submit to the App Store, distribute TestFlight builds, and request **`com.apple.developer.carplay-audio`** from Apple (note: sideloaded/re-signed IPAs strip the CarPlay entitlement).
   - **No Mac Required for Builds:** Use **EAS Build** free tier (~30 free cloud iOS/Android builds per month) with `apps/mobile/plugins/with-car-audio.js` injecting `CPTemplateApplicationSceneSessionRoleApplication` and `com.apple.developer.carplay-audio`.
2. **Strict `BUILD_FLAVOR=store` Code & Asset Hygiene:**
   - **BYOS Positioning:** Explicitly position the App Store listing as a **Bring Your Own Server / Bring Your Own Media** client (like `Aura`: *"Connect to your own Subsonic/Navidrome server or local iTunes/Files library; provides no music content"*).
   - **Compile Out `personal` Features:** `BUILD_FLAVOR=store` must strip `SpotifyFreeProvider`, `YouTubeMusicProvider`, `yt-dlp`, `slskd`/FileBrowser writers, and any hidden scraping WebViews.
   - **Clean Trademarks & Assets:** Ship only original MIT SVG faceplate art + OFL/CC0 pixel font; zero Pioneer logos/photography (`pioneer.png`) or `Smallest Pixel-7`. Runtime custom skins remain user-imported files.
3. **iOS & Android Platform Review Rules:**
   - **iOS Background & Storage:** Declare `UIBackgroundModes: ["audio"]`; set `NSURLIsExcludedFromBackupKey = true` (`isExcludedFromBackup`) on offline download/prefetch directories so cached audio never bloats iCloud backups; include `NSLocalNetworkUsageDescription` + `NSBonjourServices` for LAN companion servers; declare `ITSAppUsesNonExemptEncryption = false` if only standard HTTPS/TLS + MD5 auth are used.
   - **Android Foreground Service:** Declare `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MEDIA_PLAYBACK` + `WAKE_LOCK`; explicitly block `FOREGROUND_SERVICE_DATA_SYNC` unless a demonstrable WorkManager sync worker is implemented.
   - **CarPlay UI Rule:** Zero custom UI, animations, or Pioneer faceplate graphics on the CarPlay screen—strictly `CPTabBarTemplate`, `CPListTemplate`, and `CPNowPlayingTemplate`.
4. **App Store Demo Reviewer Account:**
   - Configure an easy one-tap demo / Navidrome test server option (or provide test credentials in App Review Notes, e.g., `demo.navidrome.org` or a read-only demo server) so Apple reviewers can immediately test CarPlay browsing and audio playback without hosting their own server.

---

## 8. Revised Phased Implementation Milestones (From Current Baseline)

### Completed: Phases 1–2 (Desktop MVP & Sources)
- Monorepo, `.lkd` decoder, MIT SVG faceplate + OEL renderer, Local/iTunes provider, Spotify PKCE + Widevine/Connect + rate limiter, Apple MusicKit JS, and `BUILD_FLAVOR` build gating.

### Completed: Phase 2.5 — 1-Click Windows `.exe` Installer & First-Run Setup Wizard
- **Delivered:**
  - Configured `electron-builder` NSIS 1-click installer (`apps/desktop/electron-builder.yml`) with `en-US` locale pruning + LZMA max compression (`Carozerra-Setup-0.1.0-x64.exe`, ~107.8 MB, `SHA256SUMS.txt`).
  - Built in-app **First-Run Setup Wizard** (Local/iTunes 1-click scan, 1-click copy `http://127.0.0.1:43821/callback`, Spotify Client ID setup + automatic Spotify Connect fallback, and 1-click Pioneer skin/clip pack downloader & drop zone).
  - Added `.github/workflows/release.yml` building `BUILD_FLAVOR=store`, running `--selftest`, optional `EVS_*` VMP signing hook, and publishing `Carozerra-Setup-*-x64.exe` + `SHA256SUMS.txt` to GitHub Releases.

### Delivered: Phase 3A.1 — OpenSubsonic `1.16.1` Client (`SubsonicProvider`)
- **Delivered:**
  - `packages/core/src/providers/subsonic/` — pure-TypeScript MD5 + UTF-8 hex (`node:crypto`-free), config normalization, `u/t/s` + `p=enc:` + OpenSubsonic `apiKey` auth, and `SubsonicClient` transport with LAN↔WAN failover (`localURL` probe, `probeTtlMs` cache, retry only on transport errors).
  - `packages/core/src/providers/subsonic-provider.ts` — `MusicSourceProvider` mapping (`ping`, `getPlaylists`, `getPlaylist`, `getAlbumList2`, `getAlbum`, `search3`, `stream` raw/transcode, `getCoverArt`, `getLyricsBySongId` + legacy `getLyrics`, non-fatal `scrobble`), persisted at KV key `ss:config`.
  - Desktop Library drawer **Self-Hosted Server** panel (Server URL, optional LAN URL, username/password or API key, bitrate, Test Connection, Save, Disconnect) proxied through the main-process `subsonic:fetch` IPC, plus `RDM`-aware queue playback and now-playing/50% scrobbles.
  - Setup Wizard Step 2 shows a non-blocking self-hosted server badge + **Connect Self-Hosted Server** button.
  - Tests: `packages/core/src/__tests__/subsonic-provider.test.ts` (33 cases), opt-in `subsonic-integration.test.ts` against a live server, and `apps/desktop/src/__tests__/subsonic-panel.test.ts` (6 cases). Verified live against `https://demo.navidrome.org`.

### Up Next: Phase 3A.2 — Shared Companion Server (`apps/companion`)
- **Deliverables:**
  - **3A.2:** Build `apps/companion` (Hono + SQLite OpenSubsonic `1.16.1` server): exposes Local/iTunes libraries, `ffmpeg`/`music-metadata` verification, `stream`/`download`/`getCoverArt`, `getLyricsBySongId`, `savePlayQueue`/`getPlayQueue`, and optional `personal`-mode Spotify Free/YTM resolvers.
- **Exit Criteria:** `carozerra-player` Desktop, `adrbn/aura` (iPhone/CarPlay), and `aurral-pocket` all connect to `apps/companion` and stream/browse/scrobble interoperably.

### Delivered: Phase 3B — Mobile App (`apps/mobile`: iOS & Android Portrait + Landscape Faceplate)
- **Delivered (Phase 3B M1–M4):**
  - Store-safe Expo SDK 55 manifest/config (`BUILD_FLAVOR=store` default; local-only `personal` rejected inside EAS; `.personal` identifiers; `expo-audio` background playback with microphone/recording false; `expo-secure-store`; LAN usage description). Shared `./mobile` exports keep core/faceplate free of Node/DOM/web-widget imports; Metro resolves workspace TS sources and maps `mobile-skin-assets` to an empty store module.
  - Portrait tabs (Connection/Settings, Playlists, Albums, Search, Local, Downloads) with paged virtualized lists, loading/empty/error states, debounced stale-search cancellation, a persistent accessible Now Playing bar, and local-only launch.
  - Landscape dashboard: contain-fit `1559×503`, normalized touch inversion with letterbox rejection, all 18 Geometry hitboxes mapped to serialized controller commands (transport, RDM shuffle state, queue presets) with disabled unsupported actions, and non-overlapping accessible targets.
  - OEL renderer: validated `.lkd` input/frame/decompression limits, bounded 256×64 frame window cache, integer-cell SVG paths grouped by intensity, synthetic fallback, elapsed-time 15 fps scheduler that skips missed frames and pauses off-screen/background, and clipped time-based pixel ticker.
  - Playback/storage: framework-free `MobilePlaybackController` with stable occurrence IDs, serialized commands, revisioned snapshots, seeded RDM navigator, restore-paused persistence, single `expo-audio` owner with lock-screen metadata/preload/stale-generation guards; OpenSubsonic `1.16.1` client with `u/t/s` + `apiKey` + TLS-only `p=enc:`, HTTPS/private-LAN URL normalization, identity-checked LAN failover, and secrets only in SecureStore; resumable foreground offline queue with opaque `.part` validation before atomic rename, iOS backup exclusion (fail-closed) and server-partition purge.
  - Runtime skin import (strict PNG/JPEG/WebP magic checks + validated `.lkd` clips, bounded reads, persisted pointer, reset) and `scripts/check-store.cjs` scanner auditing JS/Hermes bundles, source maps, assets, and generated iOS/Android permissions/services. Tests use Node Vitest with fake ports and synthetic `.lkd` fixtures only.
- **Platform verification notes:** Windows generated and verified the Android native project; `expo prebuild` on Windows skips iOS native generation (use macOS/Linux or EAS for `ios/`, then inspect `Info.plist`). Expo Go supports SVG/rotation/basic streaming but disables iOS saved downloads (no backup-exclusion module) and is not proof of reliable >5-minute/two-boundary lock-screen playback. Real-device tests, airplane-mode offline restart, and a release archive inspection remain required before sign-off.
- **CarPlay/Android Auto remain Phase 4:** no native templates, entitlements, or `MediaBrowserService` are included yet; the serialized controller/snapshot seam is preserved for that bridge.

### Phase 4 — Apple CarPlay, Android Auto & App Store Submission
- **Deliverables:**
  - Wire `with-car-audio.js` (`CPTemplateApplicationScene`, `com.apple.developer.carplay-audio`, Android `MediaBrowserService` + `automotive_app_desc.xml`).
  - Implement `CarPlay` 4-tab browser (`Home`, `Playlists`, `Library` with A–Z/# bucketing, `Downloaded`) + `CPNowPlayingTemplate` actions and Android Auto voice search/resumption.
  - Add Android aftermarket head-unit fullscreen mode (`FLAG_KEEP_SCREEN_ON`, blackout tap, long-press exit).
  - Run `BUILD_FLAVOR=store` EAS cloud builds, test on CarPlay Simulator + Android DHU, apply for Apple CarPlay Audio entitlement ($99/yr Apple Developer account), and submit to App Store / Play Store.

### Phase 5 — Custom Skins, Synced Lyrics & Multi-Platform Polish
- **Deliverables:**
  - `.lrc` + `songLyrics` v2 word-level + LRCLIB synced lyrics scrolled onto OEL `TEXT` ticker and Mobile/Desktop drawers.
  - Community skin-pack manifest format (JSON geometry + SVG/PNG + `.lkd` bundle) + macOS/Linux installers (`.dmg`, `.AppImage`, `.deb`).

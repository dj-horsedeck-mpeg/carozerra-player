# AGENTS.md — Carozerra Player Engineering Guide

This file governs all implementation work in `carozerra-player`. Read [docs/REPO_ANALYSIS.md](./docs/REPO_ANALYSIS.md) and [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md) before writing code.

---

## 1. Workspace Structure

```text
packages/core/         # Pure TypeScript domain logic (no Electron/RN/DOM imports)
packages/faceplate/    # MIT-clean vector Pioneer faceplate, OEL 256x64 renderer, skin loader
apps/desktop/          # Castlabs Electron app + electron-builder Windows NSIS/Portable packaging
apps/mobile/           # Expo / React Native app (iOS, Android, CarPlay, Android Auto)
apps/companion/        # Optional Hono + SQLite OpenSubsonic 1.16.1 server
docs/                  # Architecture & reference repository analysis
references/            # Cloned reference repos (GITIGNORED — read-only inspiration)
```

---

## 2. Coding Conventions

1. **Strict TypeScript & Separation of Concerns:**
   - Enable `strict: true` across all `tsconfig.json` files.
   - `packages/core` must remain runtime-agnostic (usable in Node, Electron renderer, and React Native Hermes). Never import `electron`, `react-native`, `node:fs`, or `window` directly inside `packages/core`; inject platform adapters (HTTP fetch, storage, crypto) via interfaces.
2. **Unified `MusicSourceProvider` Contract:**
   - UI components (faceplate, drawer, mobile screens, CarPlay templates) must **only** consume `UnifiedTrack`, `UnifiedPlaylist`, `QueueEngine`, and `MusicSourceProvider`. Never branch UI logic on `"spotify"` vs `"youtube-music"` except for explicit capability checks (`provider.capabilities`) or display badges.
3. **Zero-Reload Queue Transitions:**
   - Do **not** reload windows/pages when switching tracks between services (unlike Soranix's `mixHandoff`). `QueueEngine` must pre-warm the next adapter ~20 seconds before track end and swap playback in-place.
4. **Spotify Rate-Limit & Cache Discipline:**
   - All Spotify Web API calls must pass through the shared request queue (`reqSlot`: max 3 interactive / 1 bulk, `110 ms` / `350 ms` min spacing), persistent 30-minute endpoint `BUDGET` tracking, persistent `429` cooldowns (`Retry-After`), and the LRU response cache.
   - Default to PKCE OAuth with user-supplied `Client ID` (BYOCID) on `http://127.0.0.1:43821/callback` for Desktop.
5. **OpenSubsonic `1.16.1` Interoperability (`apps/companion` & `SubsonicProvider`):**
   - Support **both** Subsonic `u/t/s` (MD5+salt, plus `p=enc:...`) and OpenSubsonic `apiKeyAuthentication` (`apiKey=...`) so `carozerra-player`, `adrbn/aura`, and `aurral-pocket` interoperate seamlessly.
   - Advertise `openSubsonic: true` and `getOpenSubsonicExtensions`; sanitize `;` safely in `search3`; serve HTTP `206` byte-range streams and transcode iOS-unplayable formats (`ogg`, `opus`, `wma`, `ape`, `wv`, `dsf`) when `format=mp3` is requested.
6. **Pioneer OEL & Geometry Fidelity:**
   - Keep all faceplate hitboxes in normalized `[0..1]` coordinates matching the `1559 × 503` reference grid (`Geometry` 18-control layout, screen rect left = `0.3200`, `RDM` at `0.746, 0.807`).
   - Keep OEL rendering faithful to `256 × 64` discrete cells (nearest-neighbor base + optional bloom + scanlines) and draw text on black cutouts so HUD elements stay legible over bright clips.
7. **Apple CarPlay & Android Auto Rules:**
   - All CarPlay browsing must go through `CarPlayHelper` templates (`CPTabBarTemplate`, `CPListTemplate`, `CPNowPlayingTemplate`). Lists exceeding `200`/`500` rows must be grouped into `A–Z` and `#` letter sections.
   - Offline download managers on mobile must fetch via `expo-file-system` / `URLSession` / `DownloadManager` with live session headers at request time and mark iOS download directories with `isExcludedFromBackup = true`.
8. **Open-Source Readiness, Licensing & Attribution (All Phases):**
   - Maintain root `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.md` preserving MIT copyright notices for `youxufkhan/carozerra`, `mixooo/Soranix`, `lklynet/aurral`, and `dylfrancis/aurral-pocket` whenever algorithms, binary format specs, or module patterns are referenced.
   - Generate synthetic `.lkd` fixtures in unit/integration tests rather than committing third-party `.lkd` binaries, and ship `.env.example` instead of real credentials.
   - Maintain an **"Unofficial / Trademarks"** disclaimer in `README.md`.
9. **Token & Context Hygiene (All Coding Sessions):**
   - Never run broad searches, globs, or directory walks inside `references/` (which holds 5+ large upstream repos) during implementation; consult [docs/REPO_ANALYSIS.md](./docs/REPO_ANALYSIS.md) first and inspect a specific reference file only when strictly needed.
   - Read targeted line ranges rather than whole files (`read_file` with `StartLine`/`EndLine`), keep test/build output terse (e.g., `vitest run --reporter=dot`, tail-on-failure for packagers), and start a fresh chat per milestone phase (or use `/compact` / `headroom_compress` if installed for huge logs).

---

## 3. Negative Constraints (Hard Rules)

- **STRICT GPL-3.0 CLEAN-ROOM RULE (`references/aura/`):**
  - `references/aura/` (`adrbn/aura`) is **GNU GPL-3.0**, whereas `carozerra-player` is **MIT**.
  - **NEVER** copy, paste, translate line-by-line, or port Swift source files, shaders, UI components, or assets from `references/aura/` into any MIT-licensed package or app in this repository.
  - You may **only** study `references/aura/` for high-level architectural concepts, OpenSubsonic `1.16.1` protocol contracts, Apple CarPlay `CPListTemplate`/`CPNowPlayingTemplate` behavior, entitlement keys, and App Store compliance lessons, then write 100% original clean-room TypeScript/Swift/Kotlin implementations.
- **DO NOT** commit `references/` or `apps/desktop/local-assets/` (`git status` must never show tracked files under either path).
- **DO NOT** commit API keys, developer tokens, castLabs EVS credentials, `.env` files, proprietary Pioneer photography (`pioneer.png`, `pioneer.webp`), `Smallest Pixel-7`, or third-party `.lkd` binaries in this repo or in `BUILD_FLAVOR=store` builds. Use MIT-clean SVG faceplate art, open-licensed/original pixel fonts, synthetic `.lkd` test fixtures, and `.env.example`; custom photo skins or personal `.lkd` files must be user-supplied at runtime.
  - Local `personal` exception: `apps/desktop/local-assets/` is **gitignored** and staged from `references/carozerra/` **only** during local `BUILD_FLAVOR=personal` builds. Public `.exe` releases must always use `BUILD_FLAVOR=store`.
- **DO NOT** ship `personal-only` features (`spotify-free` web-session Pathfinder scraping, `youtube-music` hidden WebView/`yt-dlp` extraction, ad-pruning preloads) inside `BUILD_FLAVOR=store` bundles. Gate them cleanly via `esbuild` `stripPersonalPlugin` / build flags and verify with the `store` forbidden-token check.
- **DO NOT** hardcode a Spotify `Client Secret` or non-overridable global `Client ID` in source code.
- **DO NOT** render custom interactive Pioneer UI, animations, or lyrics on Apple CarPlay templates.
- **DO NOT** persist auth tokens or session cookies inside cached audio filenames or saved stream URLs on disk.
- **DO NOT** write or overwrite audio file tags before validating downloaded audio integrity and identity (`postDownloadValidator` + `audioIntegrity` ordering).
- **DO NOT** use `FOREGROUND_SERVICE_DATA_SYNC` on Android unless an active WorkManager foreground sync worker is explicitly implemented and demonstrable for Play Store review.

---

## 4. Verification & Test Commands

### Active Workspace Checks (Current Phase 1–2 Baseline)
```powershell
# Monorepo typecheck, lint, and unit tests
pnpm -r typecheck
pnpm -r lint
pnpm -r test

# Store vs. personal desktop bundle & smoke render
$env:BUILD_FLAVOR="store"; pnpm --filter @carozerra/desktop build
pnpm --filter @carozerra/desktop selftest

# Verify gitignored reference isolation & REPO_ANALYSIS paths
git status -s
$text = Get-Content "docs/REPO_ANALYSIS.md" -Raw
[regex]::Matches($text, 'references/[A-Za-z0-9_.\-/]+') |
  ForEach-Object { $_.Value.TrimEnd('/', '.', ',', ':', ';', ')') } |
  Sort-Object -Unique |
  ForEach-Object { if (!(Test-Path $_)) { throw "Missing: $_" } }
```

### Target Commands (Per Upcoming Phase / Package)
- **Phase 2.5 — Windows `.exe` Installer (`apps/desktop`):**
  - `BUILD_FLAVOR=store pnpm --filter @carozerra/desktop build` (must pass `stripPersonalPlugin` forbidden-token gate)
  - `pnpm --filter @carozerra/desktop dist:win` (builds `electron-builder` NSIS 1-click `.exe` + optional Portable `.exe` with pruned locales & LZMA max compression)
  - `apps/desktop/release/win-unpacked/Carozerra.exe --selftest dist/selftest-packaged.png` (verify non-blank pixel variance on packaged binary)
- **Phase 3A — Companion OpenSubsonic `1.16.1` Server (`apps/companion`):**
  - `pnpm --filter @carozerra/companion typecheck`
  - `pnpm --filter @carozerra/companion test` (OpenSubsonic `1.16.1` XML/JSON contract tests, `u/t/s` + `apiKey` auth tests, HTTP `206` byte-range stream tests, `postDownloadValidator` / `audioIntegrity` tests)
  - Interop check: verify `ping`, `getArtists`, `getAlbumList2`, `getPlaylists`, `getLyricsBySongId`, and `stream` responses pass Subsonic `1.16.1` schema checks for `Aura`, `aurral-pocket`, and `@carozerra/core`'s `SubsonicProvider`.
- **Phases 3B–4 — Mobile, CarPlay & Android Auto (`apps/mobile`):**
  - `pnpm --filter @carozerra/mobile lint`
  - `pnpm --filter @carozerra/mobile test`
  - `pnpm --filter @carozerra/mobile test:android`
  - `BUILD_FLAVOR=store npx expo prebuild --clean` (inspect `Info.plist` for `UIBackgroundModes: ["audio"]` + `CPTemplateApplicationSceneSessionRoleApplication`, entitlements for `com.apple.developer.carplay-audio`, and `AndroidManifest.xml` confirming `MediaBrowserService` + no `FOREGROUND_SERVICE_DATA_SYNC` or `personal-only` modules).

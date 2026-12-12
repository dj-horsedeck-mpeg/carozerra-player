# AGENTS.md — Carozerra Player Engineering Guide

This file governs all implementation work in `carozerra-player`. Read [docs/REPO_ANALYSIS.md](./docs/REPO_ANALYSIS.md) and [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md) before writing code.

---

## 1. Workspace Structure

```text
packages/core/         # Pure TypeScript domain logic (no Electron/RN/DOM imports)
packages/faceplate/    # Vector Pioneer faceplate, OEL 256x64 renderer, skin loader
apps/desktop/          # Castlabs Electron app (main + preload + renderer)
apps/mobile/           # Expo / React Native app (iOS, Android, CarPlay, Android Auto)
apps/companion/        # Optional Hono + SQLite OpenSubsonic/stream-resolver server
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
   - Default to PKCE OAuth with user-supplied `Client ID` (BYOCID) for Spotify Web API.
5. **Pioneer OEL & Geometry Fidelity:**
   - Keep all faceplate hitboxes in normalized `[0..1]` coordinates matching the `1559 × 503` reference grid from `carozerra` (`Geometry.kt` 17-control layout, screen rect left = `0.3200`).
   - Keep OEL rendering faithful to `256 × 64` discrete cells (nearest-neighbor base + optional bloom + scanlines) and draw text on black cutouts so HUD elements stay legible over bright clips.
6. **Apple CarPlay & Android Auto Rules:**
   - All CarPlay browsing must go through `CarPlayHelper` templates (`CPTabBarTemplate`, `CPListTemplate`, `CPNowPlayingTemplate`). Lists exceeding `500` rows must be grouped into `A–Z` and `#` letter sections.
   - Offline download managers on mobile must fetch via `expo-file-system` / `DownloadManager` with live session headers at request time rather than relying on the audio engine's unauthenticated downloader.
7. **Open-Source Readiness, Licensing & Attribution (All Phases):**
   - Maintain a root `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.md` preserving the MIT copyright notices for `youxufkhan/carozerra`, `mixooo/Soranix`, and `lklynet/aurral` (and any other upstream MIT dependencies/references) whenever any algorithm, binary format logic, or module pattern is ported.
   - Generate synthetic `.lkd` fixtures in unit/integration tests rather than committing third-party `.lkd` binaries, and ship a `.env.example` template instead of real configuration values.
   - Maintain an **"Unofficial / Trademarks"** disclaimer and explicit upstream attribution links in `README.md` (clarifying no affiliation with Pioneer, Spotify, Apple, YouTube/Google, or upstream reference authors).

---

## 3. Negative Constraints (Hard Rules)

- **DO NOT** commit `references/` or copy files directly out of `references/` without attribution and license compatibility checks.
- **DO NOT** commit API keys, developer tokens, personal URLs, `.env` files, proprietary Pioneer photography (`references/carozerra/assets/pioneer.png`, `references/carozerra/web/pioneer.webp`), `Smallest Pixel-7`, or third-party `.lkd` binaries in this repo or in `store` builds. Use MIT-clean vector/SVG faceplate art, an open-licensed/original pixel font, synthetic `.lkd` test fixtures, and `.env.example`; custom photo skins or personal `.lkd` files must be user-supplied at runtime.
  - Exception for local `personal` builds: `apps/desktop/local-assets/` is **gitignored** and staged automatically from `references/carozerra/` (`pioneer.webp` + the 83 `.lkd` clips) **only** during `BUILD_FLAVOR=personal` builds, preserving clean open-source hygiene in Git (`git status` must never track `references/` or `local-assets/`) while keeping `BUILD_FLAVOR=store` clean.
- **DO NOT** ship `personal-only` features (`spotify-free` web-session Pathfinder scraping, `youtube-music` hidden WebView/`yt-dlp` extraction, ad-pruning preloads) inside `BUILD_FLAVOR=store` bundles. Gate them cleanly at build/package time so `store` builds pass App Store and Google Play review.
- **DO NOT** hardcode a Spotify `Client Secret` or non-overridable global `Client ID` in source code.
- **DO NOT** render custom interactive Pioneer UI, animations, or lyrics on Apple CarPlay templates.
- **DO NOT** persist auth tokens or session cookies inside cached audio filenames or saved stream URLs on disk.
- **DO NOT** write or overwrite audio file tags before validating downloaded audio integrity and identity (follow `aurral`'s `postDownloadValidator` + `audioIntegrity` ordering).
- **DO NOT** use `FOREGROUND_SERVICE_DATA_SYNC` on Android unless an active WorkManager foreground sync worker is explicitly implemented and demonstrable for Play Store review.

---

## 4. Verification & Test Commands

> **Note:** Until Phase 1 application scaffolding is created, only the documentation/repo verification checks apply. As each workspace package/app is scaffolded, wire the exact scripts below in `package.json`.

### Planning / Repo Checks (Active Now)
```powershell
# Verify all reference paths cited in docs/REPO_ANALYSIS.md exist on disk
$proj = "."
$text = Get-Content "$proj/docs/REPO_ANALYSIS.md" -Raw
[regex]::Matches($text, 'references/[A-Za-z0-9_.\-/]+') |
  ForEach-Object { $_.Value.TrimEnd('/', '.', ',', ':', ';', ')') } |
  Sort-Object -Unique |
  ForEach-Object { if (!(Test-Path (Join-Path $proj $_))) { throw "Missing: $_" } }
```

### Target Commands (Per Workspace Package / App)
- **Root (monorepo lint, typecheck, unit tests):**
  - `pnpm -r typecheck`
  - `pnpm -r lint`
  - `pnpm -r test`
- **`packages/core` (Vitest — `.lkd` decoder, `Geometry.hit`, `QueueEngine`, Spotify rate-limiter/cache, track matcher):**
  - `pnpm --filter @carozerra/core test`
  - `pnpm --filter @carozerra/core typecheck`
- **`packages/faceplate` (Vitest + canvas/SVG snapshot tests):**
  - `pnpm --filter @carozerra/faceplate test`
- **`apps/desktop` (Castlabs Electron build, smoke render, store vs. personal bundle check):**
  - `pnpm --filter @carozerra/desktop typecheck`
  - `pnpm --filter @carozerra/desktop test`
  - `BUILD_FLAVOR=store pnpm --filter @carozerra/desktop build`
  - `BUILD_FLAVOR=personal pnpm --filter @carozerra/desktop build`
  - Smoke check: launch packaged desktop binary with `--selftest out.png` and verify non-blank pixel variance (mirroring `carozerra`'s `--selftest`).
- **`apps/mobile` (Jest + `jest-expo`, CarPlay/Android Auto config-plugin unit tests, native prebuild checks):**
  - `pnpm --filter @carozerra/mobile lint`
  - `pnpm --filter @carozerra/mobile test`
  - `pnpm --filter @carozerra/mobile test:android`
  - `BUILD_FLAVOR=store npx expo prebuild --clean` (verify `with-car-audio` & `with-background-audio` manifest/plist output and confirm no `FOREGROUND_SERVICE_DATA_SYNC` or `personal-only` modules).
- **`apps/companion` (Vitest — OpenSubsonic `1.16.1` contract tests, byte-range stream tests, `postDownloadValidator` tests):**
  - `pnpm --filter @carozerra/companion test`
  - `pnpm --filter @carozerra/companion typecheck`

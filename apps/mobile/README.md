# Carozerra Mobile (`apps/mobile`)

Phase 3B **Expo SDK 55 / React Native** mobile client for iOS and Android. It is a store-safe, bring-your-own-server (BYOS) OpenSubsonic `1.16.1` client with local file playback, portrait library navigation, an offline download queue, and a landscape dashboard that renders the shared `256 x 64` OEL faceplate with the full 18-control geometry.

> **Not included yet:** Apple CarPlay and Android Auto native modules, entitlements, and voice/browse templates are **Phase 4**. The framework-free `MobilePlaybackController` and serialized command/snapshot seam in `src/playback/controller.ts` are preserved for that work. Animated `.lkd` clips, custom controls, and the ticker belong only on the phone portrait/landscape UI, never on a driving surface.

## What Works in Phase 3B

- **Portrait tabs:** Settings/Connection, Playlists, Albums, Search, Local, and Downloads, plus a persistent Now Playing bar with previous/play/pause/next and accessible RDM state.
- **Landscape dashboard:** contain-fits `1559 x 503` (scale `min(w/1559, h/503)`, centered offsets), built-in photorealistic **2000s Silver Chrome** (default) or **Stealth Gunmetal** WebP skin, memoized brand-free **Minimal Vector (SVG)** fallback, or validated user raster skin, normalized touch inversion that rejects letterbox taps, all 18 Geometry hitboxes, and non-overlapping accessible press targets. `expo-keep-awake` is active only while the dashboard is foregrounded.
- **OEL rendering:** validated `.lkd` clips are decoded once and rendered as integer-cell SVG paths on the `256 x 64` grid at a cadence capped to 15 fps, with elapsed-time frame skipping, bounded frame caching, black HUD cutouts, and a clipped time-based pixel-font ticker. Invalid/missing clips use a generated synthetic fallback.
- **Skin import:** runtime local import of PNG/JPEG/WebP faceplate rasters, `.lkd` clips, and 1-tap `.zip` / `.carozerra-skin` packs (from a local file or user-pasted HTTPS URL), plus validated bundled assets in `BUILD_FLAVOR=personal` local builds. Built-in skins (**2000s Silver Chrome**, **Stealth Gunmetal**, **Minimal Vector (SVG)**) remain selectable at any time, and **Delete Imported Pack** removes imported pack files from `Paths.document/skins/<packId>/`.
- **Server & auth:** OpenSubsonic `1.16.1` `u/t/s` (MD5 + random salt), `apiKey`, and explicit TLS-only legacy `p=enc:`; primary HTTPS URL plus optional explicitly trusted LAN URL (`http://127.0.0.1` or private LAN IP only), with identity-checked LAN failover on timeout/unreachable errors only. Tokens and passwords stay in `expo-secure-store`; only non-secret pointers are stored in AsyncStorage.
- **Playback:** one headless `expo-audio` player (`createAudioPlayer`) owns playback, lock-screen metadata/controls, 20-second lookahead preloading, stale load/finish guards, and a single playback controller with stable queue occurrence IDs. Playback state persists across rotation; restore/resume is paused.
- **Offline:** foreground resumable downloads to opaque `.part` files under `Paths.document/saved-library/<server>`, integrity validation before atomic rename, cache lookahead under `Paths.cache/audio-cache`, and server-partition purge on logout. On iOS, the Apple-only `modules/backup-exclusion` local Expo module sets and confirms `isExcludedFromBackup`; if unavailable, saved downloads fail closed (disabled).
- **Store hygiene:** `BUILD_FLAVOR=store` (default) ships only shared `@carozerra/core/mobile` and `@carozerra/faceplate/mobile` entry points, the MIT SVG bezel, and no `local-assets`, `.lkd` fixtures, private audio, Pioneer trademarks/photos, web widget, Pathfinder scraping, `yt-dlp`, or ad-pruning code.

## Requirements

- Node.js 22.13+ (workspace tested with Node 26 and pnpm 12)
- pnpm workspace install from the repository root: `pnpm install`
- For phone preview: **Expo Go that matches SDK 55**, and the phone on the same Wi-Fi as the companion server
- For native features (iOS saved downloads/backup exclusion, reliable lock-screen/background service tests, and later CarPlay/Android Auto): a development build via `expo run:android`/`expo prebuild` or EAS. Windows can generate/build local Android projects. Generating the iOS Xcode project requires macOS/Linux or EAS; `expo prebuild` on Windows intentionally skips `ios/`.

## Quick Preview: Companion Server + Expo Go (PowerShell)

### 1. Start the companion OpenSubsonic server

In a PowerShell window at the repository root:

```powershell
$env:COMPANION_MUSIC_DIRS = "C:\Users\You\Music"
$env:COMPANION_USER = "carozerra"
$env:COMPANION_PASS = "change-me"
pnpm --filter @carozerra/companion dev
```

Note the LAN URL printed by the server, for example `http://192.168.1.20:4533`. Allow Node.js/port `4533` through Windows Firewall so your phone can reach it. If you only use a development build on an emulator/simulator, `http://127.0.0.1:4533` with `adb reverse tcp:4533 tcp:4533` or `http://10.0.2.2:4533` (Android emulator) can also work.

### 2. Start Expo for the phone

Open a second PowerShell window:

```powershell
$env:BUILD_FLAVOR = "store"
pnpm --filter @carozerra/mobile exec expo start --go
# Equivalent from apps/mobile:
# cd apps/mobile
# pnpm exec expo start --go
```

Scan the QR code with Expo Go (Android) or the Camera app (iOS). If your Wi-Fi blocks LAN discovery, add `--tunnel` (`pnpm exec expo start --go --tunnel`).

### 3. Connect inside the app

1. Open the **Settings** tab.
2. Enter the companion LAN URL, e.g. `http://192.168.1.20:4533`.
3. Enter `COMPANION_USER` / `COMPANION_PASS` (or use API key auth with `COMPANION_API_KEY`).
4. Tap **Test Connection**, then connect. Playlists, Albums, Search, and Local become available.
5. Rotate the phone to landscape to open the dashboard. Invalid/missing `.lkd` clips show the synthetic fallback animation.

### Expo Go vs. Development Build

| Capability | Expo Go (SDK 55) | Development / Release Build |
| :--- | :--- | :--- |
| SVG dashboard, skin/clip picker, basic streaming playback, rotation, portrait tabs | Yes | Yes |
| Saved offline downloads on iOS | **Disabled** (backup-exclusion module unavailable; fails closed) | Yes (local Expo module confirms `isExcludedFromBackup`) |
| Saved offline downloads on Android | Yes (foreground resumable queue) | Yes |
| Lock-screen controls / background audio persistence | Prototype only; Expo Go is **not** proof of reliable over-5-minute/two-boundary transitions | Required for real lock-screen/audio-service validation (Expo's player does not guarantee native remote next/previous or queue advance; verify on device over >5 minutes and across two boundaries) |
| Native config (`UIBackgroundModes: audio`, Android mediaPlayback service) | Not applied | Applied by prebuild/EAS |

Saved downloads require an Apple-only local Expo module (`modules/backup-exclusion`) and are intentionally disabled in iOS Expo Go. The audio adapter uses `expo-audio`; if physical-device lock-screen tests show transitions stalling under JS suspension, implement native queue/session handling behind the audio port before release.

## Environment, LAN & Store Rules

- **Build flavor:** `BUILD_FLAVOR` defaults to `store`; unknown values throw. `personal` is local-only and is rejected inside EAS (`EAS_BUILD` / `EAS_BUILD_PROFILE`). Local `personal` builds append `.personal` to the bundle ID/package and can load gitignored `apps/mobile/local-assets/index.ts` through the `mobile-skin-assets` alias. Public builds must always use `store`.
- **LAN transport:** plain `http://` is accepted only for explicit loopback or private LAN addresses (including companion URLs like `http://192.168.1.20:4533`). Public hosts require HTTPS. URLs with userinfo, query, fragment, or `/rest` are rejected. Legacy `p=enc:` is allowed only when every configured server URL is HTTPS. Configure a direct server URL. The API client rejects cross-origin redirects and discards responses with a different final origin. React Native may already have followed a redirect, and AVPlayer and native downloads handle redirects independently. Do not redirect authenticated endpoints to another origin.
- **LAN failover:** automatic fallback only uses a LAN server matching the fingerprint taken at connect time (software, extensions, music folders), and fails back to the primary within about 30 s of it recovering. Plain HTTP cannot authenticate a server, so a host that deliberately imitates yours could still receive a salted token. API keys are only sent to an HTTPS LAN address automatically. Reconnect once from Settings if the LAN server is refused.
- **Cleartext by platform:** iOS sets `NSAllowsLocalNetworking` only. Android release builds block `http://`, so use HTTPS there (debug builds allow it).
- **Credentials:** never written into cached audio filenames, saved stream URLs, source maps, or logs. Every metadata and media request resolves fresh request credentials.
- **Skins/assets:** store bundles contain only the two allowlisted Carozerra stock WebP skins (`carozerra-silver.webp`, `carozerra-gunmetal.webp`) and zero `.lkd` binaries or private audio/images; only runtime user-imported files are copied into app-owned storage. Imported skin pointers are stored in AsyncStorage and files under app storage (`Paths.document/skins/<packId>/`).
- **Native config:** `app.config.ts` enables `expo-audio` background playback with `microphonePermission: false` and `recordAudioAndroid: false`; `expo-secure-store` is plugged in; iOS adds `NSLocalNetworkUsageDescription`. Android declares `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MEDIA_PLAYBACK` and the media3 `AudioControlsService` (`foregroundServiceType="mediaPlayback"`), with no recording permission and no `FOREGROUND_SERVICE_DATA_SYNC`. Android also sets `allowBackup=false` and blocks overlay, external-storage and vibrate permissions.

## Built-In Stock Skins & Custom Skin Packs

Carozerra Mobile includes two built-in `1559 x 503` WebP skins (switchable in **Settings -> Faceplate skin & display clip** alongside **Minimal Vector (SVG)**):

**2000s Silver Chrome (Default)**

![Carozerra 2000s Silver Chrome Faceplate](../../packages/faceplate/assets/skins/carozerra-silver.webp)

**Stealth Gunmetal**

![Carozerra Stealth Gunmetal Faceplate](../../packages/faceplate/assets/skins/carozerra-gunmetal.webp)

Community creators can use the blank `1559 x 503` stencil ([carozerra-bezel-stencil.png](../../docs/images/faceplate/stencils/carozerra-bezel-stencil.png) / [carozerra-bezel-stencil.svg](../../docs/images/faceplate/stencils/carozerra-bezel-stencil.svg)) to align custom faceplate images with all 18 control hitboxes and the `256 x 64` OEL cutout.

### Skin Pack Format (`.zip` / `.carozerra-skin`)

Users can import a full faceplate + animated OEL clip set in one tap from **Settings -> Faceplate skin & display clip** via **Import Skin Pack (.zip)** or **Import Skin Pack from URL** (HTTPS-only, 25 MiB max download, cross-origin redirects and private/loopback hosts rejected).

#### Archive Layout & Limits

- **Supported entries:** optional `manifest.json`, PNG/JPEG/WebP faceplate raster (`<= 6 MiB`), and `.lkd` animation clips (`<= 8 MiB` each, `<= 1024x512`, `<= 512` frames).
- **Security & memory guards:** max `128` archive entries, max `32 MiB` total uncompressed size, zip-slip / path traversal rejection (`..`, absolute paths, drive letters, backslashes), magic-byte image validation (SVG/HTML/executables rejected), and pre-inflation `.lkd` header/dimension checks.
- **Ignored junk:** `__MACOSX/`, `.DS_Store`, `Thumbs.db`, `._*`, and `README` / `.txt` / `.md` documentation files are skipped automatically.
- **Root directory stripping:** if all entries live inside a single top-level folder (such as a repository archive), that wrapper folder is stripped automatically.

#### Optional `manifest.json`

```json
{
  "version": 1,
  "name": "Midnight Teal Pack",
  "faceplate": "faceplate.webp",
  "clips": ["clips/01-wave.lkd", "clips/02-bars.lkd"]
}
```

- `version` (optional): must be `1` when present.
- `name` (optional): display name shown in Settings.
- `faceplate` (optional): relative path to a PNG, JPEG, or WebP faceplate image (or `null` for a clip-only pack).
- `clips` (optional): ordered list of relative `.lkd` clip paths.
- **Auto-detection without `manifest.json`:** if no `manifest.json` is included, Carozerra validates all raster images and `.lkd` files in the archive, selects the primary faceplate image (preferring `faceplate.*`, `skin.*`, `bezel.*`, or `background.*`), and loads all `.lkd` clips in sorted path order.

## Development, Verification & Store Scans

The default native dependency graph excludes the Expo development client, launcher and menu. The EAS `development` profile enables them in its build checkout. The store scanner checks both native autolinking graphs and limits each platform's bundles to 1,600,000 bytes. Without `ios/` it checks Expo's evaluated iOS plugin output and warns that the generated plist still needs verification on macOS/EAS.

Server lookahead uses the verified cache on confirmed unmetered Wi-Fi only. The 500 MiB limit covers completed lookahead files across servers. Saved downloads are separate. Cache keys include bitrate and format. Logout retains explicitly saved audio, cancels lookahead and reports keychain or pointer deletion failures. New credentials use `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`.

From the repository root:

```powershell
pnpm -r typecheck
pnpm -r lint
pnpm -r test -- --reporter=dot
pnpm run bench:phase3b
```

The separate benchmark uses a seeded fake player and clock, real queue/persistence code with an instrumented AsyncStorage substitute, and synthetic looping `.lkd` clips. The 10-second write count excludes queue setup and shuffle commands. Frame times cover JS layer retrieval/build; path sizes are UTF-8 KiB. The companion uses a temporary on-disk SQLite database and WAV on loopback, warms the connection pool, then times 20 concurrent 64 KiB ranges and 20 searches. RSS includes the HTTP client. Run on an idle machine for representative timings. Native drawing, thermals, and real keychain/background behavior still require device testing.

From `apps/mobile`:

```powershell
pnpm typecheck
pnpm lint
pnpm test -- --reporter=dot

# Android/JavaScript behavior check (Vitest stays Node-only with fake ports)
pnpm test:android

# Audit exports with embedded source maps (both platforms)
$env:BUILD_FLAVOR = "store"
if (Test-Path dist) { Remove-Item -Recurse -Force dist }
pnpm exec expo export --platform android --clear --source-maps --output-dir dist/android
pnpm exec expo export --platform ios --clear --source-maps --output-dir dist/ios
node scripts/check-store.cjs dist

# Independent map-free release check under .expo/store-release. Expo SDK 55's
# default map-free export keeps debug information; this uses hermesc -O -g0.
node scripts/export-release.cjs

# Generate Android native project locally (iOS skipped on Windows)
$env:BUILD_FLAVOR = "store"
pnpm exec expo prebuild --clean --no-install
```

`scripts/check-store.cjs [dist] [--release] [--app-dir <path>]` audits emitted JS/Hermes bundles, embedded source maps (`sources`, `sourcesContent`), asset inventory, and generated native config. It fails on missing maps, Node built-in imports in reachable shared sources, Node `fflate` entries, web widget reachability, personal paths/assets, private media, Pioneer branding, Pathfinder, `yt-dlp`, ad-pruning strings, missing iOS `UIBackgroundModes: audio`, microphone usage, missing `NSAllowsLocalNetworking`, `NSAllowsArbitraryLoads`, risky Android permissions or backups, bundles outside `dist/android` and `dist/ios`, missing Android media playback service/foreground permissions, recording permissions, or `FOREGROUND_SERVICE_DATA_SYNC`. Audit maps are **never shipped**: run the release check with `node scripts/check-store.cjs dist --release` on a final production export made **without** `--source-maps`.

## Project Layout

```text
App.tsx                       # safe-area shell + portrait/landscape branch
app.config.ts                 # store/personal Expo config, plugins, LAN description
metro.config.js               # shared package watch roots + .js->.ts resolver + flavor alias
modules/backup-exclusion/     # Apple-only local Expo module (isExcludedFromBackup)
src/server/                   # profile/normalization, secure persistence, OpenSubsonic client
src/library/                  # unified catalog browsing + local audio files
src/offline/                  # resumable queue + validated saved/cache files
src/playback/                 # framework-free controller, queue adapter, expo-audio, runtime
src/dashboard/                # pure layout/touch/actions, OEL frame cache/scheduler, SVG views
src/screens/                  # portrait tabs, now-playing bar, dashboard shell
src/skins/                    # validated raster/.lkd importer and bundled asset alias
scripts/check-store.cjs       # store bundle/native compliance scanner
tests/                        # Node Vitest suites (fake ports; synthetic .lkd fixtures)
```

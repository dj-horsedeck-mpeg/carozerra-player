# Carozerra Player — Cross-Platform Architecture Plan

## 1. Chosen Architecture & Decisions

Based on the repository analysis in [REPO_ANALYSIS.md](./REPO_ANALYSIS.md) and architectural decisions finalized during planning:

1. **Stack:** **Shared TypeScript Core + Castlabs Electron Desktop + Expo / React Native (`react-native-nitro-player`) Mobile/CarPlay** (`pnpm` workspace monorepo).
   - Reuses Soranix's Castlabs Electron (`wvcus` Widevine) + hidden-window IPC patterns on Desktop and `aurral-pocket`'s `react-native-nitro-player` CarPlay / Android Auto / background-audio architecture on Mobile.
2. **Distribution & Compliance:** **Dual-mode build flavors (`BUILD_FLAVOR=store` vs. `BUILD_FLAVOR=personal`)**.
   - `store` builds include only App Store / Google Play compliant providers, APIs, and MIT-clean vector/SVG faceplate assets.
   - `personal` builds (GitHub Releases, TestFlight/AltStore, direct APK) enable Desktop/sideload adapters (Spotify Free web-session, YouTube Music bridge, optional `yt-dlp`/`ffmpeg` downloads, and user-supplied faceplate skins).
3. **Companion Server:** **Optional Aurral-style Companion Server (`apps/companion`)**.
   - Standalone mode works out of the box on Desktop (all sources) and Mobile (local files, Subsonic servers, Apple MusicKit, Spotify Premium).
   - Pairing with the optional self-hosted Hono/SQLite companion server unlocks unified OpenSubsonic streaming, server-verified local libraries, and server-side Spotify Free / YouTube Music stream resolution for iOS and Apple CarPlay.

---

## 2. Monorepo Workspace Layout

```text
carozerra-player/
├── AGENTS.md
├── .gitignore                  # ignores references/, dist/, build/, .env
├── package.json                # pnpm workspace root + BUILD_FLAVOR scripts
├── pnpm-workspace.yaml
├── docs/
│   ├── REPO_ANALYSIS.md
│   └── ARCHITECTURE_PLAN.md
├── packages/
│   ├── core/                   # Pure TypeScript: providers, queue, .lkd decoder, rate-limiter, matcher
│   │   ├── src/
│   │   │   ├── lkd/            # zLKD parser -> 256x64 RGBA frames + OEL HUD overlay model
│   │   │   ├── faceplate/      # 17-control normalized DEH-P7600MP geometry & input router
│   │   │   ├── providers/      # MusicSourceProvider interface + capability flags + compliance tags
│   │   │   ├── spotify/        # PKCE client, Soranix-style reqSlot/BUDGET/keyPause, LRU cache
│   │   │   ├── matching/       # Track-matching scorer (title/artist/duration/version tags)
│   │   │   └── queue/          # Multi-source QueueEngine + lookahead pre-warmer
│   └── faceplate/              # MIT-clean vector/SVG Pioneer-style faceplate + OEL phosphor renderer
│       ├── src/
│       │   ├── svg/            # Vector DEH-P7600MP-inspired faceplate + bitmap/pixel font
│       │   ├── oel/            # WebGL/Canvas2D/Skia bloom + scanlines + 256x64 HUD compositor
│       │   └── skins/          # Optional user-supplied skin loader (e.g., custom PNG/SVG + geometry JSON)
├── apps/
│   ├── desktop/                # Castlabs Electron (Windows, macOS, Linux)
│   │   ├── main/               # Local HTTP byte-range server, zero-dep tagger, SMTC/MPRIS, hidden windows
│   │   └── renderer/           # Frameless faceplate window + toggleable library/playlist drawer
│   ├── mobile/                 # Expo / React Native + react-native-nitro-player (iOS, Android, CarPlay, Android Auto)
│   │   ├── plugins/            # with-car-audio.js, with-background-audio.js
│   │   ├── app/                # Portrait library/playlist views + Landscape dashboard faceplate
│   │   ├── car/                # CarPlay template builder + Android Auto MediaBrowserService bridge
│   │   └── offline/            # Lookahead audio prefetch cache + scoped offline library
│   └── companion/              # Optional Hono + SQLite server (OpenSubsonic 1.16.1 + stream resolver)
│       ├── routes/             # /rest/* (Subsonic), /library/stream/*, /playlists/*, /auth/*
│       └── services/           # Spotify importer, ffmpeg/music-metadata validator, YTM/yt-dlp resolver
└── references/                 # Cloned reference repos (gitignored)
```

---

## 3. Core Abstractions

### 3.1 `MusicSourceProvider` Interface (`packages/core/src/providers/`)

Every source implements a single decoupled contract so the Pioneer faceplate, library drawer, and CarPlay/Android Auto tree never branch on source-specific internals:

```ts
export type SourceId =
  | "local"
  | "subsonic"
  | "spotify-premium"
  | "spotify-free"
  | "apple-music"
  | "youtube-music";

export type BuildCompliance = "store-safe" | "personal-only";

export interface ProviderCapabilities {
  compliance: BuildCompliance;
  canBrowsePlaylists: boolean;
  canEditPlaylists: boolean;
  canSearch: boolean;
  canStreamDirect: boolean;     // Direct audio URL / file path
  canRemoteControl: boolean;    // Spotify Connect / remote session
  supportsOfflineCache: boolean;
}

export interface UnifiedTrack {
  id: string;                   // Namespaced URI: file:..., nd:..., sp:..., am:..., ytm:...
  source: SourceId;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  artworkUrl?: string | null;
  isrc?: string | null;
  playable: boolean;
  playbackRef: Record<string, unknown>;
}

export interface MusicSourceProvider {
  readonly id: SourceId;
  readonly capabilities: ProviderCapabilities;

  // Auth lifecycle
  getAuthState(): Promise<AuthState>;
  signIn(params?: AuthParams): Promise<AuthState>;
  signOut(): Promise<void>;

  // Library & Playlists
  listPlaylists(cursor?: string): Promise<PagedResult<UnifiedPlaylist>>;
  getPlaylistTracks(playlistId: string, cursor?: string): Promise<PagedResult<UnifiedTrack>>;
  search(query: string, types?: SearchType[], cursor?: string): Promise<SearchResults>;

  // Playback & Metadata Resolution
  resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback>;
  getLyrics?(track: UnifiedTrack): Promise<LyricsPayload | null>;
}
```

`ResolvedPlayback` returns a discriminated union:
- `{ kind: "stream-url", url: string, headers?: Record<string, string>, hls?: boolean }` (Local HTTP, Subsonic/Companion, YT audio stream)
- `{ kind: "sdk-uri", sdk: "spotify-eme" | "spotify-connect" | "apple-musickit", uri: string }`
- `{ kind: "webview-bridge", bridgeId: "ytm", videoId: string }` (`personal` desktop mode)

### 3.2 Mixed-Source `QueueEngine` (No Reload Handoff)

Instead of Soranix's `location.reload()` service switching (`mixHandoff`), `QueueEngine` maintains a pool of lightweight `PlaybackAdapter` instances (`html-audio`, `spotify-web-playback`, `spotify-connect`, `musickit-js`, `ytm-bridge`, `nitro-player`):
1. Tracks from any source (`local`, `subsonic`, `spotify-*`, `apple-music`, `youtube-music`) live in one ordered queue.
2. **20 seconds before track end**, `QueueEngine` inspects `queue[currentIndex + 1]` and calls `adapter.prepare(nextTrack)` (pre-resolves stream URL, fetches YTM match via `matching/`, or cues next track silently).
3. On track end (or skip), `QueueEngine` pauses/stops the outgoing adapter and starts the incoming adapter in-place—preserving Pioneer OEL state, `.lkd` animation loop, and UI state with zero window reload.

### 3.3 Spotify Rate-Limit & Caching Engine (`packages/core/src/spotify/`)

Directly carries over Soranix's defensive patterns:
- **Concurrency & Spacing:** Interactive requests max 3 concurrent (`110 ms` min gap); bulk playlist pagination max 1 concurrent (`350 ms` min gap).
- **Rolling 30-Minute Endpoint Budgets:** Tracks calls per normalized endpoint key (`/me/playlists`, `/playlists/x/items`, `/artists/x/albums`, `/artists/x`) in persistent storage. When budget is reached, serves stale cache or falls back to Search.
- **Persistent `429` Cooldowns:** Parses `Retry-After` and `QUOTA_EXCEEDED` bodies; short waits pause the queue globally, while waits `> 60 s` lock only that endpoint kind across restarts.
- **LRU Metadata Cache:** 400+ entry response cache with tiered TTLs (search/top lists: 24h; playlist tracks: 2–15m with manual refresh; album tracklists: 90d).
- **BYOCID First:** Official Spotify Web API mode defaults to user-supplied `client_id` via OAuth 2.0 PKCE (`http://127.0.0.1:<port>/callback` on Desktop, custom URL scheme / HTTPS link on Mobile) so any user with Premium avoids a shared 5-user Personal-tier cap.

### 3.4 `.lkd` Decoder, OEL Renderer & Asset Licensing (`packages/core` + `packages/faceplate`)

- **Decoder:** Pure TypeScript `.lkd` parser (`zLKD` header → `DecompressionStream('gzip')` / `pako` / Node `zlib` → 512-byte TAR member → 24-bit bottom-up BGR BMP → `256 × 64` RGBA frame buffers).
- **OEL Shader/Compositor:** Renders crisp nearest-neighbor `256 × 64` pixels + 1/3-scale screen-blended bloom + scanlines + pixel-aligned HUD overlays (`CLOCK`, scrolling `TEXT` showing `Artist - Title`, `SOURCE` badge, `EQ-EX` / `LOUD` indicators, 10-band L/R level meters from Web Audio `AnalyserNode` on Desktop or native audio metering on Mobile).
- **Geometry:** Unified 18-control normalized DEH-P7600MP table adopted from `carozerra`'s `Geometry.kt` (`1559 × 503` coordinate space, corrected `0.3200` screen X-origin, plus the `RDM` Fisher-Yates shuffle/random-jump button at `0.746, 0.807`).
- **Licensing Cleanliness:** `carozerra`'s `assets/pioneer.png` and `Smallest Pixel-7` font are excluded from the repository. `packages/faceplate` ships an original MIT-licensed vector/SVG Pioneer-inspired faceplate + an original open-source `4×5` pixel bitmap font (e.g., SIL OFL or custom CC0 glyph map), while `personal` builds allow importing user-supplied faceplate skins.

### 3.5 Apple CarPlay & Android Auto Strategy (`apps/mobile/car/`)

- **Strict Apple CarPlay Compliance:**
  - Apple forbids custom interactive views, Pioneer faceplate graphics, `.lkd` animations, or scrolling lyrics on the CarPlay screen.
  - CarPlay uses **only** Apple's `CPTabBarTemplate` (`Library`, `Playlists`, `Sources`, `Queue`), `CPListTemplate` (lazy-loaded via `CarPlayHelper.setTemplateLoader`, capped at `500` rows with `A–Z`/`#` letter bucketing from `aurral-pocket`'s `car-library.ts`), and `CPNowPlayingTemplate` (system metadata, artwork, shuffle/repeat buttons).
  - **Where the Pioneer Faceplate lives on Mobile:**
    - **Portrait Phone Mode:** Standard responsive library, multi-source playlist manager, and search.
    - **Landscape Dashboard Mount Mode:** Rotating the phone to landscape (or tapping "Dashboard Mode") switches to the full interactive Pioneer DEH-P7600MP OEL faceplate with `expo-keep-awake`, touch knobs/buttons, and `.lkd` animations—ideal for phone mounts in cars without CarPlay or on desks.
- **Android Auto & Android Head Units:**
  - **Android Auto:** `AndroidAutoMediaLibraryHelper` + `MediaBrowserService` (`with-car-audio.js`) exposes the same `CarList` tree, voice search, and playback resumption.
  - **Android Aftermarket Head Units:** Runs the Mobile app directly in locked landscape fullscreen (`FLAG_KEEP_SCREEN_ON`) showing the full interactive Pioneer faceplate.

---

## 4. Cross-Platform Feasibility Matrix (All 4 Sources × All 4 Targets)

| Music Source | Desktop (Windows / macOS / Linux) | iOS (Standalone vs. + Companion) | Android (Phone & Head Unit) | Apple CarPlay (iOS Connected) |
| :--- | :--- | :--- | :--- | :--- |
| **1. Local Files & Subsonic / Aurral** | **Full Support (`store-safe`)**<br>Direct folder + iTunes/Apple Music auto-detect + `iTunes Music Library.xml` import + zero-dep `.m4a`/`.mp3`/`.flac`/`.wav`/`.aiff` tagger + FairPlay `.m4p` DRM skipping + `127.0.0.1` byte-range HTTP stream + OpenSubsonic/Aurral REST streaming. | **Full Support (`store-safe`)**<br>Synced iTunes/Music libraries via `MPMediaLibrary` (`MediaPlayer`) + iOS Files picker (`UIDocumentPicker`) + OpenSubsonic/Aurral HTTP streaming with `expo-file-system` lookahead cache (`audio-cache.ts`). | **Full Support (`store-safe`)**<br>Copied iTunes folders & local audio via Android `MediaStore` / SAF folder access + OpenSubsonic/Aurral streaming + `DownloadManager` offline saves via `react-native-nitro-player`. | **Full Support (`store-safe`)**<br>All local, synced iTunes (`MPMediaLibrary`), & Subsonic/Aurral playlists browse via `CPListTemplate` (500-row letter buckets) and play through `CPNowPlayingTemplate`. |
| **2a. Spotify (Premium)** | **Full Support (`store-safe` with BYOCID)**<br>OAuth PKCE + Castlabs Electron Widevine Web Playback SDK (`spotify-player.js`) + Spotify Connect remote control (`PUT /me/player/play`) for phone/other devices. | **Partial / Hybrid (`store-safe`)**<br>Browse playlists via PKCE Web API (BYOCID). Audio plays either via **Spotify Connect remote** (requires Spotify iOS app alive) or via **Spotify iOS App Remote SDK** (`com.spotify.android.appremote` equivalent on iOS; cannot route into `CPNowPlayingTemplate` owned by our app). | **Partial / Hybrid (`store-safe`)**<br>Browse playlists via PKCE Web API (BYOCID). Audio plays via **Spotify Connect** or **Spotify Android App Remote SDK** controlling the installed Spotify app. | **Limited (`store-safe`)**<br>Can trigger **Spotify Connect** / App Remote from phone, but CarPlay audio session is handed to the official Spotify app—cannot stream Spotify DRM natively inside Carozerra's own CarPlay `CPNowPlayingTemplate`. |
| **2b. Spotify (Free)** | **Full Support (`personal-only`)**<br>Hidden `open.spotify.com` session (`spw-preload` Pathfinder queries) + YouTube Music metadata matcher (`matching/`) + 30d match cache. | **Standalone:** Metadata browse only (if web session) — **No background audio.**<br>**With Companion (`personal-only`):** Companion resolves Spotify playlists → Subsonic/HTTP stream on-the-fly → **Full playback & offline cache.** | **Standalone (`personal-only`):** Possible via hidden WebView/session + YTM audio match, though fragile in background.<br>**With Companion (`personal-only`):** Clean native `NitroPlayer` HTTP streaming. | **Standalone:** Not possible.<br>**With Companion (`personal-only`):** **Full Support** — Companion exposes Spotify Free playlists as Subsonic/HTTP streams playable inside Carozerra's CarPlay templates. |
| **3. Apple Music** | **Full Support (`store-safe`)**<br>Apple **MusicKit JS v3** inside Castlabs Electron (`Developer Token` + `Music User Token`). Note: Linux Widevine/FairPlay playback in MusicKit JS can be brittle; fallback to preview/AirPlay or Windows/macOS primary support. | **Full Support (`store-safe`)**<br>Native **MusicKit (`ApplicationMusicPlayer` / `MusicCatalog` API)** via Expo Swift module. Plays full Apple Music playlists natively with system FairPlay DRM. | **Supported (`store-safe`)**<br>Apple MusicKit Android SDK (or MusicKit REST API + Apple Music Android playback) requires an Apple Developer subscription for MusicKit tokens. | **Partial (`store-safe`)**<br>Apple MusicKit plays via iOS `ApplicationMusicPlayer` / `SystemMusicPlayer`; CarPlay templates can browse Apple MusicKit library, though Apple prefers Apple Music's own CarPlay app for system player handoff. |
| **4. YouTube Music** | **Full Support (`personal-only`)**<br>Hidden Electron `music.youtube.com` window (`ytm-bridge` InnerTube API + `ytm-preload` ad-pruning) or `yt-dlp` stream extraction (`downloads.js`). | **Standalone:** **Not App Store compliant** & hidden WebViews suspend in background/lock-screen.<br>**With Companion (`personal-only`):** Companion imports/searches YTM & serves HTTP audio streams → **Full playback.** | **Standalone (`personal-only`):** InnerTube / NewPipe-style audio stream extraction into `NitroPlayer` (not Play Store compliant).<br>**With Companion:** Clean HTTP streaming. | **Standalone:** Not possible.<br>**With Companion (`personal-only`):** **Full Support** — Companion streams resolved YTM playlists via HTTP to `react-native-nitro-player` → plays natively in CarPlay. |

### Key Takeaway from the Matrix
- **App Store / Play Store `store` build** excels at **Local Files + Subsonic/Aurral Companion + Apple MusicKit (iOS) + Spotify Premium BYOCID remote/playlists**.
- Adding the **optional `apps/companion` server** solves the hardest mobile bottleneck cleanly: iOS and Apple CarPlay cannot run hidden Chromium/Electron windows or `yt-dlp`, so offloading Spotify Free & YouTube Music stream resolution to the user's own companion server lets `apps/mobile` stream everything uniformly through `react-native-nitro-player` and `CPNowPlayingTemplate`.

---

## 5. Phased Implementation Milestones

### Phase 1: MVP Core & Desktop (Local + Subsonic + Pioneer OEL Faceplate)
- **Deliverables:**
  - Initialize `pnpm` monorepo (`packages/core`, `packages/faceplate`, `apps/desktop`).
  - Port `.lkd` decoder (`decode.py` / `LkdDecoder.kt` → TypeScript) and unit test against sample `.lkd` header/BMP fixtures.
  - Build MIT-clean SVG vector Pioneer faceplate + `256 × 64` OEL phosphor bloom/scanline renderer + 17-control normalized hitbox router (`Geometry.kt` coordinates).
  - Build Castlabs Electron desktop shell (`apps/desktop`): frameless transparent faceplate mode + expandable library/playlist drawer.
  - Implement `LocalFileProvider` (local HTTP byte-range server + zero-dep ID3/FLAC/M4A/OGG/WAV tagger) and `SubsonicProvider` (OpenSubsonic `1.16.1`).
  - Wire OS media controls (Windows SMTC / Linux MPRIS2 / `navigator.mediaSession`) and Web Audio `AnalyserNode` for real-time 10-band OEL level meters.
- **Exit Criteria:** Frameless Pioneer desktop app plays local & Subsonic playlists across Windows/macOS/Linux with working OEL animations, glowing HUD text, volume knob, and keyboard/mouse controls.

### Phase 2: Desktop Streaming Providers & Mixed-Source Queue
- **Deliverables:**
  - Implement `QueueEngine` with 20s lookahead preparation and zero-reload adapter handoffs.
  - Implement `SpotifyPremiumProvider` (PKCE BYOCID, `reqSlot`/`BUDGET`/`keyPause` rate-limiter, 400-entry LRU cache, Castlabs Widevine Web Playback SDK, Spotify Connect remote control for phones).
  - Implement `AppleMusicProvider` (MusicKit JS v3 adapter with developer token config).
  - Behind `BUILD_FLAVOR=personal`: implement `SpotifyFreeProvider` (Pathfinder web session + YTM track matcher from `import-dl.js`) and `YouTubeMusicProvider` (`ytm-bridge` + `ytm-preload`).
- **Exit Criteria:** A single mixed playlist containing Local, Subsonic, Spotify, Apple Music, and YT Music tracks plays seamlessly end-to-end on Desktop without page reloads or Spotify `429` lockouts.

### Phase 3: Mobile App (iOS & Android) + Optional Companion Server
- **Deliverables:**
  - Scaffold `apps/mobile` (Expo + `react-native-nitro-player` + `with-background-audio.js`).
  - Read synced local iTunes/Apple Music libraries on iOS via `MPMediaLibrary` (`MediaPlayer` framework) + iOS Files picker (`UIDocumentPicker`), and copied iTunes folders on Android via `MediaStore` / SAF.
  - Implement Portrait UI (multi-source library, playlists, search, settings, BYOCID auth via `expo-web-browser` + `expo-crypto` PKCE).
  - Implement Landscape Dashboard Mode (interactive Pioneer faceplate + `.lkd` renderer + `expo-keep-awake`).
  - Port `aurral-pocket`'s lookahead `audio-cache.ts` and server-scoped `saved-library.ts` offline downloader.
  - Scaffold `apps/companion` (Hono + SQLite): OpenSubsonic `1.16.1` server, `/library/stream` byte-range endpoint, `ffmpeg`/`music-metadata` verification, and `personal`-flagged Spotify Free / YTM playlist & stream resolver.
- **Exit Criteria:** iOS and Android apps play local files and companion streams in background/lock-screen, cache tracks offline, and switch smoothly between Portrait Library and Landscape Pioneer Faceplate modes.

### Phase 4: Apple CarPlay, Android Auto & Head-Unit Fullscreen
- **Deliverables:**
  - Add `with-car-audio.js` Expo config plugin (`CPTemplateApplicationScene`, `com.apple.developer.carplay-audio`, Android `MediaBrowserService` + `automotive_app_desc.xml`).
  - Implement `car-library.ts` and `car-screens.ts` driving `CarPlayHelper` (`CPTabBarTemplate`, `CPListTemplate` with `500`-row A–Z/# bucketing, `CPNowPlayingTemplate`) and `AndroidAutoMediaLibraryHelper` (list/grid, voice search, playback resumption).
  - Add Android aftermarket head-unit fullscreen mode (immersive bars, brightness blackout on volume press, long-press exit).
- **Exit Criteria:** Verified CarPlay browsing + Now Playing on iOS Simulator / CarPlay-entitled device and Android Auto browsing on Desktop Head Unit (DHU) emulator.

### Phase 5: Custom Skins, Lyrics & Dual-Flavor Release CI
- **Deliverables:**
  - Add `.lrc` sidecar + embedded tag + LRCLIB synced lyrics scrolled onto the OEL `TEXT` line and drawer.
  - Add user-supplied skin loader (custom faceplate image + JSON geometry overrides matching `Geometry.kt`).
  - Configure GitHub Actions CI building both `BUILD_FLAVOR=store` and `BUILD_FLAVOR=personal` artifacts (Electron `.exe`/`.dmg`/`.AppImage`/`.deb`, EAS iOS/Android builds, companion Docker image).

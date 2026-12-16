# Reference Repository Analysis

This document summarizes the exact modules, authentication flows, playback mechanisms, rate-limit strategies, and platform constraints observed across the four reference repositories cloned under `./references/`.

---

## 1. `carozerra` (`references/carozerra/`)

**Role in our design:** Pioneer DEH-P7600MP OEL faceplate UI, `.lkd` binary animation decoder, phosphor bloom/scanline renderer, normalized button geometry, and Android dashboard/head-unit interaction model.

### 1.1 `.lkd` Binary Format & Decoder
- **Spec & implementations:**
  - Python CLI/library: `references/carozerra/decode.py` (`decode_lkd`)
  - Browser JS: `references/carozerra/web/player.js` (`decodeLKD`, `bmpToCanvas`)
  - Android Kotlin: `references/carozerra/android/app/src/main/java/io/github/youxufkhan/carozerra/LkdDecoder.kt` (`LkdDecoder.decode`)
- **Binary layout:**
  - `0x00..0x03`: `"zLKD"` magic (`7A 4C 4B 44`)
  - `0x04..0x13`: 4 little-endian `uint32` fields (`version`, `f1`, `f2`, `frame_count`, typically `60`)
  - `0x14..EOF`: `gzip` stream → single-member `tar` archive (512-byte header with octal size at offset `124`) → 24-bit BGR Windows BMP (`256 × 3840`, bottom-up, 4-byte row stride `(w * 3 + 3) & ~3`), sliced vertically into `frame_count` frames of `256 × 64` pixels.
- **Asset inventory:** 83 `.lkd` clips in `references/carozerra/assets/clips/` (Movies, Backgrounds, Stills, Level Meters, and Color).

### 1.2 OEL Phosphor Glow, Scanlines & Overlays
- **Desktop (`references/carozerra/carozerra.py`, `_draw_screen`):** Draws crisp nearest-neighbor `256 × 64` frame (`SmoothPixmapTransform=False`), then downscales by `1/3` and upscales smoothly with `CompositionMode_Screen` at opacities `0.85` and `0.5` for bloom, followed by horizontal 1px dark scanline bands (`QColor(0, 0, 0, 70)`) spaced at `max(2.0, rect.height() / 64.0)`.
- **Batch export (`references/carozerra/decode.py`, `apply_glow`):** Nearest-neighbor upscale → Gaussian blur (`max(1.5, scale * 0.9)`) brightened `1.35x` and screen-blended → every `scale`-th row darkened to `0.55x`.
- **Android OEL HUD (`references/carozerra/android/app/src/main/java/io/github/youxufkhan/carozerra/Overlays.kt`, `OelOverlays`):** Composites `CLOCK` (`%d:%02d`), clip metadata, `METERS` (10-segment L/R peak-hold bars), `INDICATORS` (`LOUD`, `EQ-EX`), and a scrolling `TEXT_LINE` directly in `256 × 64` OEL coordinates using the `Smallest Pixel-7` pixel font on black cutouts (`#12E0FF` cyan).

### 1.3 Faceplate Geometry & Controls
- **Cropped faceplate dimensions:** `BASE_W = 1559`, `BASE_H = 503` (cropped from `1600 × 893` at `(22, 204)` in `carozerra.py`'s `FACE_BBOX` and `FaceplateView.kt`).
- **Desktop vs. Android mapping gap:**
  - `references/carozerra/carozerra.py` (`G` dict, `_hit`) wires only 5 controls: left volume knob (Linux `wpctl`/`pactl`; returns fixed `50` on Windows), right nav knob (4-quadrant click for prev/next clip and `fps` ±2), Presets `1–6`, `FUNC` (glow), and `ESC` (quit).
  - `references/carozerra/android/app/src/main/java/io/github/youxufkhan/carozerra/Geometry.kt` (`Geometry.hit`) measures all **17** DEH-P7600MP controls in the same normalized `1559 × 503` space and corrects the OEL screen rect (`0.3200` left vs. `0.2250` in `carozerra.py`, which overlapped `TEXT` and `DISPLAY`). `references/carozerra/ROADMAP.md` notes back-porting these hitboxes to desktop.
- **Android head-unit audio/transport (`references/carozerra/android/app/src/main/java/io/github/youxufkhan/carozerra/AudioBridge.kt` & `MainActivity.kt`):**
  - Transport (`playPause`, `nextTrack`, `previousTrack`) is **write-only** via `AudioManager.dispatchMediaKeyEvent` (`KEYCODE_MEDIA_*`)—intentionally avoiding `NotificationListenerService`/`MediaController`, so no track metadata or playlist browsing exists.
  - Volume reads/writes `AudioManager.STREAM_MUSIC`; `VOLUME` press toggles `blackout` (`screenBrightness = 0.01f`).
  - `LevelSource` uses legacy `Visualizer(0)` gated by `RECORD_AUDIO` and auto-disables (`NO SIGNAL`) if the waveform stays flat for 3 seconds while `isMusicActive` is true (common on Android 16 / offloaded audio).
- **Licensing constraint (`references/carozerra/LICENSE` & `README.md`):** Code is MIT-licensed, but `assets/pioneer.png`, `reference/`, and `Smallest Pixel-7` (`android/licenses/smallest-pixel-7.txt`) are **not** covered by MIT. Production distribution requires either clean SVG/CSS/vector faceplate recreation or user-supplied skins.

---

## 2. `Soranix` (`references/Soranix/`)

**Role in our design:** Multi-backend Electron desktop player (`electron: github:castlabs/electron-releases#v45.2.1+wvcus` for Widevine CDM support in `references/Soranix/package.json`) demonstrating Spotify Premium, Spotify Free, YouTube Music, SoundCloud, Local files, Navidrome, mixed-source queues, and aggressive Spotify rate-limit protection.

### 2.1 Multi-Backend Playback & Queue Mixing Architecture
- **Service dispatch (`references/Soranix/ytm.js`, `svcOfRow`, `switchService`):** Tracks carry URI prefixes (`spotify:track:...` → `sp`, `ytm:<videoId>` → `yt`, `sc:...` → `sc`, `file:<id>` → `lf`, `nd:<id>` → `nd`).
- **Unified player contract:** Every backend exposes the same player interface (`connect`, `togglePlay`, `pause`, `resume`, `seek`, `setVolume`, `getVolume`, `nextTrack`, `previousTrack`, `getCurrentState`) assigned to `S.player`.
- **Mixed-service playlists (`references/Soranix/app.js`, `mixHandoff`, `mixResume`, lines 759–800):**
  - Pre-warms the next service's hidden Electron window (`webCall(to, 'hello')` + `cue`) 20 seconds before the current track ends, and hands off 900 ms before track end via `mixHandoff(i)`.
  - **Caveat for our architecture:** Soranix reloads the renderer (`location.reload()`) on service handoff because it ties global theme/window state to `YT.svc` and Spotify Web Playback SDK initialization. Our clean `MusicSourceProvider` design should avoid page reloads by keeping independent audio/remote player adapters behind a unified queue coordinator.

### 2.2 Spotify Rate-Limit Avoidance, Caching & Dual Auth (`app.js`, `spw-preload.js`, `spf.js`)
- **Request queue & spacing (`references/Soranix/app.js`, lines 116–218):**
  - `reqSlot(bulk)`: caps concurrency at `3` for interactive calls (110 ms min gap) and `1` for bulk operations (350 ms min gap).
  - `BUDGET` per 30-minute rolling window (persisted in `localStorage` under `reqHist`): e.g. `/artists/x/albums: 20`, `/artists/x: 30`, `/me/playlists: 6`, `/playlists/x/items: 60`. When over budget or rate-limited (`429`), falls back to Search (`viaSearch()`) or enforces per-endpoint-kind cooldown (`REQ.keyPause` persisted in `reqPause`, honoring `Retry-After` or `QUOTA_EXCEEDED`).
  - `saveAnswer` (lines 6828–6838): LRU cache in IndexedDB (`DB`) of up to 400 GET responses with long TTLs (1 day for search/top lists, 90 days for albums).
- **Spotify Premium (`references/Soranix/app.js`, lines 90–104, 220–235):**
  - PKCE OAuth (`authorization_code` + `code_verifier`, user-supplied `clientId`) + Spotify Web Playback SDK (`https://sdk.scdn.co/spotify-player.js`) running inside Castlabs Electron (Widevine DRM enabled).
  - Heavy read endpoints (`SPW_PATHS`: playlists, artist/album details, search) are optionally routed through `spwRoute` (`app.js` lines 6722–6826) into a hidden `open.spotify.com` Electron `BrowserWindow` (`references/Soranix/spw-preload.js`) so they don't consume the Developer Client ID's Web API quota.
- **Spotify Free (`references/Soranix/spf.js` + `spw-preload.js`):**
  - **Auth & Metadata (`spw-preload.js`):** Injects hooks into `window.fetch` and `XMLHttpRequest` on `open.spotify.com` to capture in-memory `authorization` + `client-token` headers and extract GraphQL `persistedQuery` `sha256Hash` IDs from Spotify's web-player JS chunks. `spfApi` (`spf.js` lines 145–474) maps `/me`, `/me/playlists`, `/me/tracks`, `/playlists/{id}/items`, and playlist mutations to Pathfinder queries/mutations and `spclient.wg.spotify.com`.
  - **Audio Resolution (`spf.js` lines 476–694 + `import-dl.js` lines 72–129):** Playback endpoints are intercepted locally by `spfPlayer`. Each Spotify track is matched on YouTube Music via `idlFind(want)` (scoring normalized title, first artist, duration delta, version tags like `live`/`remix`/`slowed`, and `MUSIC_VIDEO_TYPE_ATV` preference; 30-day DB cache + permanent user override `SPF.picks`). Audio plays via the hidden YouTube Music window (`window.desktop.ytm('load', [match.videoId, 0])`).
- **Windows OS Media integration (`references/Soranix/app.js`, `osMedia`, `silentTrack`, lines 6845–6895):** Plays a 1-second looping silent WAV (`volume = 0.01`) alongside third-party/iframe audio so `navigator.mediaSession` publishes metadata and handles OS media keys.

### 2.3 YouTube Music Backend (`ytm.js`, `ytm-bridge.js`, `ytm-preload.js`)
- **Hidden `BrowserWindow` (`references/Soranix/main.js`, lines 886–944):** `persist:ytm` Electron session loading `https://music.youtube.com/`.
- **Anti-detection & Ad pruning (`references/Soranix/ytm-preload.js`):** Spoofs `navigator.userAgentData` Chrome brands and `window.chrome` properties so Google login succeeds; periodically updates `window._lact` to prevent `"Continue watching?"` idle pauses; strips `adPlacements`, `playerAds`, `adSlots`, `adBreakHeartbeatParams`, `adBreakParams` from `JSON.parse`, `Response.prototype.json`, and `ytInitialPlayerResponse`.
- **InnerTube RPC & player bridge (`references/Soranix/ytm-bridge.js`):** Computes `SAPISIDHASH` from `SAPISID`/`__Secure-3PAPISID` cookies to call `/youtubei/v1/{search,browse,music/get_queue,like,browse/edit_playlist}` and drives `#movie_player` (`loadVideoById`, `cueVideoById`, `playVideo`, `pauseVideo`, `seekTo`, `setVolume`) while extracting real audio `kbps`/`khz` from `streamingData.adaptiveFormats`.

### 2.4 Local Files, Tag Parsing & Downloads (`local.js`, `local-tags.js`, `downloads.js`)
- **Zero-dependency tagger (`references/Soranix/local-tags.js`):** Synchronously parses headers/tags for `.mp3` (ID3v2.3/2.4 + MPEG/Xing VBR bitrate/duration), `.flac` (STREAMINFO + Vorbis comments + PICTURE), `.m4a`/`.mp4` (atom walker for `mvhd`, `stsd`, `©nam`/`©ART`/`©alb`/`covr`), `.ogg`/`.opus` (`OpusHead`/`vorbis` + last `OggS` granule), and `.wav`, falling back to `Artist - Title` filenames, `.lrc` sidecars, and folder cover art (`cover.jpg`, `folder.jpg`, etc.).
- **Local streaming server (`references/Soranix/main.js`, lines 56–74 & `references/Soranix/local.js`):** Serves files on `http://127.0.0.1:8888/lf/<id>` and `/lf-art/<id>` with HTTP byte-range support so `<audio crossOrigin="anonymous">` supports seeking and Web Audio API EQ/visualizers.
- **Downloads (`references/Soranix/downloads.js`):** On-demand downloads `yt-dlp` and `ffmpeg` (verified via GitHub release SHA-256 checksums) to fetch M4A/MP3/original SoundCloud/Navidrome files with embedded metadata, cover art, and `.m3u8` playlists.

---

## 3. `aurral` (`references/aurral/`)

**Role in our design:** Self-hosted TypeScript/Node music server (Hono + SQLite) providing playlist import, local audio verification/tagging, OpenSubsonic + REST streaming, and an Electron desktop wrapper.

### 3.1 Playlist Import & Spotify Integration
- **Unified playlist importer (`references/aurral/backend/services/importLists/importPlaylist.ts`):** Defines a clean `ImportList` registry supporting `spotify-playlist`, `youtube-music-playlist`, `deezer-playlist`, `listenbrainz-playlist`, `listenbrainz-createdfor`, `lastfm-station`, `aurral-discovery`, `aurral-mix`, `aurral-share`, and plugins (`pluginImportList`).
- **Spotify Client (`references/aurral/backend/services/spotify/spotifyConfig.ts` & `spotifyClient.ts`):**
  - Uses OAuth Authorization Code with configurable redirect/renew proxy endpoints (`SPOTIFY_REDIRECT_URI`, `SPOTIFY_RENEW_URI`), scopes `playlist-read-private playlist-read-collaborative user-library-read`, and 5-minute pre-expiry shared-inflight token refresh (`runSharedInflight`).
  - Handles `429` `Retry-After` up to 30s (`SPOTIFY_MAX_RETRY_AFTER_SECONDS`), caches playlist tracks for 2 minutes (`createCache`) with generation-bumping invalidation, and validates pagination completeness (`isSpotifyPageIncomplete`).
  - `references/aurral/backend/services/spotify/spotifyImport.ts` also persists imported Spotify taste/artist weights in SQLite (`spotify_import_artists`).

### 3.2 Audio Verification, Tagging & Track Matching
- **Audio integrity (`references/aurral/backend/services/trackMatching/audioIntegrity.ts`):** Runs `ffmpeg -err_detect crccheck -i <file> -map 0:a:0? -f null -` with `-progress pipe:1` to verify every frame decodes cleanly before trusting downloaded files, caching results by `filePath + size + mtimeMs`.
- **Post-download identity gate (`references/aurral/backend/services/trackMatching/postDownloadValidator.ts`):** Parses downloaded files via `music-metadata` **before** writing any tags (`VERIFIED` / `CONFLICTED` / `AMBIGUOUS` / `FAILED`), checking embedded ISRC, MusicBrainz recording ID, duration delta, and quality floors so mismatched rips cannot be masked by re-tagging.

### 3.3 Streaming & OpenSubsonic APIs
- **Subsonic / OpenSubsonic (`references/aurral/backend/routes/subsonic.ts`):** Implements Subsonic v`1.16.1` (XML & JSON) with extensions `apiKeyAuthentication`, `formPost`, `topSongsByArtistId`, `songLyrics`, `transcodeOffset`, and `indexBasedQueue`.
- **Direct & Transcoded HTTP Streams (`references/aurral/backend/routes/library/streams.ts` & `references/aurral/backend/services/audioFileStream.ts`):**
  - Exposes `/library/stream/:albumId/:trackId` and `/library/file-stream/:albumId/:trackId` gated by `requireStreamAuth` (supports token/API-key auth), returning `X-Aurral-Loudness` on `HEAD` requests and delegating byte-range/transcoded streaming via `sendAudioFile` / `sendFile`.
- **Desktop packaging (`references/aurral/desktop/package.json`):** Bundles the server + frontend inside Electron (`electron: 45.6.1`, `electron-builder`).

---

## 4. `aurral-pocket` (`references/aurral-pocket/`)

**Role in our design:** Expo / React Native (`0.88.1`, Expo `~58.1.1`) mobile client for iOS and Android demonstrating background audio, offline download/prefetch caching, PKCE auth, and **Apple CarPlay + Android Auto** integration.

### 4.1 Audio Engine, Background Playback & CarPlay / Android Auto
- **Playback engine (`references/aurral-pocket/package.json`, `lib/player/player.ts`, `lib/player/engine-setup.ts`):**
  - Built on `react-native-nitro-modules` + `react-native-nitro-player` (`1.11.1`) (`TrackPlayer`, `PlayerQueue`, `CarPlayHelper`, `AndroidAutoMediaLibraryHelper`, `Cast`).
  - `configureEngine()` configures OS lock-screen/notification controls, `androidAutoEnabled: true`, `lookaheadCount: 0` (because Pocket manages its own prefetch cache), and CarPlay/Android shuffle & repeat notification buttons.
- **Native CarPlay & Android Auto Expo Config Plugins:**
  - `references/aurral-pocket/plugins/with-background-audio.js`: Adds `UIBackgroundModes: ["audio"]` on iOS; adds `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, and `WAKE_LOCK` on Android (and explicitly blocks `FOREGROUND_SERVICE_DATA_SYNC` to satisfy Google Play review rules since downloads use `expo-file-system` / Android `DownloadManager`).
  - `references/aurral-pocket/plugins/with-car-audio.js`: Adds iOS `CPTemplateApplicationScene` (`NitroPlayerCarPlaySceneDelegate`) + `com.apple.developer.carplay-audio` entitlement (requires Apple approval for device signing; Simulator skips check), and Android `MediaBrowserService` (`NitroPlayerMediaBrowserService`) + `com.google.android.gms.car.application` / `automotive_app_desc.xml`.
- **CarPlay & Android Auto Browsing (`references/aurral-pocket/hooks/car/car-library.ts` & `car-screens.ts`):**
  - **Shared headless data layer (`car-library.ts`):** Loads `CarList` / `CarRow` structures (`library`, `playlists`, `artists`, `albums`, `madeForYou`, `recentlyPlayed`) with `MAX_ROWS = 500` pagination/alphabetical letter grouping (`A–Z`, `#`) for CarPlay template limits, plus `onCarListGrew` incremental updates.
  - **CarPlay template mapping (`car-screens.ts`):** Builds `CarPlayListTemplate` tabs (`Library`, `Made for You`, `Recently Played`, `Queue`) with lazy template loaders (`CarPlayHelper.setTemplateLoader`), `CarPlayHelper.onSelect`, and `CarPlayHelper.showNowPlaying()`—strictly obeying Apple's template-only CarPlay UI rules.
  - **Android Auto mapping (`car-screens.ts`):** Feeds `AndroidAutoMediaLibraryHelper` folder/grid/audio `MediaItem` trees, voice search (`setSearchHandler`), and playback resumption (`onPlaybackResumption`).

### 4.2 Offline Caching, Saved Library & Auth
- **Lookahead audio prefetch cache (`references/aurral-pocket/lib/offline/audio-cache.ts`):** Prefetches upcoming queue tracks via `expo-file-system` using active session tokens/headers at download time (never baking tokens into cached URLs), handles transcode stall timeouts (`30_000 ms`), and evicts LRU entries within the user's cache budget without evicting the active track.
- **Persistent offline saves (`references/aurral-pocket/lib/offline/saved-library.ts`):** Saves albums/playlists/songs per `activeServerId` so track IDs don't collide across servers. Explicitly avoids the native player's download manager because custom auth headers are needed and iOS would otherwise cache HTML error responses as audio files.
- **Auth & PKCE (`references/aurral-pocket/lib/pkce.ts` & `lib/api/auth.ts`):** Implements RFC 7636 S256 PKCE via `expo-crypto` (`createPkcePair`) for OIDC code exchange alongside token/API-key auth (`contexts/auth-context.tsx`, `expo-secure-store`).

---

## 5. `adrbn/aura` Clean-Room Architecture Analysis (`references/aura/`)

> **Strict Clean-Room Notice:** `adrbn/aura` is licensed under **GNU GPL-3.0** (`references/aura/LICENSE`), whereas `carozerra-player` is **MIT**. This section records architectural observations, API contracts, entitlements, and Apple App Review lessons **only**—zero source code or assets may be copied or ported from `references/aura/`.

**Role in our design:** Production reference for how a self-hosted Subsonic/OpenSubsonic client ships iOS + **Apple CarPlay** cleanly onto the Apple App Store (`Aura: Self-Hosted Music`), handles offline download sync and LAN/WAN failover, and separates App Store builds from sideloaded developer features.

### 5.1 OpenSubsonic / Subsonic API Contract & Auth (`SubsonicClient.swift`, `docs/opensubsonic.md`)
- **Auth mechanism (`references/aura/Aura/Aura/Services/SubsonicClient.swift`, `references/aura/Aura/Aura/Models/Models.swift`):**
  - Uses Subsonic v`1.16.1` JSON auth query parameters (`u=<user>&t=<md5(password + salt)>&s=<salt>&v=1.16.1&c=<clientName>&f=json`), storing passwords and reverse-proxy custom HTTP headers (`ServerHeaders`) in the iOS/macOS Keychain rather than JSON preferences.
  - Note for interoperability: `Aura` uses `u/t/s` salt+MD5 auth (+ optional proxy headers), whereas `aurral` (`references/aurral/backend/routes/subsonic.ts`) also advertises OpenSubsonic `apiKeyAuthentication`. Our shared server must support **both** `u/t/s` (and `p=enc:...`) and `apiKey` so `carozerra-player`, `Aura`, and `aurral-pocket` all interoperate cleanly.
  - Percent-encodes query values with `&`, `=`, `+`, `@`, and `;` stripped (`queryValueAllowed`) because Go-based servers like Navidrome reject bare `;` in search queries.
- **Core & OpenSubsonic endpoints used (`references/aura/docs/opensubsonic.md`, `SubsonicClient.swift`):**
  - **Browse & Search:** `ping`, `getMusicFolders`, `getAlbumList2` (`recent`/`newest`/etc.), `getAlbum`, `getArtists`, `getArtist`, `getPlaylists`, `getPlaylist`, `getRandomSongs`, `getStarred2`, `getGenres`, `getSongsByGenre`, `getTopSongs`, `getSimilarSongs2`, `getArtistInfo2`, `getInternetRadioStations`, `search3`, `getSong`.
  - **OpenSubsonic extensions:** `openSubsonic: true` detection; `getLyricsBySongId` (`songLyrics` v1/v2 word-level timing + offset, falling back to `getLyrics` and `LRCLIB` in `AudioPlayer.swift`); `replayGain`, `releaseTypes`, `sortName`, and `played` fields on song/album/artist models.
  - **Writeback:** `createPlaylist`, `updatePlaylist` (including add/remove songs), `deletePlaylist`, `star`/`unstar`, `setRating`, `scrobble`, `savePlayQueue`/`getPlayQueue` (cross-device queue resume via distinct `clientName`).
- **Stream negotiation (`SubsonicClient.swift`, `streamURL`):**
  - Formats iOS `AVFoundation` cannot decode natively (`ogg`, `opus`, `wma`, `ape`, `wv`, `tta`, `mpc`, `dsf`, `dff`) are always requested with `&format=mp3&maxBitRate=<br>` (even on Lossless setting).
  - Lossy formats (`mp3`, `m4a`, `aac`, `mp4`, `m4b`) pass through untouched without re-transcoding.
  - Lossless formats (`flac`, `alac`, etc.) request `&format=raw` when set to Lossless (avoiding server default OGG transcodes), or `&format=mp3&maxBitRate=<br>` on cellular/constrained profiles.

### 5.2 Dual LAN/WAN Failover, Offline Sync & Resilience (`ServerManager.swift`, `DownloadManager.swift`)
- **LAN/WAN auto-failover (`references/aura/Aura/Aura/Services/ServerManager.swift`):**
  - Each `ServerConfig` (`Models.swift`) stores a primary remote `url` plus an optional home-network `localURL`. Every `testConnection()` probes `localURL` with a 2-second `ping` timeout (`chooseAddress(for:)`) and dynamically switches `baseURL` without manual user action.
  - Uses Apple's `NWPathMonitor` + a 10-second lost-network grace period + 3 consecutive failures before flipping `offlineMode = true` (only if downloads exist), then auto-resumes online and flushes queued offline mutations (`ScrobbleQueue`, `StarQueue`, `PlaylistEditQueue`, `SongRatings`) when reachable.
- **Offline download sync (`references/aura/Aura/Aura/Services/DownloadManager.swift`):**
  - Uses `URLSessionConfiguration.background` so transfers finish while backgrounded/killed, marks `Downloads/` with `isExcludedFromBackup = true` (App Store compliance: re-fetchable cache must not bloat iCloud backups), enforces 200 MB free-space headroom, and supports `keptPlaylistIds` (including `Favorites`) that auto-download newly added songs on reconnect.

### 5.3 Apple CarPlay Structure, Entitlements & App Store vs. Sideload Split
- **CarPlay implementation (`references/aura/Aura/Aura/Services/CarPlaySceneDelegate.swift`, `CarPlayBrowser.swift`):**
  - Strictly uses Apple's system templates (`CPTabBarTemplate`, `CPListTemplate`, `CPNowPlayingTemplate.shared`)—zero custom views.
  - **4 Tabs:** `Home` (Made For You mixes + Recently Played album grid), `Playlists` (Favorites + pinned playlists first, automatically falling back to offline-saved subsets when disconnected), `Library` (Shuffle Library, Artists A–Z/`#` with automatic letter-index push if exceeding `min(200, CPListTemplate.maximumItemCount)`, Radio stations, Recently Added grid), and `Downloaded` (Shuffle Downloaded + offline albums).
  - **`CPNowPlayingTemplate`:** Configures 4 action buttons (Favorite heart, Continue as Radio, Shuffle, Repeat) plus `Up Next` queue sheet and `Album/Artist` drill-down.
- **Entitlements & `Info.plist` (`references/aura/Aura/Aura/Aura.entitlements`, `Info.plist`):**
  - `com.apple.developer.carplay-audio` (`true`), `UIBackgroundModes: ["audio"]`, and `CPTemplateApplicationSceneSessionRoleApplication` scene delegate (`$(PRODUCT_MODULE_NAME).CarPlaySceneDelegate`).
  - `Aura.entitlements` also declares Siri (`com.apple.developer.siri`), iCloud KVS, App Groups, and SharePlay; `Info.plist` includes `NSLocalNetworkUsageDescription` + `NSBonjourServices` for LAN servers/Mac remote.
- **App Store vs. Sideload Strategy (`references/aura/README.md`, `docs/OTA.md`, `scripts/ota-publish.sh`, `LyricsOnServer.swift`):**
  - **Build separation:** Xcode `Aura-AppStore` scheme defines `APPSTORE_BUILD` (`Aura.xcodeproj/project.pbxproj`). Under `#if !APPSTORE_BUILD`, sideload/Mac builds unlock `SlskdClient.swift` ("Get It" Soulseek acquisition via user's `slskd`), `LyricsOnServer.swift` (writing `.lrc` via File Browser), and NetEase lyrics timing checks.
  - **Why `Aura` passes Apple App Review:** In `APPSTORE_BUILD`, Aura is strictly a **Bring Your Own Server (BYOS)** client (`"Aura is a client, not a music service"`): zero bundled music, zero third-party scraping/downloading, zero custom CarPlay rendering, open-licensed fonts (`Archivo-OFL.txt`, `Vavin-OFL.txt`), and iCloud backup exclusion on downloaded media.
  - **Sideload OTA distribution (`scripts/ota-publish.sh`):** Note that re-signing a sideloaded IPA drops Apple's `com.apple.developer.carplay-audio` entitlement—CarPlay on iOS devices requires an App Store / TestFlight / Team-provisioned build with Apple's granted entitlement.

---

## 6. 5-Repo Comparison & Server Interoperability Matrix

| Dimension | `carozerra` (Upstream) | `Soranix` | `aurral` + `aurral-pocket` | `adrbn/aura` (Clean-Room Ref) | `carozerra-player` (Current Baseline) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **License** | MIT (code only; `pioneer.png` non-MIT) | MIT | MIT | **GPL-3.0** (Strict clean-room only) | MIT (`store` clean; `personal` local staging) |
| **Targets** | Web, Linux/Win Desktop (PyQt6), Android head-unit | Desktop (Castlabs Electron + Widevine) | Server (Hono/SQLite/Docker) + Electron + Expo Mobile | Native SwiftUI: iOS, iPadOS, macOS, watchOS, tvOS, CarPlay | Desktop (Castlabs Electron; Phase 1–2 done); Mobile/Companion stubs |
| **Music Sources** | None (`.lkd` animations + write-only Android media keys) | Spotify (Premium EME + Free Pathfinder/YTM), YTM, SoundCloud, Local, Navidrome | Self-hosted library + Spotify/YTM/Deezer/LB/Last.fm playlist import + `slskd`/`yt-dlp` | Navidrome / Subsonic `1.16.1` / OpenSubsonic (+ opt-in `slskd` in sideload) | Local/iTunes (`XML`), Spotify PKCE (Widevine/Connect), Apple MusicKit JS, `personal` YTM/SPF stubs |
| **Auth / Quota Strategy** | N/A | User `client_id` PKCE + `reqSlot`/`BUDGET`/400-entry LRU + hidden `open.spotify.com` | Server-side Spotify OAuth proxy + Subsonic `u/t/s` + `apiKeyAuthentication` | Subsonic `u/t/s` (MD5+salt) + Keychain reverse-proxy headers + LAN/WAN probe | BYOCID PKCE (`127.0.0.1:43821/callback`) + Soranix-style rate limiter/LRU cache |
| **Car Integration** | Android head-unit fullscreen (`17` controls) | None | Expo plugins (`with-car-audio.js`, `with-background-audio.js`) via `react-native-nitro-player` | Native `CarPlaySceneDelegate` + `CPTabBarTemplate`/`CPListTemplate`/`CPNowPlayingTemplate` | Planned (Phases 3–4) |
| **Subsonic Interop** | None | `navidrome.js` Subsonic client | `aurral/backend/routes/subsonic.ts` (`1.16.1` + OpenSubsonic extensions) | Consumes Subsonic `1.16.1` + `songLyrics`, `replayGain`, `releaseTypes`, `sortName` | `SubsonicProvider` (OpenSubsonic `1.16.1` client + Desktop drawer panel) |

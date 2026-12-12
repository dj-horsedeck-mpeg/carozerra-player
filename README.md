# Carozerra Player

A cross-platform retro Pioneer DEH-P7600MP OEL car-stereo music player unifying local/iTunes libraries, Spotify, Apple Music, and YouTube Music behind a single `MusicSourceProvider` and `QueueEngine` architecture.

![Carozerra Player Desktop Preview](./docs/images/carozerra-desktop-preview.png)

> **Build Flavors:** The repository ships an MIT-licensed vector SVG faceplate and 6 original procedural 60-frame `.lkd` clips by default (`BUILD_FLAVOR=store`). You can also import your own custom PNG/WebP faceplate skins and `.lkd` animations directly in the UI, or locally stage upstream `carozerra` assets into gitignored folders when building `BUILD_FLAVOR=personal`.

---

## Feature & Testing Status

| Feature / Source | Implementation Status | Verification Notes |
| :--- | :--- | :--- |
| **Local / iTunes Media** | **Implemented (Desktop)** | **Tested on Windows.** Auto-detects iTunes/Apple Music folders & `Library.xml`, parses `.m4a`/`.mp3`/`.flac`/`.wav`/`.aiff`, skips FairPlay `.m4p` DRM, and serves HTTP byte-range streams. |
| **Spotify (Premium PKCE)** | **Implemented (Desktop)** | **Tested on Windows.** Official OAuth PKCE (`127.0.0.1:43821/callback`), rate-limited/cached client, Castlabs Widevine in-app playback (when EVS VMP-signed) + Spotify Connect fallback, and Aurral-style `Import to Local`. |
| **OEL Faceplate, Gallery & `RDM`** | **Implemented (Desktop)** | **Tested on Windows.** `.lkd` decoder (all 83 community/Pioneer clip sizes), glow & scanlines, Clip Gallery (`G` / `OPEN`), Preset 1–6 pinning, and Fisher-Yates `RDM` shuffle (`S`). |
| **Apple Music** | **Implemented (Desktop)** | **Untested live** (author has no active Apple Music developer subscription/account). Built on MusicKit JS v3; requires your own Apple Developer Token. |
| **YouTube Music** | **Implemented (`personal`)** | **Untested live** (author has no YouTube Music account). Gated to `BUILD_FLAVOR=personal` via hidden Electron window (`ytm-bridge.ts`). |
| **Spotify (Free) Scraper** | **Implemented (`personal`)** | **Untested live / Experimental.** Locked behind an explicit opt-in toggle (*"Experimental Bridge — Throwaway Free Account Only"*) so you never sign a paid Premium account into it by mistake. |
| **Subsonic / Aurral Server** | **Stub** | `SubsonicProviderStub` only; companion server (`apps/companion`) is scheduled for Phase 3. |
| **iOS, Android & CarPlay** | **Stub / Planned** | Placeholder `apps/mobile` directory; scheduled for Phases 3–4 (see [Architecture Plan](./docs/ARCHITECTURE_PLAN.md)). |

---

## Desktop Setup Guide (Windows / macOS / Linux)

> **Stuck during setup?** Open this folder in **[Antigravity](https://antigravity.google/)** (the repo includes [AGENTS.md](./AGENTS.md) and [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md)) and ask Antigravity to check your environment, verify your `.env`, or run the build commands for you.

### 1. Prerequisites
- **Node.js 22+** and **pnpm** (`corepack enable` or `npm install -g pnpm`)
- **Python 3.10+** *(optional — only needed on Windows/macOS if you want in-app Castlabs Widevine Spotify playback)*

### 2. Clone & Install
```powershell
git clone https://github.com/dj-horsedeck-mpeg/carozerra-player.git
cd carozerra-player
pnpm install
copy .env.example .env   # On macOS/Linux: cp .env.example .env
```

Optional: to enable the photorealistic faceplate + 83 `.lkd` clips locally in `BUILD_FLAVOR=personal`, clone `youxufkhan/carozerra` into the gitignored `references/carozerra` folder before building:
```powershell
git clone https://github.com/youxufkhan/carozerra references/carozerra
```

### 3. Configure Spotify Premium (PKCE — No Client Secret Needed)
1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) using a **Spotify Premium** account and click **Create app**.
2. Set **Redirect URIs** to the exact loopback address below and click **Add** (Spotify blocks `localhost`):
   ```text
   http://127.0.0.1:43821/callback
   ```
3. Copy your **Client ID** (leave **Client Secret** unused).
4. Paste it into your local gitignored `.env` (`SPOTIFY_CLIENT_ID=...`), or paste it directly into the **Spotify Client ID (BYOCID)** box inside Carozerra's Library drawer (`L` / `ENT`).

### 4. Run Carozerra Desktop
```powershell
# Clean MIT-safe Store flavor (SVG faceplate + 6 procedural .lkd clips + Local/iTunes + Spotify/Apple Music)
pnpm --filter @carozerra/desktop dev

# Personal flavor (stages references/carozerra assets if present + unlocks personal bridges)
$env:BUILD_FLAVOR="personal"; pnpm --filter @carozerra/desktop dev
```

On Windows, you can also generate a double-clickable **Desktop shortcut** (`Carozerra Player.lnk`) that launches with no terminal window:
```powershell
pnpm run desktop:shortcut
```

### 5. Optional: Enable Built-In Spotify DRM Audio (Castlabs EVS VMP Signing)
Without VMP signing, Spotify's Widevine license endpoint returns `HTTP 500`, so Carozerra will either play via **Spotify Connect** (controlling the official Spotify desktop/phone app) or via **Import to Local** (matching playlist tracks against your local/iTunes audio files).

To stream Spotify DRM audio **directly inside Carozerra** on Windows/macOS:
1. Install castLabs's official EVS signing tool and create/confirm a free EVS account:
   ```powershell
   python -m pip install --user castlabs-evs
   python -m castlabs_evs.account signup
   ```
2. Build, VMP-sign the standalone runtime into `apps/desktop/release/Carozerra/`, and update your Desktop shortcut:
   ```powershell
   pnpm --filter @carozerra/desktop package:vmp
   ```

> **Token Renewal:** Spotify PKCE refreshes your 1-hour access token automatically in the background using the saved `refresh_token` (`%APPDATA%\carozerra-player\kv-store.json`) with no 180-day re-login timer. The castLabs VMP certificate lasts ~3.6 years (`castlabs_evs.vmp verify-pkg`).

---

## Pioneer Faceplate Controls
| Control / Key | Action |
| :--- | :--- |
| **Left Knob / Mouse Wheel** | Volume (`0–100%`) |
| **`NAV ●` / `Space`** | Play / Pause |
| **`NAV ◀ ▶` / `←` `→`** | Previous / Next track (or cycle clips when queue empty) |
| **`NAV ▲ ▼` / `↑` `↓`** | Cycle `.lkd` animations (`Shift` + `↑`/`↓` or `+`/`-` adjusts FPS) |
| **`RDM` / `S`** | Fisher-Yates shuffle + jump to random track (`Shift+S` disables) |
| **`ENT` / `L`** | Toggle Library & Playlists drawer |
| **`OPEN` / `G`** | Open Clip Gallery (search 83 clips, pin Preset `1–6`, import custom `.lkd` or PNG/WebP skins) |
| **`1`–`6`** | Switch pinned `.lkd` preset |
| **`FUNC` (`F`) / `EQ` / `EQ-EX`** | Toggle Glow / Intensity / Scanlines |
| **`DISP` / `TEXT` / `AUDIO`** | Toggle Clock HUD / Track Ticker / L-R Level Meters |
| **Right-Click Context Menu** | Quick access to Gallery, Library, Imports, Skin Picker, Help (`F1`), and Quit (`Esc`) |

---

## Development & Verification Commands
```powershell
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

## Roadmap: Next Phases
See [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md) for the full technical design:
- **Phase 3 (iOS & Android + Companion Server):** Expo / React Native (`react-native-nitro-player`) app with Portrait Library + Landscape Pioneer Faceplate dashboard mode, iOS `MPMediaLibrary` / Android `MediaStore` local iTunes support, and the optional Hono/SQLite OpenSubsonic companion server.
- **Phase 4 (Apple CarPlay & Android Auto):** CarPlay-compliant `CPTabBarTemplate` / `CPListTemplate` (`500`-row `A–Z` buckets) / `CPNowPlayingTemplate` (reserving the interactive Pioneer faceplate for Landscape Dashboard & Android head-unit fullscreen modes).

---

## Upstream Attribution
Carozerra Player builds upon ideas and MIT-licensed patterns from:
- [youxufkhan/carozerra](https://github.com/youxufkhan/carozerra) — `.lkd` binary spec, DEH-P7600MP normalized geometry, and OEL phosphor rendering
- [mixooo/Soranix](https://github.com/mixooo/Soranix) — Spotify rate-limit/cache protection, track matching, Castlabs Widevine pattern, and multi-service queue
- [lklynet/aurral](https://github.com/lklynet/aurral) & [dylfrancis/aurral-pocket](https://github.com/dylfrancis/aurral-pocket) — Playlist metadata matching, OpenSubsonic companion server, and CarPlay/Android Auto template patterns

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [LICENSE](./LICENSE).

## Unofficial / Trademarks
This is an unofficial, MIT-licensed open-source fan project and is **not affiliated with, endorsed by, or sponsored by Pioneer Corporation, Spotify AB, Apple Inc., YouTube / Google LLC, or any upstream reference authors**. All product names, logos, and trademarks are the property of their respective owners.

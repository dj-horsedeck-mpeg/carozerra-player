# Carozerra Player

**Built with [Antigravity](https://antigravity.google/)** — born from the idea of combining [**carozerra**](https://github.com/youxufkhan/carozerra)'s retro Pioneer DEH-P7600MP OEL faceplate with the inner workings of [**Soranix**](https://github.com/mixooo/Soranix) and [**Aurral**](https://github.com/lklynet/aurral) so you can run a classic Pioneer head-unit interface with **Spotify Premium**, **Local / iTunes**, **Apple Music**, and **YouTube Music** behind one unified player.

![Carozerra Player Desktop Preview](./docs/images/carozerra-desktop-preview.png)

> **Build Flavors & Assets:** To stay 100% MIT-clean, this repository and its public releases (`BUILD_FLAVOR=store`) ship **two original photorealistic built-in Carozerra faceplates** (**2000s Silver Chrome** as default and **Stealth Gunmetal** for dark dashes, plus the lightweight **Minimal Vector (SVG)** fallback) and 6 procedural 60-frame `.lkd` clips—**not** Pioneer's proprietary product images (`pioneer.webp` / `pioneer.png`) or third-party `.lkd` binaries. All third-party/Pioneer packs remain strictly user-imported at runtime: on Desktop, the **First-Run Setup Wizard** lets you download and apply an optional pack in 1 click (or drag-and-drop custom PNG/JPEG/WebP skins & `.lkd` folders anytime); on Mobile, Settings offers 1-tap **Import Skin Pack (`.zip` or HTTPS URL)**. Local `BUILD_FLAVOR=personal` source builds can also stage upstream assets into gitignored folders.

---

## Built-In Faceplate Skins (Desktop & Mobile)

### 2000s Silver Chrome (Default)

![Carozerra 2000s Silver Chrome Faceplate](./packages/faceplate/assets/skins/carozerra-silver.webp)

### Stealth Gunmetal (Dark Dash)

![Carozerra Stealth Gunmetal Faceplate](./packages/faceplate/assets/skins/carozerra-gunmetal.webp)

### Using & Making Custom Faceplates
- **Built-in out of the box:** Both photorealistic `1559×503` WebP skins (plus the lightweight **Minimal Vector (SVG)** fallback) are bundled directly into Desktop and Mobile and can be switched anytime from **Settings** (Mobile) or the **Skins** drawer tab / **Right-Click → Faceplate Skin** submenu (Desktop).
- **1-Tap Skin Pack Importing:** Import full custom faceplates + `.lkd` animation clip sets in one step via **Import Skin Pack (`.zip`)** or **Import Skin Pack from URL** (HTTPS-only) in Mobile Settings, or drag-and-drop / Setup Wizard on Desktop.
- **Create your own pixel-aligned skin:** Download the blank `1559×503` blueprint stencil — [carozerra-bezel-stencil.png](./docs/images/faceplate/stencils/carozerra-bezel-stencil.png) or [carozerra-bezel-stencil.svg](./docs/images/faceplate/stencils/carozerra-bezel-stencil.svg) — to keep every button, rotary ring, and the `256×64` OEL cutout aligned to the exact interactive geometry.

---

## Feature & Testing Status

| Feature / Source | Implementation Status | Verification Notes |
| :--- | :--- | :--- |
| **1-Click Windows `.exe` & Wizard** | **Implemented (Windows)** | **Tested on Windows.** `electron-builder` NSIS installer (`Carozerra-Setup-<version>-x64.exe`, ~108 MB, `SHA256SUMS.txt`), `BUILD_FLAVOR=store` isolation, built-in Carozerra stock skins (Silver Chrome / Stealth Gunmetal / Minimal SVG), First-Run Setup Wizard, and 1-click user skin/clip pack importer. |
| **Local / iTunes Media** | **Implemented (Desktop)** | **Tested on Windows.** Auto-detects iTunes/Apple Music folders & `Library.xml`, parses `.m4a`/`.mp3`/`.flac`/`.wav`/`.aiff`, skips FairPlay `.m4p` DRM, and serves HTTP byte-range streams. |
| **Spotify (Premium PKCE)** | **Implemented (Desktop)** | **Tested on Windows.** Official OAuth PKCE (`127.0.0.1:43821/callback`), rate-limited/cached client, automatic Spotify Connect fallback (works immediately on the `.exe` installer), optional Castlabs Widevine in-app playback (Step 5), and Aurral-style `Import to Local`. |
| **OEL Faceplate, Gallery & `RDM`** | **Implemented (Desktop)** | **Tested on Windows.** `.lkd` decoder (all 83 community/Pioneer clip sizes), glow & scanlines, Clip Gallery (`G` / `OPEN`), Preset 1–6 pinning, and Fisher-Yates `RDM` shuffle (`S`). |
| **Apple Music** | **Implemented (Desktop)** | **Untested live** (author does not have an Apple Music subscription). Built on MusicKit JS v3; requires your own Apple Developer Token. |
| **YouTube Music** | **Implemented (`personal`)** | **Untested live** (author does not use YouTube Music). Gated to `BUILD_FLAVOR=personal` via hidden Electron window (`ytm-bridge.ts`). |
| **Spotify (Free) Scraper** | **Implemented (`personal`)** | **Untested live / Experimental.** Locked behind an explicit opt-in toggle (*"Experimental Bridge — Throwaway Free Account Only"*) so you never sign a paid Premium account into it by mistake. |
| **Subsonic / Aurral / Companion Server** | **Implemented (Desktop + Companion)** | **Tested against Navidrome + local companion integration tests.** Desktop `SubsonicProvider` supports `u`/`t`/`s`, `p=enc:`, `apiKey`, LAN failover, playlists/albums/search/lyrics/streams, and scrobbles. The optional self-hosted Hono + SQLite OpenSubsonic `1.16.1` server in `apps/companion` mirrors local/iTunes libraries for Desktop, Aura/CarPlay, and aurral-pocket. |
| **iOS & Android Mobile (`apps/mobile`, Phase 3B)** | **Implemented (Expo SDK 55)** | Portrait tabs (Settings/Playlists/Albums/Search/Local/Downloads), landscape `1559×503` dashboard with built-in **2000s Silver Chrome** / **Stealth Gunmetal** / **Minimal SVG** skins, `256×64` OEL renderer and all 18 controls, `expo-audio` playback/lock-screen controls, resumable offline queue with iOS backup exclusion, and 1-tap `.zip`/HTTPS URL skin-pack + PNG/JPEG/WebP/`.lkd` import. Verified with Node tests + Android/iOS Expo export and store-bundle scanner; CarPlay/Android Auto remain Phase 4. See [apps/mobile/README.md](./apps/mobile/README.md). |

---

## Quick Start: 1-Click Windows `.exe` Installer (No Coding Tools Needed)

1. Download **`Carozerra-Setup-0.2.0-x64.exe`** (or latest) from [**GitHub Releases**](https://github.com/dj-horsedeck-mpeg/carozerra-player/releases/latest) *(no Node.js, Python, or PowerShell required)*.
   - **New in `v0.2.0`:** adds the OpenSubsonic `1.16.1` client (`SubsonicProvider`) for Navidrome / Aurral / any OpenSubsonic server, plus the optional self-hosted OpenSubsonic `1.16.1` server in `apps/companion`.
   - Optional checksum verification in PowerShell:
     ```powershell
     Get-FileHash .\Carozerra-Setup-*-x64.exe -Algorithm SHA256
     ```
     Compare with `SHA256SUMS.txt` on the release page.
   - **Windows SmartScreen:** Because open-source releases are unsigned, Windows may show *"Windows protected your PC"* on first launch—click **More info → Run anyway** after verifying `SHA256SUMS.txt`.
2. Double-click the `.exe` to install silently and create Desktop & Start Menu shortcuts.
3. **Complete the First-Run Setup Wizard (pops up automatically on launch):**
   - **Step 1 — Local / iTunes Music:** Click **Auto-Detect iTunes** (or pick a music folder / `Library.xml`).
   - **Step 2 — Spotify Premium (PKCE):** Click **Spotify Developer Dashboard**, copy `http://127.0.0.1:43821/callback` in 1 click, paste your **Client ID** (leave Client Secret blank), click **Save ID**, and click **Sign In** *(plays immediately via Spotify Connect when the Spotify app is open on your PC or phone)*.
   - **Step 3 — Built-In Skins & Custom Faceplate Packs (Optional):** Carozerra ships with **2000s Silver Chrome** (default), **Stealth Gunmetal**, and **Minimal Vector (SVG)** built in. For licensing/trademark compliance, Pioneer's product image (`pioneer.webp` / `pioneer.png`) and upstream `.lkd` clips are **not** bundled inside the `.exe` package—in Step 3, you can keep a built-in Carozerra skin, click **Download & Apply Pioneer Pack (1-Click)**, or drop/select your own custom PNG/WebP skin & `.lkd` folder anytime.

*(Developer tip: Want to customize or build from source? Open this folder in [**Antigravity**](https://antigravity.google/)—it reads [AGENTS.md](./AGENTS.md) and [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md) automatically.)*

---

## Building from Source (Developers & Optional Direct Widevine VMP)

### 1. Prerequisites
- **Node.js 22+** and **pnpm** (`corepack enable` or `npm install -g pnpm`)
- **Python 3.10+** *(optional — only needed for Step 5 if you want Spotify audio to play straight from the Carozerra faceplate without opening the Spotify app)*

### 2. Download & Install
How to open PowerShell inside your `carozerra-player` folder on Windows:
- Download/clone the folder, open it in **File Explorer**, click the address bar at the top, type `powershell`, and press **Enter** *(or hold `Shift` + right-click empty space inside the folder → **Open PowerShell window here**)*.

Then run:
```powershell
git clone https://github.com/dj-horsedeck-mpeg/carozerra-player.git
cd carozerra-player
pnpm install
copy .env.example .env   # On macOS/Linux: cp .env.example .env
```

Optional: to stage the photorealistic Pioneer faceplate + 83 `.lkd` animations locally into gitignored folders (`BUILD_FLAVOR=personal`), clone `youxufkhan/carozerra` into `references/carozerra` before building:
```powershell
git clone https://github.com/youxufkhan/carozerra references/carozerra
```

### 3. Connect Your Spotify Premium Account (PKCE — No Client Secret Needed)
1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) signed into your **Spotify Premium** account and click **Create app**.
2. Set **Redirect URIs** to this exact address and click **Add** (Spotify blocks `localhost`):
   ```text
   http://127.0.0.1:43821/callback
   ```
3. Copy your **Client ID** (leave **Client Secret** unused).
4. Paste your Client ID into `.env` (`SPOTIFY_CLIENT_ID=...`), or paste it directly inside Carozerra's Library drawer (`L` or `ENT`) next to **Save ID**, then click **Sign In**.

### 4. Launch Carozerra Desktop
```powershell
# Store flavor (SVG faceplate + 6 procedural .lkd clips + Local/iTunes + Spotify/Apple Music)
pnpm --filter @carozerra/desktop dev

# Personal flavor (loads references/carozerra assets if present + personal bridges)
$env:BUILD_FLAVOR="personal"; pnpm --filter @carozerra/desktop dev
```

Create a double-clickable Windows Desktop shortcut (`Carozerra Player.lnk`) that opens cleanly with no terminal window:
```powershell
pnpm run desktop:shortcut
```

### 5. Play Spotify Music Directly From the Faceplate Only (Optional One-Time Setup)
If you want to use **only the Carozerra faceplate** on your desktop **without having to open the official Spotify app** in the background, follow this quick one-time step. *(If you skip this step, Carozerra still works by controlling Spotify Connect on an open Spotify app or by matching playlists to your local/iTunes music via **Import to Local**.)*

1. Open **PowerShell** inside your `carozerra-player` folder (click File Explorer's address bar → type `powershell` → press **Enter**).
2. Install castLabs's free signing helper and create a free EVS account:
   ```powershell
   python -m pip install --user castlabs-evs
   python -m castlabs_evs.account signup
   ```
   Follow the prompts, then **check your email for the verification code** and type that code back into the same PowerShell window to confirm your account. **That's it—this account step is a one-time thing.**
3. Package, sign, and refresh your Desktop shortcut in one command:
   ```powershell
   pnpm --filter @carozerra/desktop package:vmp
   ```
   Now double-click **`Carozerra Player`** on your Desktop and play tracks directly under **`Carozerra Built-in (Widevine)`**.

> **Do I have to re-login every 180 days?** No—Spotify PKCE automatically refreshes your 1-hour access token silently using your locally saved `refresh_token` (`%APPDATA%\carozerra-player\kv-store.json`), so you keep a permanent Spotify Premium connection unless you manually revoke the app. Your VMP signature stays valid for over 3 years (~1,300+ days).

### 6. Using the Faceplate (`OPEN` → Clip Gallery → `Library` → Spotify Playlists)
1. Click the **`OPEN`** button near the top-right of the Pioneer faceplate (or press **`G`**) to expand the drawer onto **Clip Gallery**:
   - At first, it displays all available Pioneer OEL `.lkd` animations so you can preview them and pin your 6 favorites directly to physical faceplate preset buttons **`1`–`6`**.
2. Click the **`Library (L)`** tab at the top-left of that drawer (or press **`L`** / click **`ENT`** on the faceplate directly) to display your music sources (**Local / iTunes**, **Spotify (Premium)**, **Apple Music**, etc.).
3. Click **`Spotify (Premium)`**—once your Spotify connection is set up (Step 3), your Spotify playlists and Liked Songs will appear right inside the drawer ready to play or **Import to Local**.
4. Click **`Subsonic`** to play from your own Navidrome / Aurral / OpenSubsonic `1.16.1` server. Enter the **Server URL** (e.g. `https://music.example.com`), an optional **LAN URL** for `http://192.168.1.10:4533` home failover, then either a **username + password** (salted token auth) or an **OpenSubsonic API key**. Press **Test Connection** → **Save**, then search or open a playlist. Try the public demo to sanity-check your setup: `https://demo.navidrome.org` with user/pass `demo` / `demo`.

### Optional: Self-Hosted Companion Server for Desktop + Phone (`apps/companion`)
Want to serve your own local/iTunes music folder to Carozerra Desktop, **Aura** on iPhone/CarPlay, and **aurral-pocket** without Navidrome? Start the bundled OpenSubsonic `1.16.1` Hono + SQLite server:
```powershell
pnpm install
$env:COMPANION_MUSIC_DIRS = "C:\Users\You\Music"
$env:COMPANION_USER = "carozerra"
$env:COMPANION_PASS = "change-me"
pnpm --filter @carozerra/companion dev
```
The CLI prints a LAN URL like `http://192.168.1.20:4533` — enter that URL (or `http://127.0.0.1:4533` for Desktop) as a Subsonic server in Carozerra Desktop, Aura, or aurral-pocket with the same username/password (or set `COMPANION_API_KEY` for `apiKey` auth). See [apps/companion/README.md](./apps/companion/README.md) for env vars, ffmpeg transcoding, and firewall tips.

### Mobile Preview (`apps/mobile`, SDK 55 Expo Go + Companion)
The phone app is a store-safe BYOS OpenSubsonic client for iOS and Android. For the fastest live preview, start the companion above, then in a second PowerShell window:
```powershell
$env:BUILD_FLAVOR = "store"
pnpm --filter @carozerra/mobile exec expo start --go
```
Scan the QR code in **Expo Go (SDK 55)** on the same Wi-Fi, open **Settings**, and enter the companion LAN URL (e.g. `http://192.168.1.20:4533`) with `COMPANION_USER` / `COMPANION_PASS` (or `COMPANION_API_KEY`). Rotate to landscape for the interactive OEL dashboard. **Expo Go caveats:** iOS saved offline downloads are disabled without the native backup-exclusion module, and Expo Go does not prove reliable >5-minute/two-boundary lock-screen playback. Use a development/release build for native config and device tests. On Windows, `expo prebuild` generates Android locally; iOS native generation requires macOS/Linux or EAS. See [apps/mobile/README.md](./apps/mobile/README.md) for details and store-scanner commands.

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
| **`BAND` / `Esc`** | Close Help / Drawer, or Quit App |
| **Right-Click Context Menu** | Quick access to Gallery, Library, **Faceplate Skin** submenu, Imports, Help (`F1`), and Quit (`Esc`) |

---

## Development & Verification Commands
```powershell
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

## Roadmap
See [docs/ARCHITECTURE_PLAN.md](./docs/ARCHITECTURE_PLAN.md) for the full technical architecture and specs:

### Completed
- **Phases 1–2 — Desktop Player MVP & Sources:** `.lkd` animation decoder (all 83 Pioneer clip sizes), MIT vector SVG faceplate + 256×64 OEL HUD renderer, Local/iTunes Music + `Library.xml`, Spotify Premium PKCE + rate limiter/cache + Widevine/Connect, Apple MusicKit JS, `RDM` Fisher-Yates shuffle, and `BUILD_FLAVOR` isolation.
- **Phase 2.5 — 1-Click Windows `.exe` Installer & First-Run Setup Wizard:** Compact `BUILD_FLAVOR=store` NSIS installer (`Carozerra-Setup-0.2.0-x64.exe`, ~108 MB), `SHA256SUMS.txt`, automated GitHub Actions release pipeline ([`.github/workflows/release.yml`](./.github/workflows/release.yml)), and guided Setup Wizard with 1-click Pioneer faceplate/clip pack installation.
- **v0.2.0 Release — OpenSubsonic `1.16.1` Support:** Adds the OpenSubsonic `1.16.1` client (`SubsonicProvider`) to Carozerra Desktop and the optional self-hosted OpenSubsonic `1.16.1` companion server (`apps/companion`) for serving your local/iTunes library to Desktop, Aura/CarPlay, and aurral-pocket.
- **Phase 3A.1 — OpenSubsonic `1.16.1` Client (`SubsonicProvider`):** Bring-your-own Navidrome / Aurral / any OpenSubsonic server in the Library drawer, with salted token + `p=enc:` + `apiKey` auth, optional LAN-URL failover, `search3`, albums/playlists, lossless or bitrate-capped streams, synced lyrics, and non-fatal scrobbles. Verified against `demo.navidrome.org`.
- **Phase 3A.2 — Companion OpenSubsonic `1.16.1` Server (`apps/companion`):** Optional self-hosted Hono + SQLite server scanning local/iTunes libraries, importing `Library.xml` playlists, serving HTTP `206` Range streams with optional ffmpeg MP3/AAC transcoding, and interoperating with Carozerra Desktop, Aura/CarPlay, and aurral-pocket via `u/t/s`, `p=enc:`, and `apiKey` auth.
- **Phase 3B — Mobile App (`apps/mobile`):** Expo SDK 55 portrait library tabs + landscape dashboard OEL faceplate (`256×64` SVG integer cells, bounded frame cache, 15 fps elapsed-time scheduler), built-in **2000s Silver Chrome** / **Stealth Gunmetal** / **Minimal SVG** skins, single `expo-audio` playback owner with lock-screen metadata/preload/lookahead, OpenSubsonic BYOS auth/secure persistence/LAN failover, resumable offline downloads (Apple-only backup-exclusion local Expo module; Android foreground service), 1-tap `.zip`/HTTPS URL skin-pack and runtime image/`.lkd` import, conditional layout with safe-area/rotation cleanup, and `scripts/check-store.cjs` store-bundle/native scanner. CarPlay/Android Auto remain Phase 4.

### Up Next
- **Phase 4 — Apple CarPlay & Android Auto:** CarPlay `CPTabBarTemplate` / `CPListTemplate` / `CPNowPlayingTemplate` integration, Android Auto `MediaBrowserService`, and App Store / Play Store `BUILD_FLAVOR=store` builds.
- **Phase 5 — Custom Skins, Synced Lyrics & Cross-Platform Installers:** `.lrc` + LRCLIB synced lyrics on the OEL `TEXT` ticker, community skin-pack manifests, and macOS/Linux installers (`.dmg`, `.AppImage`, `.deb`).

---

## Upstream Attribution
Carozerra Player builds upon ideas and MIT-licensed patterns from:
- [youxufkhan/carozerra](https://github.com/youxufkhan/carozerra) — `.lkd` binary spec, DEH-P7600MP normalized geometry, and OEL phosphor rendering
- [mixooo/Soranix](https://github.com/mixooo/Soranix) — Spotify rate-limit/cache protection, track matching, Castlabs Widevine pattern, and multi-service queue
- [lklynet/aurral](https://github.com/lklynet/aurral) & [dylfrancis/aurral-pocket](https://github.com/dylfrancis/aurral-pocket) — Playlist metadata matching, OpenSubsonic companion server, and CarPlay/Android Auto template patterns

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and [LICENSE](./LICENSE).

## Unofficial / Trademarks
This is an unofficial, MIT-licensed open-source fan project and is **not affiliated with, endorsed by, or sponsored by Pioneer Corporation, Spotify AB, Apple Inc., YouTube / Google LLC, or any upstream reference authors**. All product names, logos, and trademarks are the property of their respective owners.

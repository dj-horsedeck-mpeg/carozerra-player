# Carozerra Companion Server (`apps/companion`)

Optional MIT-licensed **Hono + SQLite OpenSubsonic `1.16.1`** server for your local / iTunes music library. It mirrors your folders, imports optional iTunes `Library.xml` playlists, and serves **Carozerra Desktop**, **Aura** (iPhone / CarPlay), **aurral-pocket**, Feishin, Symfonium, and any standard Subsonic client.

- **Auth:** Subsonic `u` + `t`/`s` (MD5 salt token), legacy `u` + `p` (`plain` or `enc:<hex>`), and OpenSubsonic `apiKeyAuthentication` (`apiKey=...`).
- **Format:** JSON (`f=json`) or XML fallback; `openSubsonic: true` + `getOpenSubsonicExtensions` (`apiKeyAuthentication`, `formPost`, `songLyrics`, `transcodeOffset`, `indexBasedQueue`).
- **Media:** `.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.opus`, `.aac`, `.aiff`, `.wma`, `.ape`, `.wv`, `.dsf`; **FairPlay `.m4p` files are always skipped**.
- **Streaming:** HTTP `206` byte-range seeking with CORS headers, plus optional `ffmpeg` MP3/AAC transcoding when `maxBitRate` / `format=mp3` is requested (including iOS-unplayable Ogg/Opus/WMA/APE/WV/DSF).
- **Endpoints:** `ping`, `getLicense`, `getOpenSubsonicExtensions`, `getMusicFolders`, `getIndexes`, `getArtists`, `getArtist`, `getAlbumList2`, `getAlbum`, `getSong`, `search3`, `getPlaylists`, `getPlaylist`, `createPlaylist`, `updatePlaylist`, `deletePlaylist`, `star`, `unstar`, `setRating`, `scrobble`, `savePlayQueue`, `getPlayQueue`, `getRandomSongs`, `getGenres`, `getSongsByGenre`, `getStarred2`, `getTopSongs`, `getSimilarSongs2`, `getArtistInfo2`, `getInternetRadioStations`, `getLyrics`, `getLyricsBySongId`, `getCoverArt`, `stream`, and `download`.

## Requirements

- **Node.js 22.5+** (Node 24/26 recommended) — uses the built-in `node:sqlite` module, so there are no native addon builds.
- Optional: **ffmpeg** on `PATH` for MP3/AAC transcoding.

## Quickstart (PowerShell)

No secrets are stored in this repo. Set env vars in your shell or copy `apps/companion/.env.example` into your own gitignored `.env`:

```powershell
pnpm install

$env:COMPANION_MUSIC_DIRS = "C:\Users\You\Music"   # semicolon-separated for multiple folders
$env:COMPANION_USER = "carozerra"
$env:COMPANION_PASS = "change-me"
$env:COMPANION_API_KEY = "optional-open-subsonic-key"   # optional (aurral / aurral-pocket)
# Optional: $env:COMPANION_PORT = "4533"
# Optional: $env:COMPANION_DB_PATH = "C:\Users\You\AppData\Local\CarozerraCompanion\companion.db"
# Optional: $env:COMPANION_ITUNES_XML = "C:\Users\You\Music\iTunes\iTunes Music Library.xml"

pnpm --filter @carozerra/companion dev
```

The CLI prints the local URL and every **LAN URL** (e.g. `http://192.168.1.20:4533`) to use from your iPhone on the same Wi-Fi. The database defaults to `apps/companion/data/companion.db` (gitignored).

Supported environment variables:

| Variable | Purpose |
| :--- | :--- |
| `COMPANION_PORT` | HTTP port (default `4533`; `0` picks a random free port). |
| `COMPANION_HOST` | Bind address (default `0.0.0.0` so LAN clients can connect). |
| `COMPANION_MUSIC_DIRS` | Semicolon- or comma-separated local music folders. |
| `COMPANION_USER` / `COMPANION_PASS` | Subsonic `u/t/s` + `p/enc:` credentials. |
| `COMPANION_API_KEY` | Optional OpenSubsonic `apiKeyAuthentication` key. |
| `COMPANION_DB_PATH` | SQLite file path (defaults to `data/companion.db`; `:memory:` for tests). |
| `COMPANION_ITUNES_XML` | Optional `Library.xml` / `iTunes Music Library.xml` playlist import. |
| `COMPANION_FFMPEG` | Optional ffmpeg executable (default `ffmpeg` on `PATH`). |

## Connect from Carozerra Desktop

1. Keep the companion server running on your PC (or NAS).
2. Open Carozerra Desktop → **Library** drawer → **Subsonic** panel.
3. Enter **Server URL** `http://127.0.0.1:4533` (or your WAN/Tailscale URL).
4. Enter **Username** / **Password** from `COMPANION_USER` / `COMPANION_PASS` — or use **API key** mode with `COMPANION_API_KEY`.
5. Click **Test Connection** → **Save**, then open a playlist or search.

## Connect from iPhone / CarPlay (`Aura`) or `aurral-pocket`

1. Make sure your phone and PC are on the same Wi-Fi/LAN and allow port `4533` through Windows Firewall / macOS firewall.
2. Use the **LAN URL** printed by the companion CLI, e.g. `http://192.168.1.20:4533`.
3. In **Aura** add a Subsonic server with that URL and the same `COMPANION_USER` / `COMPANION_PASS` (Aura negotiates `u/t/s`, `f=json`, `getArtists`, `getAlbumList2`, `getPlaylists`, `getLyricsBySongId`, and `stream`).
4. In **aurral-pocket** use either `u/t/s` or the `apiKey` mode with `COMPANION_API_KEY`.
5. For remote access outside your LAN, point your router / Tailscale / reverse proxy at `http://<your-host>:4533` and use that HTTPS URL as the server URL.

## Optional ffmpeg Transcoding

Raw lossless playback and HTTP `206` Range seeking work without ffmpeg. To enable MP3/AAC transcoding for bitrate-capped streams or iOS-unplayable formats, install `ffmpeg` on `PATH` (or set `COMPANION_FFMPEG` to its full path). If ffmpeg is unavailable, the server safely falls back to raw files.

## Development & Tests

```powershell
pnpm --filter @carozerra/companion typecheck
pnpm --filter @carozerra/companion lint
pnpm --filter @carozerra/companion test
```

The test suite spins up the Hono server on an ephemeral localhost port with synthetic WAV/cover/LRC/iTunes-XML fixtures and verifies JSON + XML contracts, all auth modes, HTTP `206` Range streaming, cover art, scrobbling, `.m4p` skipping, and a full round-trip through `@carozerra/core`'s `SubsonicProvider`.

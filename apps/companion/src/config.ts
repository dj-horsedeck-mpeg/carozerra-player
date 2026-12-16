import path from "node:path";

export interface CompanionConfig {
  /** TCP port; 0 picks an ephemeral port (handy for tests). */
  port: number;
  /** Bind address. Use `0.0.0.0` so phones / CarPlay devices on the LAN can reach it. */
  host: string;
  /** Folders scanned for local audio files. */
  musicDirs: string[];
  /** Subsonic token/password username (required unless only apiKey auth is used). */
  user: string;
  /** Subsonic token/password password. */
  pass: string;
  /** Optional OpenSubsonic `apiKeyAuthentication` key. */
  apiKey: string | null;
  /** SQLite database file path, or `:memory:`. */
  dbPath: string;
  /** Optional iTunes `Library.xml` / `iTunes Music Library.xml` path. */
  itunesXml: string | null;
  /** ffmpeg executable used for optional transcoding. */
  ffmpegPath: string;
  /** Rescan music folders at startup. */
  scanOnStart: boolean;
}

function splitDirs(raw: string | undefined): string[] {
  return String(raw ?? "")
    .split(/[;,\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => path.resolve(part));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CompanionConfig {
  const portRaw = Number(env.COMPANION_PORT ?? "4533");
  const port = Number.isFinite(portRaw) && portRaw >= 0 ? Math.round(portRaw) : 4533;
  const user = String(env.COMPANION_USER ?? "").trim();
  const pass = String(env.COMPANION_PASS ?? "");
  const apiKey = String(env.COMPANION_API_KEY ?? "").trim() || null;
  if (!apiKey && (!user || !pass)) {
    throw new Error(
      "No companion credentials configured. Set COMPANION_USER and COMPANION_PASS, or COMPANION_API_KEY."
    );
  }
  const musicDirs = splitDirs(env.COMPANION_MUSIC_DIRS);
  const dbPathRaw = String(env.COMPANION_DB_PATH ?? "").trim();
  const dbPath =
    dbPathRaw === ":memory:"
      ? ":memory:"
      : dbPathRaw
        ? path.resolve(dbPathRaw)
        : path.resolve("data/companion.db");
  const itunesXml = String(env.COMPANION_ITUNES_XML ?? "").trim() || null;
  return {
    port,
    host: String(env.COMPANION_HOST ?? "0.0.0.0").trim() || "0.0.0.0",
    musicDirs,
    user,
    pass,
    apiKey,
    dbPath,
    itunesXml: itunesXml ? path.resolve(itunesXml) : null,
    ffmpegPath: String(env.COMPANION_FFMPEG ?? "ffmpeg").trim() || "ffmpeg",
    scanOnStart: String(env.COMPANION_SCAN_ON_START ?? "1") !== "0",
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFile } from "music-metadata";
import { nowIso, queryAll, queryGet, queryRun, type CompanionDb, type TrackRow } from "../db.js";
import { parseItunesLibraryXml } from "./itunes-xml.js";

export const SUPPORTED_AUDIO_EXT = new Set([
  ".mp3",
  ".m4a",
  ".flac",
  ".wav",
  ".ogg",
  ".opus",
  ".aac",
  ".aiff",
  ".aif",
  ".wma",
  ".ape",
  ".wv",
  ".dsf",
]);

/** FairPlay DRM files are intentionally never indexed or served. */
export const DRM_EXT = new Set([".m4p"]);

export const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".aac": "audio/aac",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
  ".wma": "audio/x-ms-wma",
  ".ape": "audio/x-ape",
  ".wv": "audio/wavpack",
  ".dsf": "audio/dsf",
};

/** Formats iOS / CarPlay cannot decode directly and should be transcoded to MP3. */
export const IOS_UNPLAYABLE_EXT = new Set([".ogg", ".opus", ".wma", ".ape", ".wv", ".dsf"]);

const COVER_NAMES = [
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "folder.jpg",
  "folder.jpeg",
  "folder.png",
  "front.jpg",
  "front.png",
];

export function hashId(prefix: string, ...parts: string[]): string {
  const hash = crypto.createHash("md5").update(parts.join("\u0000")).digest("hex");
  return `${prefix}-${hash.slice(0, 16)}`;
}

export function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function findFolderCover(dir: string): string | null {
  for (const name of COVER_NAMES) {
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore missing cover
    }
  }
  return null;
}

export function readFolderCoverBytes(dir: string): { mime: string; data: Buffer } | null {
  const cover = findFolderCover(dir);
  if (!cover) return null;
  try {
    const data = fs.readFileSync(cover);
    const ext = path.extname(cover).toLowerCase();
    const mime = ext === ".png" ? "image/png" : "image/jpeg";
    return { mime, data };
  } catch {
    return null;
  }
}

export async function readEmbeddedCover(
  filePath: string
): Promise<{ mime: string; data: Buffer } | null> {
  try {
    const meta = await parseFile(filePath, { duration: false });
    const pic = meta.common.picture?.[0];
    if (!pic?.data || !pic.data.length) return null;
    return {
      mime: pic.format || "image/jpeg",
      data: Buffer.from(pic.data),
    };
  } catch {
    return null;
  }
}

function readSidecarLyrics(filePath: string): string | null {
  const parsed = path.parse(filePath);
  const lrcPath = path.join(parsed.dir, `${parsed.name}.lrc`);
  try {
    if (fs.statSync(lrcPath).isFile()) {
      const text = fs.readFileSync(lrcPath, "utf8").trim();
      return text || null;
    }
  } catch {
    // no sidecar lyrics
  }
  return null;
}

function collectFiles(rootDirs: string[]): { files: string[]; skippedDrm: number } {
  const files: string[] = [];
  let skippedDrm = 0;
  const seen = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > 32) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DRM_EXT.has(ext)) {
          skippedDrm++;
          continue;
        }
        if (!SUPPORTED_AUDIO_EXT.has(ext)) continue;
        const key = normalizePathKey(full);
        if (seen.has(key)) continue;
        seen.add(key);
        files.push(full);
      }
    }
  };

  for (const dir of rootDirs) {
    const resolved = path.resolve(dir);
    try {
      if (fs.statSync(resolved).isDirectory()) walk(resolved, 0);
    } catch {
      // missing music folder — skip
    }
  }
  return { files, skippedDrm };
}

interface ScannedTrack {
  id: string;
  path: string;
  title: string;
  artist: string;
  artist_id: string;
  album: string;
  album_id: string;
  album_artist: string;
  genre: string | null;
  year: number | null;
  track_number: number | null;
  disc_number: number | null;
  duration_ms: number;
  bitrate: number | null;
  sample_rate: number | null;
  channels: number | null;
  suffix: string;
  content_type: string;
  size: number;
  mtime_ms: number;
  cover_path: string | null;
  lyrics: string | null;
  created_at: string;
}

function fallbackTitleArtist(filePath: string): { title: string; artist: string } {
  const base = path.basename(filePath, path.extname(filePath));
  const dash = /^(.+?)\s+-\s+(.+)$/.exec(base);
  if (dash) return { artist: dash[1]!.trim(), title: dash[2]!.trim() };
  return { artist: "Unknown Artist", title: base };
}

async function scanFile(filePath: string): Promise<ScannedTrack> {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const suffix = ext.replace(/^\./, "");
  const fallback = fallbackTitleArtist(filePath);

  let title = fallback.title;
  let artist = fallback.artist;
  let album = "Unknown Album";
  let albumArtist = artist;
  let genre: string | null = null;
  let year: number | null = null;
  let trackNumber: number | null = null;
  let discNumber: number | null = null;
  let durationMs = 0;
  let bitrate: number | null = null;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let embeddedLyrics: string | null = null;

  try {
    const meta = await parseFile(filePath, { duration: true });
    const common = meta.common;
    const format = meta.format;
    title = common.title?.trim() || title;
    artist =
      common.artist?.trim() ||
      common.artists?.filter(Boolean).join(", ") ||
      fallback.artist;
    album = common.album?.trim() || album;
    albumArtist = common.albumArtist?.trim() || artist;
    genre = common.genres?.filter(Boolean).join(", ") || null;
    year = common.year && common.year > 0 ? common.year : null;
    trackNumber = common.trackNumber ?? null;
    discNumber = common.discNumber ?? null;
    durationMs = format.duration ? Math.max(0, Math.round(format.duration * 1000)) : 0;
    bitrate = format.bitrate ? Math.round(format.bitrate / 1000) : null;
    sampleRate = format.sampleRate || null;
    channels = format.numberOfChannels || null;

    const rawLyrics = common.lyrics as unknown;
    if (Array.isArray(rawLyrics)) {
      embeddedLyrics =
        rawLyrics
          .map((item) => {
            if (typeof item === "string") return item;
            const text = (item as { text?: unknown })?.text;
            return typeof text === "string" ? text : "";
          })
          .filter(Boolean)
          .join("\n") || null;
    } else if (typeof rawLyrics === "string" && rawLyrics.trim()) {
      embeddedLyrics = rawLyrics.trim();
    }
  } catch {
    // Fall back to filename metadata for corrupt/unsupported containers.
  }

  const lyrics = readSidecarLyrics(filePath) ?? embeddedLyrics;
  const artistId = hashId("ar", artist.trim().toLowerCase());
  const albumId = hashId("al", albumArtist.trim().toLowerCase(), album.trim().toLowerCase());

  return {
    id: hashId("tr", normalizePathKey(filePath)),
    path: path.resolve(filePath),
    title,
    artist,
    artist_id: artistId,
    album,
    album_id: albumId,
    album_artist: albumArtist,
    genre,
    year,
    track_number: trackNumber,
    disc_number: discNumber,
    duration_ms: durationMs,
    bitrate,
    sample_rate: sampleRate,
    channels,
    suffix,
    content_type: MIME_BY_EXT[ext] ?? "application/octet-stream",
    size: stat.size,
    mtime_ms: Math.round(stat.mtimeMs),
    cover_path: findFolderCover(path.dirname(filePath)),
    lyrics,
    created_at: nowIso(),
  };
}

export interface ScanResult {
  tracks: number;
  playlists: number;
  skippedDrm: number;
  removed: number;
}

export async function scanLibrary(
  db: CompanionDb,
  options: { musicDirs: string[]; itunesXml?: string | null }
): Promise<ScanResult> {
  const { files, skippedDrm } = collectFiles(options.musicDirs);
  const scanned: ScannedTrack[] = [];
  for (const file of files) {
    try {
      scanned.push(await scanFile(file));
    } catch {
      // Skip unreadable files without aborting the rest of the scan.
    }
  }

  const existing = queryAll<{ id: string; path: string }>(db, "SELECT id, path FROM tracks");
  const seenIds = new Set(scanned.map((t) => t.id));
  let removed = 0;

  db.exec("BEGIN");
  try {
    for (const old of existing) {
      if (!seenIds.has(old.id)) {
        queryRun(db, "DELETE FROM tracks WHERE id = ?", old.id);
        removed++;
      }
    }
    for (const track of scanned) {
      queryRun(
        db,
        `INSERT INTO tracks (
          id, path, title, artist, artist_id, album, album_id, album_artist, genre,
          year, track_number, disc_number, duration_ms, bitrate, sample_rate, channels,
          suffix, content_type, size, mtime_ms, cover_path, lyrics, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          id = excluded.id,
          title = excluded.title,
          artist = excluded.artist,
          artist_id = excluded.artist_id,
          album = excluded.album,
          album_id = excluded.album_id,
          album_artist = excluded.album_artist,
          genre = excluded.genre,
          year = excluded.year,
          track_number = excluded.track_number,
          disc_number = excluded.disc_number,
          duration_ms = excluded.duration_ms,
          bitrate = excluded.bitrate,
          sample_rate = excluded.sample_rate,
          channels = excluded.channels,
          suffix = excluded.suffix,
          content_type = excluded.content_type,
          size = excluded.size,
          mtime_ms = excluded.mtime_ms,
          cover_path = excluded.cover_path,
          lyrics = excluded.lyrics`,
        track.id,
        track.path,
        track.title,
        track.artist,
        track.artist_id,
        track.album,
        track.album_id,
        track.album_artist,
        track.genre,
        track.year,
        track.track_number,
        track.disc_number,
        track.duration_ms,
        track.bitrate,
        track.sample_rate,
        track.channels,
        track.suffix,
        track.content_type,
        track.size,
        track.mtime_ms,
        track.cover_path,
        track.lyrics,
        track.created_at
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  let playlists = 0;
  const xmlCandidates = new Set<string>();
  if (options.itunesXml) xmlCandidates.add(path.resolve(options.itunesXml));
  for (const dir of options.musicDirs) {
    const resolved = path.resolve(dir);
    xmlCandidates.add(path.join(resolved, "iTunes Music Library.xml"));
    xmlCandidates.add(path.join(resolved, "Library.xml"));
  }
  for (const xmlPath of xmlCandidates) {
    try {
      if (fs.statSync(xmlPath).isFile()) {
        playlists += importItunesPlaylists(db, xmlPath);
      }
    } catch {
      // optional iTunes import — ignore missing/unreadable files
    }
  }

  return { tracks: scanned.length, playlists, skippedDrm, removed };
}

/** Import iTunes playlists by matching XML track file paths (or metadata) to scanned tracks. */
export function importItunesPlaylists(db: CompanionDb, xmlPath: string): number {
  const xml = fs.readFileSync(xmlPath, "utf8");
  const parsed = parseItunesLibraryXml(xml);
  const rows = queryAll<TrackRow>(db, "SELECT * FROM tracks");
  const byPath = new Map<string, string>();
  const byMeta = new Map<string, string>();
  for (const row of rows) {
    byPath.set(normalizePathKey(row.path), row.id);
    const key = `${row.title}\u0000${row.artist}\u0000${row.album}`.toLowerCase();
    byMeta.set(key, row.id);
  }

  const xmlTrackToDbId = new Map<string, string>();
  for (const [xmlId, track] of parsed.tracks) {
    if (track.drmProtected) continue;
    const pathMatch = byPath.get(normalizePathKey(track.filePath));
    if (pathMatch) {
      xmlTrackToDbId.set(xmlId, pathMatch);
      continue;
    }
    const metaKey = `${track.name}\u0000${track.artist}\u0000${track.album}`.toLowerCase();
    const metaMatch = byMeta.get(metaKey);
    if (metaMatch) xmlTrackToDbId.set(xmlId, metaMatch);
  }

  let imported = 0;
  for (const playlist of parsed.playlists) {
    const trackIds = playlist.trackIds
      .map((id) => xmlTrackToDbId.get(id))
      .filter((id): id is string => Boolean(id));
    if (!trackIds.length) continue;

    const existing = queryGet<{ id: number }>(
      db,
      "SELECT id FROM playlists WHERE name = ? AND owner = 'itunes'",
      playlist.name
    );
    const stamp = nowIso();
    let playlistId: number;
    if (existing) {
      playlistId = existing.id;
      queryRun(db, "UPDATE playlists SET changed = ? WHERE id = ?", stamp, playlistId);
      queryRun(db, "DELETE FROM playlist_tracks WHERE playlist_id = ?", playlistId);
    } else {
      db.prepare(
        "INSERT INTO playlists (name, comment, owner, public, created, changed) VALUES (?, ?, 'itunes', 0, ?, ?)"
      ).run(playlist.name, "Imported from iTunes Library.xml", stamp, stamp);
      playlistId = Number(
        queryGet<{ id: number }>(db, "SELECT last_insert_rowid() AS id")?.id ?? 0
      );
    }
    trackIds.forEach((trackId, idx) => {
      queryRun(
        db,
        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
        playlistId,
        trackId,
        idx
      );
    });
    imported++;
  }
  return imported;
}

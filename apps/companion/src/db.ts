import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type CompanionDb = DatabaseSync;

export interface TrackRow {
  id: string;
  path: string;
  title: string;
  artist: string;
  artist_id: string;
  album: string;
  album_id: string;
  album_artist: string | null;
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
  play_count: number;
  last_played: string | null;
}

export interface PlaylistRow {
  id: number;
  name: string;
  comment: string | null;
  owner: string;
  public: number;
  created: string;
  changed: string;
}

export interface PlaylistTrackRow extends TrackRow {
  position: number;
}

export interface AlbumAggregateRow {
  album_id: string;
  album: string;
  artist: string;
  artist_id: string;
  album_artist: string | null;
  year: number | null;
  genre: string | null;
  song_count: number;
  duration_ms: number;
  play_count: number;
  last_played: string | null;
  created_at: string;
}

export interface ArtistAggregateRow {
  artist_id: string;
  artist: string;
  album_count: number;
}

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  artist_id TEXT NOT NULL,
  album TEXT NOT NULL,
  album_id TEXT NOT NULL,
  album_artist TEXT,
  genre TEXT,
  year INTEGER,
  track_number INTEGER,
  disc_number INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  bitrate INTEGER,
  sample_rate INTEGER,
  channels INTEGER,
  suffix TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  cover_path TEXT,
  lyrics TEXT,
  created_at TEXT NOT NULL,
  play_count INTEGER NOT NULL DEFAULT 0,
  last_played TEXT
);

CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album_id);
CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist_id);

CREATE TABLE IF NOT EXISTS stars (
  item_id TEXT PRIMARY KEY,
  item_type TEXT NOT NULL,
  starred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ratings (
  track_id TEXT PRIMARY KEY,
  rating INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  comment TEXT,
  owner TEXT NOT NULL,
  public INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  changed TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, position)
);

CREATE TABLE IF NOT EXISTS play_queue (
  user TEXT PRIMARY KEY,
  current_id TEXT,
  position_ms INTEGER NOT NULL DEFAULT 0,
  changed TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS play_queue_tracks (
  user TEXT NOT NULL,
  idx INTEGER NOT NULL,
  track_id TEXT NOT NULL,
  PRIMARY KEY (user, idx)
);
`;

export function openCompanionDb(dbPath: string): CompanionDb {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(SCHEMA);
  return db;
}

export function queryAll<T>(
  db: CompanionDb,
  sql: string,
  ...params: Array<string | number | null>
): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function queryGet<T>(
  db: CompanionDb,
  sql: string,
  ...params: Array<string | number | null>
): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function queryRun(
  db: CompanionDb,
  sql: string,
  ...params: Array<string | number | null>
): void {
  db.prepare(sql).run(...params);
}

export function nowIso(): string {
  return new Date().toISOString();
}

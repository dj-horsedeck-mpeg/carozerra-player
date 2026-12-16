import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import type { CompanionConfig } from "./config.js";
import {
  nowIso,
  openCompanionDb,
  queryAll,
  queryGet,
  queryRun,
  type AlbumAggregateRow,
  type ArtistAggregateRow,
  type CompanionDb,
  type PlaylistRow,
  type PlaylistTrackRow,
  type TrackRow,
} from "./db.js";
import {
  IOS_UNPLAYABLE_EXT,
  readEmbeddedCover,
  readFolderCoverBytes,
  scanLibrary,
  type ScanResult,
} from "./media/scanner.js";
import { authenticateSubsonic, md5Hex } from "./subsonic/auth.js";
import {
  failedEnvelope,
  okEnvelope,
  toSubsonicXml,
  OPENSUBSONIC_VERSION,
} from "./subsonic/xml.js";

type ParamBag = Record<string, string[]>;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers":
    "Accept-Ranges, Content-Range, Content-Length, Content-Type, Content-Disposition",
};

const IGNORED_ARTICLES = "The El La Los Las Le Les";

function param(bag: ParamBag, key: string, fallback = ""): string {
  return bag[key]?.[0] ?? fallback;
}

function paramList(bag: ParamBag, key: string): string[] {
  const values = bag[key] ?? [];
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}

async function collectParams(c: Context): Promise<ParamBag> {
  const bag: ParamBag = {};
  const push = (key: string, value: string): void => {
    (bag[key] ??= []).push(value);
  };
  const url = new URL(c.req.url);
  for (const [key, value] of url.searchParams) push(key, value);

  if (c.req.method === "POST" || c.req.method === "PUT") {
    const contentType = c.req.header("content-type") ?? "";
    if (
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data")
    ) {
      try {
        const body = await c.req.parseBody();
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === "string") push(key, value);
          else if (Array.isArray(value)) {
            for (const item of value) {
              if (typeof item === "string") push(key, item);
            }
          }
        }
      } catch {
        // ignore malformed form bodies; query params still apply
      }
    }
  }
  return bag;
}

function sendEnvelope(
  c: Context,
  envelope: Record<string, unknown>,
  bag: ParamBag
): Response {
  if (param(bag, "f").toLowerCase() === "json") {
    return c.json({ "subsonic-response": envelope });
  }
  return c.body(toSubsonicXml(envelope), 200, {
    "Content-Type": "application/xml; charset=utf-8",
  });
}

function sendError(
  c: Context,
  bag: ParamBag,
  code: number,
  message: string
): Response {
  return sendEnvelope(c, failedEnvelope(code, message), bag);
}

function parseDurationSeconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000));
}

function songJson(
  row: TrackRow,
  stars: Map<string, string>,
  ratings: Map<string, number>
): Record<string, unknown> {
  const starred = stars.get(row.id);
  const rating = ratings.get(row.id);
  return {
    id: row.id,
    parent: row.album_id,
    isDir: false,
    title: row.title,
    album: row.album,
    artist: row.artist,
    artists: [{ id: row.artist_id, name: row.artist }],
    albumArtist: row.album_artist ?? row.artist,
    artistId: row.artist_id,
    albumId: row.album_id,
    track: row.track_number ?? undefined,
    discNumber: row.disc_number ?? undefined,
    year: row.year ?? undefined,
    genre: row.genre ?? undefined,
    coverArt: row.album_id,
    duration: parseDurationSeconds(row.duration_ms),
    bitRate: row.bitrate ?? undefined,
    sampleRate: row.sample_rate ?? undefined,
    channelCount: row.channels ?? undefined,
    suffix: row.suffix,
    contentType: row.content_type,
    size: row.size,
    mediaType: "song",
    type: "music",
    playCount: row.play_count,
    created: row.created_at,
    starred: starred ?? undefined,
    userRating: rating ?? undefined,
  };
}

function albumJson(agg: AlbumAggregateRow, stars: Map<string, string>): Record<string, unknown> {
  const starred = stars.get(agg.album_id);
  return {
    id: agg.album_id,
    name: agg.album,
    artist: agg.artist,
    artistId: agg.artist_id,
    coverArt: agg.album_id,
    songCount: agg.song_count,
    duration: parseDurationSeconds(agg.duration_ms),
    year: agg.year ?? undefined,
    genre: agg.genre ?? undefined,
    playCount: agg.play_count,
    created: agg.created_at,
    starred: starred ?? undefined,
  };
}

function artistJson(row: ArtistAggregateRow, stars: Map<string, string>): Record<string, unknown> {
  const starred = stars.get(row.artist_id);
  return {
    id: row.artist_id,
    name: row.artist,
    coverArt: row.artist_id,
    albumCount: row.album_count,
    starred: starred ?? undefined,
  };
}

const ALBUM_AGG_SQL = `
  SELECT
    album_id,
    MIN(album) AS album,
    COALESCE(MIN(album_artist), MIN(artist)) AS artist,
    MIN(artist_id) AS artist_id,
    MAX(album_artist) AS album_artist,
    MAX(year) AS year,
    MIN(genre) AS genre,
    COUNT(*) AS song_count,
    COALESCE(SUM(duration_ms), 0) AS duration_ms,
    COALESCE(SUM(play_count), 0) AS play_count,
    MAX(last_played) AS last_played,
    MIN(created_at) AS created_at
  FROM tracks
  GROUP BY album_id
`;

const ARTIST_AGG_SQL = `
  SELECT
    artist_id,
    MIN(artist) AS artist,
    COUNT(DISTINCT album_id) AS album_count
  FROM tracks
  GROUP BY artist_id
`;

interface Catalog {
  tracks: Map<string, TrackRow>;
  stars: Map<string, string>;
  ratings: Map<string, number>;
}

function loadCatalog(db: CompanionDb): Catalog {
  const tracks = new Map<string, TrackRow>();
  for (const row of queryAll<TrackRow>(db, "SELECT * FROM tracks")) {
    tracks.set(row.id, row);
  }
  const stars = new Map<string, string>();
  for (const row of queryAll<{ item_id: string; starred_at: string }>(
    db,
    "SELECT item_id, starred_at FROM stars"
  )) {
    stars.set(row.item_id, row.starred_at);
  }
  const ratings = new Map<string, number>();
  for (const row of queryAll<{ track_id: string; rating: number }>(
    db,
    "SELECT track_id, rating FROM ratings"
  )) {
    ratings.set(row.track_id, row.rating);
  }
  return { tracks, stars, ratings };
}

function firstLetter(name: string): string {
  const stripped = name.replace(/^(the|el|la|los|las|le|les|a|an)\s+/i, "").trim();
  const letter = stripped.charAt(0).toUpperCase();
  return /^[A-Z]$/.test(letter) ? letter : "#";
}

function indexedArtists(
  rows: ArtistAggregateRow[],
  stars: Map<string, string>
): Array<Record<string, unknown>> {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const letter = firstLetter(row.artist);
    const list = groups.get(letter) ?? [];
    list.push(artistJson(row, stars));
    groups.set(letter, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "#" ? 1 : b === "#" ? -1 : a.localeCompare(b)))
    .map(([name, artist]) => ({
      name,
      artist: artist.sort((a, b) =>
        String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" })
      ),
    }));
}

function playlistSummaryJson(
  db: CompanionDb,
  row: PlaylistRow
): Record<string, unknown> {
  const stats = queryGet<{ song_count: number; duration_ms: number; first_album: string | null }>(
    db,
    `SELECT
       COUNT(pt.track_id) AS song_count,
       COALESCE(SUM(t.duration_ms), 0) AS duration_ms,
       (SELECT t2.album_id FROM playlist_tracks pt2
          JOIN tracks t2 ON t2.id = pt2.track_id
          WHERE pt2.playlist_id = ?
          ORDER BY pt2.position LIMIT 1) AS first_album
     FROM playlist_tracks pt
     JOIN tracks t ON t.id = pt.track_id
     WHERE pt.playlist_id = ?`,
    row.id,
    row.id
  );
  return {
    id: String(row.id),
    name: row.name,
    comment: row.comment ?? undefined,
    owner: row.owner,
    public: Boolean(row.public),
    created: row.created,
    changed: row.changed,
    songCount: stats?.song_count ?? 0,
    duration: parseDurationSeconds(stats?.duration_ms ?? 0),
    coverArt: stats?.first_album ?? undefined,
  };
}

function playlistDetailJson(
  db: CompanionDb,
  row: PlaylistRow,
  stars: Map<string, string>,
  ratings: Map<string, number>
): Record<string, unknown> {
  const tracks = queryAll<PlaylistTrackRow>(
    db,
    `SELECT t.*, pt.position AS position
     FROM playlist_tracks pt
     JOIN tracks t ON t.id = pt.track_id
     WHERE pt.playlist_id = ?
     ORDER BY pt.position`,
    row.id
  );
  return {
    ...playlistSummaryJson(db, row),
    entry: tracks.map((track) => songJson(track, stars, ratings)),
  };
}

function parseLrc(text: string): {
  synced: boolean;
  line: Array<{ start?: number; value: string }>;
} {
  const rawLines = text.split(/\r?\n/);
  const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const timed: Array<{ start: number; value: string }> = [];
  const plain: Array<{ value: string }> = [];
  for (const raw of rawLines) {
    const value = raw.replace(tagRe, "").trim();
    tagRe.lastIndex = 0;
    const tags: RegExpExecArray[] = [];
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(raw)) !== null) tags.push(match);
    tagRe.lastIndex = 0;
    if (!tags.length) {
      if (value) plain.push({ value });
      continue;
    }
    const minutes = Number(tags[0]![1] ?? 0);
    const seconds = Number(tags[0]![2] ?? 0);
    const fractionRaw = tags[0]![3] ?? "";
    const fraction = fractionRaw
      ? Number(fractionRaw) * (fractionRaw.length === 3 ? 1 : fractionRaw.length === 2 ? 10 : 100)
      : 0;
    timed.push({ start: minutes * 60_000 + seconds * 1000 + fraction, value });
  }
  if (timed.length) return { synced: true, line: timed };
  if (plain.length) return { synced: false, line: plain };
  return { synced: false, line: text.trim() ? [{ value: text.trim() }] : [] };
}

function likeContains(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function checkFfmpeg(ffmpegPath: string): boolean {
  try {
    const probe = spawnSync(ffmpegPath, ["-version"], {
      stdio: "ignore",
      timeout: 3_000,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function parseRangeHeader(
  header: string | undefined,
  size: number
): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return "invalid";
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isFinite(start) || start < 0 || start >= size) return "invalid";
  const end = endRaw ? Math.min(size - 1, Number(endRaw)) : size - 1;
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end };
}

function safeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 180) || "track";
}

export interface CompanionAppOptions {
  db: CompanionDb;
  config: CompanionConfig;
  /** Optional override for tests (defaults to probing `ffmpeg -version`). */
  ffmpegAvailable?: () => boolean;
}

export interface CompanionApp {
  app: Hono;
  db: CompanionDb;
  config: CompanionConfig;
  scan: () => Promise<ScanResult>;
}

export function createCompanionApp(options: CompanionAppOptions): CompanionApp {
  const { db, config } = options;
  let ffmpegProbe: boolean | null = null;
  const ffmpegAvailable = (): boolean => {
    if (options.ffmpegAvailable) return options.ffmpegAvailable();
    if (ffmpegProbe === null) ffmpegProbe = checkFfmpeg(config.ffmpegPath);
    return ffmpegProbe;
  };

  const app = new Hono();

  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    await next();
    for (const [key, value] of Object.entries(CORS_HEADERS)) {
      c.res.headers.set(key, value);
    }
  });

  app.get("/", (c) =>
    c.json({
      name: "Carozerra Companion",
      openSubsonic: true,
      version: OPENSUBSONIC_VERSION,
      companionVersion: "0.1.0",
      hint: "Connect with any Subsonic / OpenSubsonic 1.16.1 client at /rest/ping.view",
    })
  );

  app.get("/health", (c) => {
    const count = queryGet<{ count: number }>(db, "SELECT COUNT(*) AS count FROM tracks");
    return c.json({ ok: true, tracks: count?.count ?? 0 });
  });

  function serveRawTrack(
    row: TrackRow,
    rangeHeader: string | undefined,
    attachment: boolean
  ): Response {
    const size = row.size;
    const range = parseRangeHeader(rangeHeader, size);
    if (range === "invalid") {
      return new Response("Requested range not satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${size}`,
          "Accept-Ranges": "bytes",
        },
      });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const length = Math.max(0, end - start + 1);
    const headers: Record<string, string> = {
      "Content-Type": row.content_type,
      "Content-Length": String(length),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    const fileName = safeFilename(`${row.artist} - ${row.title}.${row.suffix}`);
    headers["Content-Disposition"] = `${attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(fileName)}`;
    const nodeStream = createReadStream(row.path, { start, end });
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;
    return new Response(webStream, {
      status: range ? 206 : 200,
      headers,
    });
  }

  function handleStream(c: Context, bag: ParamBag, row: TrackRow): Response {
    const format = param(bag, "format", "raw").toLowerCase();
    const maxBitRateRaw = Number(param(bag, "maxBitRate", "0"));
    const maxBitRate = Number.isFinite(maxBitRateRaw) && maxBitRateRaw > 0 ? Math.round(maxBitRateRaw) : 0;
    const timeOffsetRaw = Number(param(bag, "timeOffset", "0"));
    const timeOffset = Number.isFinite(timeOffsetRaw) && timeOffsetRaw > 0 ? timeOffsetRaw : 0;
    const wantsFormat = format !== "" && format !== "raw";
    const iosNeedsTranscode =
      IOS_UNPLAYABLE_EXT.has(`.${row.suffix.toLowerCase()}`) &&
      (wantsFormat || maxBitRate > 0);
    const wantsTranscode = wantsFormat || maxBitRate > 0 || iosNeedsTranscode;

    if (wantsTranscode && ffmpegAvailable()) {
      const codecTarget = format === "aac" ? "aac" : "mp3";
      const bitrate = maxBitRate || 192;
      const args: string[] = ["-hide_banner", "-loglevel", "error"];
      if (timeOffset > 0) args.push("-ss", String(timeOffset));
      args.push("-i", row.path, "-vn", "-map", "0:a:0");
      if (codecTarget === "aac") {
        args.push("-c:a", "aac", "-b:a", `${bitrate}k`, "-f", "adts", "pipe:1");
      } else {
        args.push("-c:a", "libmp3lame", "-b:a", `${bitrate}k`, "-f", "mp3", "pipe:1");
      }
      const child = spawn(config.ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"] });
      const webStream = Readable.toWeb(child.stdout) as unknown as ReadableStream;
      return new Response(webStream, {
        status: 200,
        headers: {
          "Content-Type": codecTarget === "aac" ? "audio/aac" : "audio/mpeg",
          "Cache-Control": "no-store",
          "Accept-Ranges": "none",
          "X-Carozerra-Transcode": `${codecTarget}@${bitrate}k`,
        },
      });
    }

    // Raw / direct play: full HTTP Range support.
    return serveRawTrack(row, c.req.header("range"), false);
  }

  function handleCoverArt(c: Context, bag: ParamBag, id: string): Response {
    const catalog = loadCatalog(db);
    let row = catalog.tracks.get(id);
    if (!row) {
      const albumTrack = queryAll<TrackRow>(
        db,
        "SELECT * FROM tracks WHERE album_id = ? ORDER BY track_number LIMIT 1",
        id
      )[0];
      row = albumTrack;
    }
    if (!row && /^\d+$/.test(id)) {
      const playlistTrack = queryAll<PlaylistTrackRow>(
        db,
        `SELECT t.*, pt.position AS position
         FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = ? ORDER BY pt.position LIMIT 1`,
        Number(id)
      )[0];
      row = playlistTrack;
    }
    if (!row) return new Response("Cover art not found", { status: 404 });

    let image: { mime: string; data: Buffer } | null = null;
    if (row.cover_path) {
      try {
        const data = fs.readFileSync(row.cover_path);
        const mime = row.cover_path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
        image = { mime, data };
      } catch {
        image = null;
      }
    }
    if (!image) {
      image = readFolderCoverBytes(path.dirname(row.path));
    }
    if (!image) {
      // Embedded cover requires async parsing; responded below by caller fallback.
      return new Response(null, { status: 204, headers: { "X-Carozerra-Cover": "async" } });
    }
    const etag = `"${md5Hex(image.data.toString("base64")).slice(0, 20)}"`;
    if (c.req.header("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } });
    }
    return new Response(new Uint8Array(image.data), {
      status: 200,
      headers: {
        "Content-Type": image.mime,
        "Content-Length": String(image.data.length),
        "Cache-Control": "public, max-age=86400",
        ETag: etag,
      },
    });
  }

  async function handleCoverArtAsync(c: Context, bag: ParamBag, id: string): Promise<Response> {
    const response = handleCoverArt(c, bag, id);
    if (response.headers.get("X-Carozerra-Cover") !== "async") return response;
    let row =
      queryGet<TrackRow>(db, "SELECT * FROM tracks WHERE id = ?", id) ??
      queryGet<TrackRow>(db, "SELECT * FROM tracks WHERE album_id = ? ORDER BY track_number LIMIT 1", id);
    if (!row && /^\d+$/.test(id)) {
      row = queryGet<TrackRow>(
        db,
        `SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = ? ORDER BY pt.position LIMIT 1`,
        Number(id)
      );
    }
    if (!row) return new Response("Cover art not found", { status: 404 });
    const embedded = await readEmbeddedCover(row.path);
    if (!embedded) return new Response("Cover art not found", { status: 404 });
    const etag = `"${md5Hex(embedded.data.toString("base64")).slice(0, 20)}"`;
    if (c.req.header("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } });
    }
    return new Response(new Uint8Array(embedded.data), {
      status: 200,
      headers: {
        "Content-Type": embedded.mime,
        "Content-Length": String(embedded.data.length),
        "Cache-Control": "public, max-age=86400",
        ETag: etag,
      },
    });
  }

  async function routeEndpoint(c: Context): Promise<Response> {
    const rawEndpoint = c.req.param("endpoint") ?? "";
    const endpoint = rawEndpoint.replace(/\.view$/i, "").toLowerCase();
    const bag = await collectParams(c);
    const auth = authenticateSubsonic(
      {
        apiKey: param(bag, "apiKey"),
        u: param(bag, "u"),
        t: param(bag, "t"),
        s: param(bag, "s"),
        p: param(bag, "p"),
      },
      config
    );
    if (!auth.ok) return sendError(c, bag, auth.code, auth.message);
    const user = auth.user;

    const catalog = loadCatalog(db);

    try {
      switch (endpoint) {
        case "ping":
          return sendEnvelope(c, okEnvelope(), bag);

        case "getlicense":
          return sendEnvelope(c, okEnvelope({ license: { valid: true } }), bag);

        case "getopensubsonicextensions":
          return sendEnvelope(
            c,
            okEnvelope({
              openSubsonicExtensions: [
                { name: "apiKeyAuthentication", versions: [1] },
                { name: "formPost", versions: [1] },
                { name: "songLyrics", versions: [1] },
                { name: "transcodeOffset", versions: [1] },
                { name: "indexBasedQueue", versions: [1] },
              ],
            }),
            bag
          );

        case "getmusicfolders":
          return sendEnvelope(
            c,
            okEnvelope({
              musicFolders: { musicFolder: [{ id: 1, name: "Music" }] },
            }),
            bag
          );

        case "getartists": {
          const artists = queryAll<ArtistAggregateRow>(db, ARTIST_AGG_SQL);
          return sendEnvelope(
            c,
            okEnvelope({
              artists: {
                ignoredArticles: IGNORED_ARTICLES,
                index: indexedArtists(artists, catalog.stars),
              },
            }),
            bag
          );
        }

        case "getindexes": {
          const artists = queryAll<ArtistAggregateRow>(db, ARTIST_AGG_SQL);
          return sendEnvelope(
            c,
            okEnvelope({
              indexes: {
                lastModified: Date.now(),
                ignoredArticles: IGNORED_ARTICLES,
                index: indexedArtists(artists, catalog.stars),
              },
            }),
            bag
          );
        }

        case "getartist": {
          const id = param(bag, "id");
          const artist = queryAll<ArtistAggregateRow>(
            db,
            `${ARTIST_AGG_SQL.replace("GROUP BY artist_id", "WHERE artist_id = ? GROUP BY artist_id")}`,
            id
          )[0];
          if (!artist) return sendError(c, bag, 70, "Artist not found");
          const albums = queryAll<AlbumAggregateRow>(
            db,
            `${ALBUM_AGG_SQL.replace("GROUP BY album_id", "WHERE artist_id = ? GROUP BY album_id ORDER BY year DESC, album ASC")}`,
            id
          );
          return sendEnvelope(
            c,
            okEnvelope({
              artist: {
                ...artistJson(artist, catalog.stars),
                album: albums.map((album) => albumJson(album, catalog.stars)),
              },
            }),
            bag
          );
        }

        case "getalbumlist2":
        case "getalbumlist": {
          const type = param(bag, "type", "newest").toLowerCase();
          const size = Math.min(Math.max(Number(param(bag, "size", "10")) || 10, 1), 500);
          const offset = Math.max(Number(param(bag, "offset", "0")) || 0, 0);
          const fromYear = Number(param(bag, "fromYear", "0")) || 0;
          const toYear = Number(param(bag, "toYear", "0")) || 0;
          const genre = param(bag, "genre").toLowerCase();
          let albums = queryAll<AlbumAggregateRow>(db, ALBUM_AGG_SQL);
          if (fromYear) albums = albums.filter((a) => (a.year ?? 0) >= fromYear);
          if (toYear) albums = albums.filter((a) => (a.year ?? 0) <= toYear);
          if (genre) {
            albums = albums.filter((a) => (a.genre ?? "").toLowerCase().includes(genre));
          }
          switch (type) {
            case "recent":
              albums.sort((a, b) => String(b.last_played ?? "").localeCompare(String(a.last_played ?? "")));
              break;
            case "frequent":
            case "highest":
              albums.sort((a, b) => b.play_count - a.play_count);
              break;
            case "alphabeticalbyname":
              albums.sort((a, b) => a.album.localeCompare(b.album, undefined, { sensitivity: "base" }));
              break;
            case "alphabeticalbyartist":
              albums.sort((a, b) =>
                a.artist.localeCompare(b.artist, undefined, { sensitivity: "base" }) ||
                a.album.localeCompare(b.album, undefined, { sensitivity: "base" })
              );
              break;
            case "starred":
              albums = albums.filter((a) => catalog.stars.has(a.album_id));
              break;
            case "random":
              albums.sort(() => Math.random() - 0.5);
              break;
            case "newest":
            default:
              albums.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
              break;
          }
          const page = albums.slice(offset, offset + size);
          const key = endpoint === "getalbumlist" ? "albumList" : "albumList2";
          return sendEnvelope(
            c,
            okEnvelope({ [key]: { album: page.map((a) => albumJson(a, catalog.stars)) } }),
            bag
          );
        }

        case "getalbum": {
          const id = param(bag, "id");
          const album = queryAll<AlbumAggregateRow>(
            db,
            `${ALBUM_AGG_SQL.replace("GROUP BY album_id", "WHERE album_id = ? GROUP BY album_id")}`,
            id
          )[0];
          if (!album) return sendError(c, bag, 70, "Album not found");
          const songs = queryAll<TrackRow>(
            db,
            "SELECT * FROM tracks WHERE album_id = ? ORDER BY disc_number, track_number, title",
            id
          );
          return sendEnvelope(
            c,
            okEnvelope({
              album: {
                ...albumJson(album, catalog.stars),
                song: songs.map((song) => songJson(song, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getsong": {
          const id = param(bag, "id");
          const row = catalog.tracks.get(id);
          if (!row) return sendError(c, bag, 70, "Song not found");
          return sendEnvelope(
            c,
            okEnvelope({ song: songJson(row, catalog.stars, catalog.ratings) }),
            bag
          );
        }

        case "search3":
        case "search2": {
          const query = [...param(bag, "query")]
            .map((char) => (char === ";" || char.charCodeAt(0) < 32 ? " " : char))
            .join("")
            .replace(/\s+/g, " ")
            .trim();
          // Bound LIKE parameters safely handle `;` and other SQL metacharacters.
          const pattern = likeContains(query);
          const songCount = Math.min(Math.max(Number(param(bag, "songCount", "20")) || 0, 0), 500);
          const songOffset = Math.max(Number(param(bag, "songOffset", "0")) || 0, 0);
          const albumCount = Math.min(Math.max(Number(param(bag, "albumCount", "20")) || 0, 0), 500);
          const albumOffset = Math.max(Number(param(bag, "albumOffset", "0")) || 0, 0);
          const artistCount = Math.min(Math.max(Number(param(bag, "artistCount", "20")) || 0, 0), 500);
          const artistOffset = Math.max(Number(param(bag, "artistOffset", "0")) || 0, 0);
          const songs =
            songCount > 0
              ? queryAll<TrackRow>(
                  db,
                  `SELECT * FROM tracks
                   WHERE title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' OR album LIKE ? ESCAPE '\\'
                   ORDER BY title COLLATE NOCASE LIMIT ? OFFSET ?`,
                  pattern,
                  pattern,
                  pattern,
                  songCount,
                  songOffset
                )
              : [];
          const albums =
            albumCount > 0
              ? queryAll<AlbumAggregateRow>(
                  db,
                  `SELECT * FROM (${ALBUM_AGG_SQL})
                   WHERE album LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\'
                   ORDER BY album COLLATE NOCASE LIMIT ? OFFSET ?`,
                  pattern,
                  pattern,
                  albumCount,
                  albumOffset
                )
              : [];
          const artists =
            artistCount > 0
              ? queryAll<ArtistAggregateRow>(
                  db,
                  `SELECT * FROM (${ARTIST_AGG_SQL})
                   WHERE artist LIKE ? ESCAPE '\\'
                   ORDER BY artist COLLATE NOCASE LIMIT ? OFFSET ?`,
                  pattern,
                  artistCount,
                  artistOffset
                )
              : [];
          const resultKey = endpoint === "search2" ? "searchResult2" : "searchResult3";
          return sendEnvelope(
            c,
            okEnvelope({
              [resultKey]: {
                song: songs.map((song) => songJson(song, catalog.stars, catalog.ratings)),
                album: albums.map((album) => albumJson(album, catalog.stars)),
                artist: artists.map((artist) => artistJson(artist, catalog.stars)),
              },
            }),
            bag
          );
        }

        case "getplaylists": {
          const rows = queryAll<PlaylistRow>(
            db,
            "SELECT * FROM playlists ORDER BY created DESC, id DESC"
          );
          return sendEnvelope(
            c,
            okEnvelope({
              playlists: { playlist: rows.map((row) => playlistSummaryJson(db, row)) },
            }),
            bag
          );
        }

        case "getplaylist": {
          const id = Number(param(bag, "id"));
          const row = Number.isFinite(id)
            ? queryGet<PlaylistRow>(db, "SELECT * FROM playlists WHERE id = ?", id)
            : undefined;
          if (!row) return sendError(c, bag, 70, "Playlist not found");
          return sendEnvelope(
            c,
            okEnvelope({
              playlist: playlistDetailJson(db, row, catalog.stars, catalog.ratings),
            }),
            bag
          );
        }

        case "createplaylist": {
          const existingId = Number(param(bag, "playlistId", "0"));
          const requestedName = param(bag, "name").trim();
          const songIds = paramList(bag, "songId").filter((id) => catalog.tracks.has(id));
          const stamp = nowIso();
          let playlistId: number;
          if (Number.isFinite(existingId) && existingId > 0) {
            const existing = queryGet<PlaylistRow>(
              db,
              "SELECT * FROM playlists WHERE id = ?",
              existingId
            );
            if (!existing) return sendError(c, bag, 70, "Playlist not found");
            playlistId = existing.id;
            queryRun(
              db,
              "UPDATE playlists SET name = ?, changed = ? WHERE id = ?",
              requestedName || existing.name,
              stamp,
              playlistId
            );
            if (bag.songId) {
              queryRun(db, "DELETE FROM playlist_tracks WHERE playlist_id = ?", playlistId);
              songIds.forEach((trackId, idx) => {
                queryRun(
                  db,
                  "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
                  playlistId,
                  trackId,
                  idx
                );
              });
            }
          } else {
            queryRun(
              db,
              "INSERT INTO playlists (name, comment, owner, public, created, changed) VALUES (?, ?, ?, 0, ?, ?)",
              requestedName || "New Playlist",
              param(bag, "comment") || null,
              auth.user === "apiKey" ? "apiKey" : user,
              stamp,
              stamp
            );
            playlistId = Number(
              queryGet<{ id: number }>(db, "SELECT last_insert_rowid() AS id")?.id ?? 0
            );
            songIds.forEach((trackId, idx) => {
              queryRun(
                db,
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
                playlistId,
                trackId,
                idx
              );
            });
          }
          const row = queryGet<PlaylistRow>(
            db,
            "SELECT * FROM playlists WHERE id = ?",
            playlistId
          );
          return sendEnvelope(
            c,
            okEnvelope({
              playlist: row
                ? playlistDetailJson(db, row, catalog.stars, catalog.ratings)
                : {},
            }),
            bag
          );
        }

        case "updateplaylist": {
          const playlistId = Number(param(bag, "playlistId"));
          const row = Number.isFinite(playlistId)
            ? queryGet<PlaylistRow>(db, "SELECT * FROM playlists WHERE id = ?", playlistId)
            : undefined;
          if (!row) return sendError(c, bag, 70, "Playlist not found");
          const name = param(bag, "name");
          const comment = param(bag, "comment");
          const pub = param(bag, "public");
          const removeIndexes = new Set(
            paramList(bag, "songIndexToRemove")
              .map((value) => Number(value))
              .filter((value) => Number.isInteger(value) && value >= 0)
          );
          const current = queryAll<{ track_id: string }>(
            db,
            "SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
            playlistId
          ).map((item) => item.track_id);
          const kept = current.filter((_, idx) => !removeIndexes.has(idx));
          const toAdd = paramList(bag, "songIdToAdd").filter((id) => catalog.tracks.has(id));
          const next = [...kept, ...toAdd];
          const stamp = nowIso();
          queryRun(
            db,
            "UPDATE playlists SET name = ?, comment = ?, public = ?, changed = ? WHERE id = ?",
            name || row.name,
            comment || row.comment,
            pub === "" ? row.public : pub === "true" || pub === "1" ? 1 : 0,
            stamp,
            playlistId
          );
          queryRun(db, "DELETE FROM playlist_tracks WHERE playlist_id = ?", playlistId);
          next.forEach((trackId, idx) => {
            queryRun(
              db,
              "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
              playlistId,
              trackId,
              idx
            );
          });
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "deleteplaylist": {
          const playlistId = Number(param(bag, "id"));
          if (Number.isFinite(playlistId)) {
            queryRun(db, "DELETE FROM playlists WHERE id = ?", playlistId);
          }
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "star":
        case "unstar": {
          const adding = endpoint === "star";
          const stamp = nowIso();
          const apply = (ids: string[], type: string): void => {
            for (const id of ids) {
              if (adding) {
                queryRun(
                  db,
                  "INSERT INTO stars (item_id, item_type, starred_at) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET starred_at = excluded.starred_at",
                  id,
                  type,
                  stamp
                );
              } else {
                queryRun(db, "DELETE FROM stars WHERE item_id = ?", id);
              }
            }
          };
          apply(paramList(bag, "id"), "track");
          apply(paramList(bag, "albumId"), "album");
          apply(paramList(bag, "artistId"), "artist");
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "setrating": {
          const id = param(bag, "id");
          const rating = Math.min(Math.max(Math.round(Number(param(bag, "rating", "0")) || 0), 0), 5);
          if (catalog.tracks.has(id)) {
            if (rating === 0) {
              queryRun(db, "DELETE FROM ratings WHERE track_id = ?", id);
            } else {
              queryRun(
                db,
                "INSERT INTO ratings (track_id, rating) VALUES (?, ?) ON CONFLICT(track_id) DO UPDATE SET rating = excluded.rating",
                id,
                rating
              );
            }
          }
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "scrobble": {
          const ids = paramList(bag, "id");
          const submission = param(bag, "submission", "true") !== "false";
          if (submission) {
            const stamp = nowIso();
            for (const id of ids) {
              if (catalog.tracks.has(id)) {
                queryRun(
                  db,
                  "UPDATE tracks SET play_count = play_count + 1, last_played = ? WHERE id = ?",
                  stamp,
                  id
                );
              }
            }
          }
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "saveplayqueue": {
          const ids = paramList(bag, "id").filter((id) => catalog.tracks.has(id));
          const current = param(bag, "current") || null;
          const position = Math.max(0, Math.round(Number(param(bag, "position", "0")) || 0));
          queryRun(
            db,
            "INSERT INTO play_queue (user, current_id, position_ms, changed) VALUES (?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET current_id = excluded.current_id, position_ms = excluded.position_ms, changed = excluded.changed",
            user,
            current,
            position,
            nowIso()
          );
          queryRun(db, "DELETE FROM play_queue_tracks WHERE user = ?", user);
          ids.forEach((trackId, idx) => {
            queryRun(
              db,
              "INSERT INTO play_queue_tracks (user, idx, track_id) VALUES (?, ?, ?)",
              user,
              idx,
              trackId
            );
          });
          return sendEnvelope(c, okEnvelope(), bag);
        }

        case "getplayqueue": {
          const queue = queryGet<{ current_id: string | null; position_ms: number; changed: string }>(
            db,
            "SELECT current_id, position_ms, changed FROM play_queue WHERE user = ?",
            user
          );
          if (!queue) {
            return sendEnvelope(
              c,
              okEnvelope({ playQueue: { entry: [] } }),
              bag
            );
          }
          const entries = queryAll<{ track_id: string }>(
            db,
            "SELECT track_id FROM play_queue_tracks WHERE user = ? ORDER BY idx",
            user
          );
          return sendEnvelope(
            c,
            okEnvelope({
              playQueue: {
                current: queue.current_id ?? undefined,
                position: queue.position_ms,
                changed: queue.changed,
                changedBy: user,
                entry: entries
                  .map((entry) => catalog.tracks.get(entry.track_id))
                  .filter((track): track is TrackRow => Boolean(track))
                  .map((track) => songJson(track, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getrandomsongs": {
          const size = Math.min(Math.max(Number(param(bag, "size", "10")) || 10, 1), 500);
          const genre = param(bag, "genre");
          const fromYear = Number(param(bag, "fromYear", "0")) || 0;
          const toYear = Number(param(bag, "toYear", "0")) || 0;
          let rows = queryAll<TrackRow>(db, "SELECT * FROM tracks");
          if (genre) rows = rows.filter((t) => (t.genre ?? "").toLowerCase().includes(genre.toLowerCase()));
          if (fromYear) rows = rows.filter((t) => (t.year ?? 0) >= fromYear);
          if (toYear) rows = rows.filter((t) => (t.year ?? 0) <= toYear);
          rows.sort(() => Math.random() - 0.5);
          return sendEnvelope(
            c,
            okEnvelope({
              randomSongs: {
                song: rows.slice(0, size).map((row) => songJson(row, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getsongsbygenre": {
          const genre = param(bag, "genre").toLowerCase();
          const count = Math.min(Math.max(Number(param(bag, "count", "50")) || 50, 1), 500);
          const offset = Math.max(Number(param(bag, "offset", "0")) || 0, 0);
          const rows = queryAll<TrackRow>(
            db,
            "SELECT * FROM tracks WHERE LOWER(COALESCE(genre, '')) LIKE ? ORDER BY title COLLATE NOCASE LIMIT ? OFFSET ?",
            `%${genre}%`,
            count,
            offset
          );
          return sendEnvelope(
            c,
            okEnvelope({
              songsByGenre: {
                song: rows.map((row) => songJson(row, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getgenres": {
          const rows = queryAll<{ genre: string; song_count: number }>(
            db,
            `SELECT genre, COUNT(*) AS song_count FROM tracks
             WHERE genre IS NOT NULL AND genre != ''
             GROUP BY genre ORDER BY genre COLLATE NOCASE`
          );
          return sendEnvelope(
            c,
            okEnvelope({
              genres: {
                genre: rows.map((row) => ({
                  value: row.genre,
                  songCount: row.song_count,
                  albumCount: 0,
                })),
              },
            }),
            bag
          );
        }

        case "getstarred2":
        case "getstarred": {
          const songs = queryAll<TrackRow>(db, "SELECT * FROM tracks")
            .filter((row) => catalog.stars.has(row.id))
            .map((row) => songJson(row, catalog.stars, catalog.ratings));
          const albums = queryAll<AlbumAggregateRow>(db, ALBUM_AGG_SQL).filter((album) =>
            catalog.stars.has(album.album_id)
          );
          const artists = queryAll<ArtistAggregateRow>(db, ARTIST_AGG_SQL).filter((artist) =>
            catalog.stars.has(artist.artist_id)
          );
          const key = endpoint === "getstarred" ? "starred" : "starred2";
          return sendEnvelope(
            c,
            okEnvelope({
              [key]: {
                song: songs,
                album: albums.map((album) => albumJson(album, catalog.stars)),
                artist: artists.map((artist) => artistJson(artist, catalog.stars)),
              },
            }),
            bag
          );
        }

        case "gettopsongs": {
          const artist = param(bag, "artist");
          const count = Math.min(Math.max(Number(param(bag, "count", "50")) || 50, 1), 500);
          const rows = queryAll<TrackRow>(
            db,
            `SELECT * FROM tracks WHERE artist LIKE ? ESCAPE '\\'
             ORDER BY play_count DESC, title COLLATE NOCASE LIMIT ?`,
            likeContains(artist),
            count
          );
          return sendEnvelope(
            c,
            okEnvelope({
              topSongs: {
                song: rows.map((row) => songJson(row, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getsimilarsongs2": {
          const id = param(bag, "id");
          const count = Math.min(Math.max(Number(param(bag, "count", "50")) || 50, 1), 500);
          const source = catalog.tracks.get(id);
          if (!source) return sendError(c, bag, 70, "Song not found");
          const rows = queryAll<TrackRow>(
            db,
            `SELECT * FROM tracks
             WHERE id != ? AND (artist_id = ? OR (genre IS NOT NULL AND genre = ?))
             ORDER BY RANDOM() LIMIT ?`,
            source.id,
            source.artist_id,
            source.genre,
            count
          );
          const key = "similarSongs2";
          return sendEnvelope(
            c,
            okEnvelope({
              [key]: {
                song: rows.map((row) => songJson(row, catalog.stars, catalog.ratings)),
              },
            }),
            bag
          );
        }

        case "getartistinfo2":
          return sendEnvelope(
            c,
            okEnvelope({
              artistInfo2: {
                biography: "",
                similarArtist: [],
                similarSong: [],
              },
            }),
            bag
          );

        case "getinternetradiostations":
          return sendEnvelope(
            c,
            okEnvelope({ internetRadioStations: { internetRadioStation: [] } }),
            bag
          );

        case "getlyrics": {
          const artist = param(bag, "artist").toLowerCase();
          const title = param(bag, "title").toLowerCase();
          const match = [...catalog.tracks.values()].find(
            (track) =>
              track.lyrics &&
              track.title.toLowerCase() === title &&
              (!artist || track.artist.toLowerCase() === artist)
          );
          if (!match?.lyrics) {
            return sendEnvelope(c, okEnvelope({ lyrics: {} }), bag);
          }
          return sendEnvelope(
            c,
            okEnvelope({
              lyrics: {
                artist: match.artist,
                title: match.title,
                value: match.lyrics,
              },
            }),
            bag
          );
        }

        case "getlyricsbysongid": {
          const id = param(bag, "id");
          const row = catalog.tracks.get(id);
          if (!row) return sendError(c, bag, 70, "Song not found");
          const structured = row.lyrics
            ? [
                {
                  displayArtist: row.artist,
                  displayTitle: row.title,
                  lang: "und",
                  ...parseLrc(row.lyrics),
                },
              ]
            : [];
          return sendEnvelope(
            c,
            okEnvelope({ lyricsList: { structuredLyrics: structured } }),
            bag
          );
        }

        case "getcoverart":
          return await handleCoverArtAsync(c, bag, param(bag, "id"));

        case "stream": {
          const row = catalog.tracks.get(param(bag, "id"));
          if (!row) return sendError(c, bag, 70, "Song not found");
          return handleStream(c, bag, row);
        }

        case "download": {
          const row = catalog.tracks.get(param(bag, "id"));
          if (!row) return sendError(c, bag, 70, "Song not found");
          return serveRawTrack(row, c.req.header("range"), true);
        }

        default:
          return sendError(c, bag, 0, `Unsupported endpoint: ${endpoint}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return sendError(c, bag, 0, message);
    }
  }

  app.all("/rest/:endpoint", routeEndpoint);

  return {
    app,
    db,
    config,
    scan: () => scanLibrary(db, { musicDirs: config.musicDirs, itunesXml: config.itunesXml }),
  };
}

export interface CompanionServer {
  url: string;
  port: number;
  app: CompanionApp;
  close: () => Promise<void>;
}

export interface StartCompanionOptions {
  config: CompanionConfig;
  /** Reuse an existing DB (useful for tests) instead of opening config.dbPath. */
  db?: CompanionDb;
  /** Scan music folders before serving. Defaults to config.scanOnStart. */
  scan?: boolean;
  ffmpegAvailable?: () => boolean;
}

export async function startCompanionServer(
  options: StartCompanionOptions
): Promise<CompanionServer> {
  const { config } = options;
  const db = options.db ?? openCompanionDb(config.dbPath);
  const companion = createCompanionApp({
    db,
    config,
    ffmpegAvailable: options.ffmpegAvailable,
  });
  if (options.scan ?? config.scanOnStart) {
    await companion.scan();
  }

  let started: ReturnType<typeof serve> | undefined;
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    started = serve(
      {
        fetch: companion.app.fetch,
        port: config.port,
        hostname: config.host,
      },
      (_info: AddressInfo) => {
        if (started) resolve(started);
      }
    );
  });
  const address = server.address();
  const port =
    address && typeof address === "object" && "port" in address ? address.port : config.port;
  const hostForUrl =
    config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  return {
    url: `http://${hostForUrl}:${port}`,
    port,
    app: companion,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err?: Error) => {
          if (err) reject(err);
          else {
            try {
              db.close();
            } catch {
              // ignore double close
            }
            resolve();
          }
        });
      }),
  };
}

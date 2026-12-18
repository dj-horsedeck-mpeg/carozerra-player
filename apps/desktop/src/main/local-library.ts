import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  ItunesDiscoveryResult,
  LocalLibrarySnapshot,
  LocalPlaylistRecord,
  LocalTrackRecord,
  LyricsPayload,
} from "@carozerra/core";
import { parseItunesLibraryXml } from "./itunes-xml.js";
import { MIME_BY_EXT, SCANNABLE_EXT, readAudioTags } from "./local-tags.js";

export interface ImportedOfflinePlaylistConfig {
  id: string;
  name: string;
  trackIds: string[];
  matchedCount: number;
  missingCount: number;
  updatedAt: string;
}

interface StoredConfig {
  folders: string[];
  looseFiles: string[];
  itunesXmlFiles: string[];
  importedPlaylists: ImportedOfflinePlaylistConfig[];
}

interface IndexedEntry {
  id: string;
  filePath: string;
  folder: string;
  record: LocalTrackRecord;
}

function stableId(filePath: string): string {
  return crypto
    .createHash("sha1")
    .update(path.resolve(filePath).toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

function parseM3uPaths(m3uPath: string): string[] {
  const dir = path.dirname(m3uPath);
  const raw = fs.readFileSync(m3uPath, "utf8");
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const resolved = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(dir, trimmed);
    out.push(resolved);
  }
  return out;
}

export function getCandidateItunesPaths(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform
): { musicDirs: string[]; xmlFiles: string[] } {
  if (platform === "darwin") {
    const p = path.posix;
    return {
      musicDirs: [
        p.join(homeDir, "Music", "iTunes", "iTunes Media", "Music"),
        p.join(homeDir, "Music", "Music", "Media.localized", "Music"),
      ],
      xmlFiles: [
        p.join(homeDir, "Music", "iTunes", "iTunes Music Library.xml"),
        p.join(homeDir, "Music", "Music", "Library.xml"),
      ],
    };
  }
  // Windows & cross-platform fallback
  return {
    musicDirs: [
      path.join(homeDir, "Music", "iTunes", "iTunes Media", "Music"),
      path.join(homeDir, "Music", "Apple Music", "Media", "Music"),
    ],
    xmlFiles: [
      path.join(homeDir, "Music", "iTunes", "iTunes Music Library.xml"),
      path.join(homeDir, "Music", "iTunes", "Library.xml"),
      path.join(homeDir, "Music", "Apple Music", "Library.xml"),
    ],
  };
}

export class LocalLibraryService {
  private server: http.Server | null = null;
  private baseUrl = "";
  private config: StoredConfig = {
    folders: [],
    looseFiles: [],
    itunesXmlFiles: [],
    importedPlaylists: [],
  };
  private entries = new Map<string, IndexedEntry>();
  private playlists: LocalPlaylistRecord[] = [];
  private drmSkippedCount = 0;

  constructor(private readonly storeFilePath: string) {
    this.loadConfig();
  }

  private loadConfig(): void {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.storeFilePath, "utf8")
      ) as Partial<StoredConfig>;
      this.config = {
        folders: Array.isArray(parsed.folders) ? parsed.folders : [],
        looseFiles: Array.isArray(parsed.looseFiles) ? parsed.looseFiles : [],
        itunesXmlFiles: Array.isArray(parsed.itunesXmlFiles)
          ? parsed.itunesXmlFiles
          : [],
        importedPlaylists: Array.isArray(parsed.importedPlaylists)
          ? parsed.importedPlaylists
          : [],
      };
    } catch {
      this.config = {
        folders: [],
        looseFiles: [],
        itunesXmlFiles: [],
        importedPlaylists: [],
      };
    }
  }

  private saveConfig(): void {
    fs.mkdirSync(path.dirname(this.storeFilePath), { recursive: true });
    fs.writeFileSync(
      this.storeFilePath,
      JSON.stringify(this.config, null, 2),
      "utf8"
    );
  }

  async startHttpServer(): Promise<string> {
    if (this.server) return this.baseUrl;
    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handleHttp(req, res));
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind local audio HTTP server"));
          return;
        }
        this.server = srv;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
    return this.baseUrl;
  }

  async stopHttpServer(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    let pathname: string;
    try {
      pathname = decodeURIComponent(
        new URL(req.url || "/", "http://127.0.0.1").pathname
      );
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request URI");
      return;
    }
    if (pathname.startsWith("/lf/")) {
      const id = pathname.slice(4);
      const entry = this.entries.get(id);
      if (!entry || !fs.existsSync(entry.filePath)) {
        res.writeHead(404);
        res.end("Track not found");
        return;
      }
      if (entry.record.drmProtected || !entry.record.playable) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end(entry.record.drmReason || "FairPlay DRM protected");
        return;
      }
      this.serveAudioRange(req, res, entry.filePath);
      return;
    }
    if (pathname.startsWith("/lf-art/")) {
      const id = pathname.slice(8);
      const entry = this.entries.get(id);
      if (!entry || !fs.existsSync(entry.filePath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const tags = readAudioTags(entry.filePath, true);
      if (tags.cover) {
        res.writeHead(200, {
          "Content-Type": tags.cover.mime,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=3600",
        });
        res.end(tags.cover.data);
        return;
      }
      if (tags.folderCover && fs.existsSync(tags.folderCover)) {
        const ext = path.extname(tags.folderCover).toLowerCase();
        const mime = ext === ".png" ? "image/png" : "image/jpeg";
        res.writeHead(200, {
          "Content-Type": mime,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=3600",
        });
        fs.createReadStream(tags.folderCover).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end("No cover art");
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  }

  private serveAudioRange(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filePath: string
  ): void {
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_BY_EXT[ext] || "application/octet-stream";
    const headers: Record<string, string | number> = {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    };

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      const start = m[1] ? Number.parseInt(m[1], 10) : 0;
      const end = m[2]
        ? Math.min(stat.size - 1, Number.parseInt(m[2], 10))
        : stat.size - 1;
      if (start >= stat.size || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Content-Length": end - start + 1,
      });
      const stream = fs.createReadStream(filePath, { start, end });
      res.once("close", () => stream.destroy());
      stream.once("error", () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, { ...headers, "Content-Length": stat.size });
    fs.createReadStream(filePath).pipe(res);
  }

  async detectAndImportItunes(
    homeDir = os.homedir(),
    platform: NodeJS.Platform = process.platform
  ): Promise<ItunesDiscoveryResult> {
    const candidates = getCandidateItunesPaths(homeDir, platform);
    const musicDirs = candidates.musicDirs.filter((d) => {
      try {
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
    const xmlLibraries = candidates.xmlFiles.filter((f) => {
      try {
        return fs.statSync(f).isFile();
      } catch {
        return false;
      }
    });

    const importedDirs: string[] = [];
    const importedXmls: string[] = [];
    let changed = false;

    for (const dir of musicDirs) {
      const resolved = path.resolve(dir);
      if (!this.config.folders.includes(resolved)) {
        this.config.folders.push(resolved);
        changed = true;
      }
      importedDirs.push(resolved);
    }

    for (const xml of xmlLibraries) {
      const resolved = path.resolve(xml);
      if (!this.config.itunesXmlFiles.includes(resolved)) {
        this.config.itunesXmlFiles.push(resolved);
        changed = true;
      }
      importedXmls.push(resolved);
    }

    if (changed) this.saveConfig();
    await this.rescan();
    return { musicDirs, xmlLibraries, importedDirs, importedXmls };
  }

  async addItunesXml(xmlPath: string): Promise<LocalLibrarySnapshot> {
    const resolved = path.resolve(xmlPath);
    if (!this.config.itunesXmlFiles.includes(resolved)) {
      this.config.itunesXmlFiles.push(resolved);
      this.saveConfig();
    }
    return this.rescan();
  }

  async addFolder(folderPath: string): Promise<LocalLibrarySnapshot> {
    const resolved = path.resolve(folderPath);
    if (!this.config.folders.includes(resolved)) {
      this.config.folders.push(resolved);
      this.saveConfig();
    }
    return this.rescan();
  }

  async removeFolder(folderPath: string): Promise<LocalLibrarySnapshot> {
    const resolved = path.resolve(folderPath).toLowerCase();
    this.config.folders = this.config.folders.filter(
      (f) => path.resolve(f).toLowerCase() !== resolved
    );
    this.saveConfig();
    return this.rescan();
  }

  async saveImportedPlaylist(input: {
    id?: string;
    name: string;
    trackIds: string[];
    matchedCount: number;
    missingCount: number;
  }): Promise<LocalLibrarySnapshot> {
    const cleanName = String(input.name || "Imported Playlist").trim();
    const id =
      input.id ||
      `imported:${stableId(cleanName.toLowerCase())}`;
    const existingIdx = this.config.importedPlaylists.findIndex(
      (p) => p.id === id
    );
    const rec: ImportedOfflinePlaylistConfig = {
      id,
      name: cleanName,
      trackIds: [
        ...new Set(input.trackIds.map((id) => String(id).replace(/^file:/, ""))),
      ],
      matchedCount: Math.max(0, input.matchedCount),
      missingCount: Math.max(0, input.missingCount),
      updatedAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      this.config.importedPlaylists[existingIdx] = rec;
    } else {
      this.config.importedPlaylists.push(rec);
    }
    this.saveConfig();
    return this.rescan();
  }

  async deleteImportedPlaylist(playlistId: string): Promise<LocalLibrarySnapshot> {
    this.config.importedPlaylists = this.config.importedPlaylists.filter(
      (p) => p.id !== playlistId
    );
    this.saveConfig();
    return this.rescan();
  }

  async addPaths(paths: string[]): Promise<LocalLibrarySnapshot> {
    let changed = false;
    for (const p of paths) {
      const resolved = path.resolve(p);
      try {
        const st = fs.statSync(resolved);
        if (st.isDirectory()) {
          if (!this.config.folders.includes(resolved)) {
            this.config.folders.push(resolved);
            changed = true;
          }
        } else if (st.isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          if (ext === ".xml") {
            if (!this.config.itunesXmlFiles.includes(resolved)) {
              this.config.itunesXmlFiles.push(resolved);
              changed = true;
            }
          } else if (
            SCANNABLE_EXT.has(ext) &&
            !this.config.looseFiles.includes(resolved)
          ) {
            this.config.looseFiles.push(resolved);
            changed = true;
          }
        }
      } catch {
        // ignore invalid paths
      }
    }
    if (changed) this.saveConfig();
    return this.rescan();
  }

  async rescan(): Promise<LocalLibrarySnapshot> {
    await this.startHttpServer();
    const nextEntries = new Map<string, IndexedEntry>();
    const discoveredM3u: string[] = [];
    const folderTrackIds = new Map<string, Set<string>>();
    let drmCount = 0;

    const indexFile = (filePath: string, rootFolder: string): string | null => {
      const resolved = path.resolve(filePath);
      const ext = path.extname(resolved).toLowerCase();
      if (ext === ".m3u" || ext === ".m3u8") {
        discoveredM3u.push(resolved);
        return null;
      }
      if (!SCANNABLE_EXT.has(ext)) return null;
      const id = stableId(resolved);
      if (!nextEntries.has(id)) {
        const tags = readAudioTags(resolved, false);
        if (tags.drmProtected) drmCount++;
        const record: LocalTrackRecord = {
          id,
          title: tags.title,
          artist: tags.artist,
          album: tags.album,
          durationMs: tags.dur,
          streamUrl: tags.drmProtected ? "" : `${this.baseUrl}/lf/${id}`,
          artworkUrl: tags.hasCover ? `${this.baseUrl}/lf-art/${id}` : null,
          kbps: tags.kbps,
          khz: tags.khz,
          format: tags.fmt,
          playable: tags.playable,
          drmProtected: tags.drmProtected,
          drmReason: tags.drmReason,
          folder: rootFolder,
          hasLyrics: tags.hasLrc || Boolean(tags.lyrics),
        };
        nextEntries.set(id, { id, filePath: resolved, folder: rootFolder, record });
      }
      if (rootFolder) {
        let set = folderTrackIds.get(rootFolder);
        if (!set) {
          set = new Set<string>();
          folderTrackIds.set(rootFolder, set);
        }
        set.add(id);
      }
      return id;
    };

    const yieldTick = () => new Promise<void>((r) => setImmediate(r));
    let sinceYield = 0;
    const maybeYield = async () => {
      if (++sinceYield >= 40) {
        sinceYield = 0;
        await yieldTick();
      }
    };

    const walkDir = async (dir: string, rootFolder: string, depth = 0) => {
      if (depth > 10) return;
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) await walkDir(full, rootFolder, depth + 1);
        else if (item.isFile()) {
          indexFile(full, rootFolder);
          await maybeYield();
        }
      }
    };

    for (const folder of this.config.folders) {
      if (fs.existsSync(folder)) await walkDir(folder, folder);
    }
    for (const file of this.config.looseFiles) {
      if (fs.existsSync(file)) {
        indexFile(file, path.dirname(file));
        await maybeYield();
      }
    }

    const playlists: LocalPlaylistRecord[] = [];
    for (const folder of this.config.folders) {
      const idSet = folderTrackIds.get(folder);
      const ids = idSet ? [...idSet] : [];
      if (ids.length) {
        playlists.push({
          id: `folder:${stableId(folder)}`,
          name: path.basename(folder) || folder,
          trackIds: ids,
          subtitle: `${ids.length} songs · folder`,
        });
      }
    }

    for (const m3u of discoveredM3u) {
      try {
        const refs = parseM3uPaths(m3u);
        const ids: string[] = [];
        for (const r of refs) {
          if (!fs.existsSync(r)) continue;
          const id = indexFile(r, path.dirname(m3u));
          if (id) ids.push(id);
        }
        if (ids.length) {
          playlists.push({
            id: `m3u:${stableId(m3u)}`,
            name: path.basename(m3u, path.extname(m3u)),
            trackIds: ids,
            subtitle: `${ids.length} songs · .m3u`,
          });
        }
      } catch {
        // skip broken m3u
      }
    }

    for (const xmlFile of this.config.itunesXmlFiles) {
      if (!fs.existsSync(xmlFile)) continue;
      try {
        const xmlText = fs.readFileSync(xmlFile, "utf8");
        const parsed = parseItunesLibraryXml(xmlText);
        const xmlIdToLocalId = new Map<string, string>();
        for (const [itunesId, tr] of parsed.tracks) {
          if (!fs.existsSync(tr.filePath)) continue;
          const localId = indexFile(tr.filePath, path.dirname(tr.filePath));
          if (localId) {
            xmlIdToLocalId.set(itunesId, localId);
          }
          await maybeYield();
        }
        for (const pl of parsed.playlists) {
          const trackIds = pl.trackIds
            .map((tid) => xmlIdToLocalId.get(tid))
            .filter((id): id is string => Boolean(id));
          if (trackIds.length) {
            playlists.push({
              id: `itunes:${stableId(`${xmlFile}:${pl.name}`)}`,
              name: pl.name,
              trackIds,
              subtitle: `${trackIds.length} songs · iTunes XML`,
            });
          }
        }
      } catch {
        // skip malformed xml
      }
    }

    for (const imp of this.config.importedPlaylists) {
      const validIds = imp.trackIds.filter((id) => nextEntries.has(id));
      if (validIds.length) {
        playlists.push({
          id: imp.id,
          name: imp.name,
          trackIds: validIds,
          subtitle: `${imp.matchedCount}/${imp.matchedCount + imp.missingCount} matched · offline`,
        });
      }
    }

    this.entries = nextEntries;
    this.playlists = playlists;
    this.drmSkippedCount = drmCount;
    return this.getSnapshot();
  }

  getSnapshot(): LocalLibrarySnapshot {
    return {
      folders: this.config.folders.slice(),
      tracks: [...this.entries.values()].map((e) => e.record),
      playlists: this.playlists.slice(),
      drmSkippedCount: this.drmSkippedCount,
    };
  }

  getLyrics(trackId: string): LyricsPayload | null {
    const entry = this.entries.get(trackId);
    if (!entry || !fs.existsSync(entry.filePath)) return null;
    const tags = readAudioTags(entry.filePath, true);
    if (tags.hasLrc) {
      const text = fs.readFileSync(tags.lrcPath, "utf8").trim();
      if (text) {
        return /\[\d+:\d+(?:\.\d+)?\]/.test(text)
          ? { syncedLyrics: text, source: "local .lrc" }
          : { plainLyrics: text, source: "local .lrc" };
      }
    }
    if (tags.lyrics) {
      return /\[\d+:\d+(?:\.\d+)?\]/.test(tags.lyrics)
        ? { syncedLyrics: tags.lyrics, source: "embedded tags" }
        : { plainLyrics: tags.lyrics, source: "embedded tags" };
    }
    return null;
  }
}

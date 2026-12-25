import {
  LocalMusicProvider,
  type LocalLibraryGateway,
  type LocalLibrarySnapshot,
  type LocalPlaylistRecord,
  type LocalTrackRecord,
} from "@carozerra/core/mobile";

import type { AsyncStoragePort } from "../server/persistence";

export const LOCAL_LIBRARY_STORAGE_KEY = "carozerra.mobile.local-library.v1";
export const LOCAL_LIBRARY_DIR = "local-library";

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  "mp3",
  "m4a",
  "aac",
  "flac",
  "wav",
  "ogg",
  "opus",
  "aif",
  "aiff",
]);

const MIME_EXTENSION: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/aiff": "aiff",
  "audio/x-aiff": "aiff",
};

export interface PickedAudioFile {
  uri: string;
  name?: string | null;
  mimeType?: string | null;
  size?: number | null;
}

/**
 * Platform file operations for importing device audio. Injected so unit tests
 * never initialize native document picker or filesystem modules.
 */
export interface LocalFilePort {
  pickAudio(): Promise<PickedAudioFile | null>;
  copyToAppStorage(sourceUri: string, relativePath: string): Promise<void>;
  resolveUri(relativePath: string): string;
  deleteFile(relativePath: string): Promise<void>;
}

export interface StoredLocalTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  relativePath: string;
  format: string;
  bytes: number;
  addedAt: number;
}

export interface LocalLibraryDeps {
  storage: AsyncStoragePort;
  files: LocalFilePort;
  now?: () => number;
  idFactory?: () => string;
}

interface PersistedLocalLibrary {
  version: 1;
  tracks: StoredLocalTrack[];
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extensionFromName(name: string): string | null {
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return null;
  return clean.slice(dot + 1);
}

function extensionForPick(picked: PickedAudioFile): string {
  const fromName = picked.name ? extensionFromName(picked.name) : null;
  if (fromName && ALLOWED_AUDIO_EXTENSIONS.has(fromName)) return fromName;
  const mime = String(picked.mimeType ?? "").toLowerCase().split(";")[0]!.trim();
  const fromMime = MIME_EXTENSION[mime];
  if (fromMime) return fromMime;
  throw new Error(
    "Unsupported audio type. Choose an MP3, M4A, AAC, FLAC, WAV, OGG, Opus, or AIFF file."
  );
}

function deriveTitleArtist(name: string | null | undefined): {
  title: string;
  artist: string;
} {
  const base = String(name ?? "Audio file")
    .replace(/\.[^.]+$/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const dashed = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (dashed) {
    const left = dashed[1]!.trim();
    const right = dashed[2]!.trim();
    // Most files are "Artist - Title"; single-token left sides are ambiguous,
    // so treat a leading track number or bare letter as part of the title.
    if (left && right && !/^\d+$/.test(left)) {
      return { title: right, artist: left };
    }
  }
  return { title: base || "Audio file", artist: "Unknown Artist" };
}

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function validateLocalRelativePath(relativePath: string): string {
  const value = String(relativePath ?? "").trim();
  if (!value) throw new Error("Local audio path is missing.");
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("..") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes(":") ||
    !/^[A-Za-z0-9._/-]+$/.test(value)
  ) {
    throw new Error("Invalid local audio relative path.");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid local audio relative path.");
  }
  if (!ALLOWED_AUDIO_EXTENSIONS.has(extensionFromName(parts[parts.length - 1]!) ?? "")) {
    throw new Error("Unsupported local audio extension.");
  }
  return value;
}

function parseStoredTracks(raw: string | null): StoredLocalTrack[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const record = parsed as Partial<PersistedLocalLibrary>;
  if (record.version !== 1 || !Array.isArray(record.tracks)) return [];
  const valid: StoredLocalTrack[] = [];
  for (const entry of record.tracks) {
    if (!entry || typeof entry !== "object") continue;
    const track = entry as unknown as Record<string, unknown>;
    try {
      const relativePath = validateLocalRelativePath(String(track.relativePath ?? ""));
      const id = String(track.id ?? "").trim();
      if (!/^[A-Za-z0-9._-]{6,96}$/.test(id)) continue;
      const format = String(track.format ?? "").toLowerCase();
      if (!ALLOWED_AUDIO_EXTENSIONS.has(format)) continue;
      valid.push({
        id,
        title: String(track.title ?? "").trim() || "Audio file",
        artist: String(track.artist ?? "").trim() || "Unknown Artist",
        album: String(track.album ?? "").trim() || "Imported",
        durationMs:
          typeof track.durationMs === "number" && Number.isFinite(track.durationMs)
            ? Math.max(0, track.durationMs)
            : 0,
        relativePath,
        format,
        bytes:
          typeof track.bytes === "number" && Number.isFinite(track.bytes)
            ? Math.max(0, track.bytes)
            : 0,
        addedAt:
          typeof track.addedAt === "number" && Number.isFinite(track.addedAt)
            ? track.addedAt
            : 0,
      });
    } catch {
      // Skip corrupt entries rather than failing the entire local library.
    }
  }
  return valid;
}

/**
 * App-owned imported audio index. Stable IDs + relative paths are persisted in
 * AsyncStorage; files live under the app documents directory and never contain
 * credentials or remote URLs.
 */
export class MobileLocalLibrary {
  private tracks: StoredLocalTrack[] = [];
  private loaded = false;
  private readonly now: () => number;
  private readonly idFactory: () => string;

  constructor(private readonly deps: LocalLibraryDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.idFactory =
      deps.idFactory ?? (() => `loc-${hashString(`${Date.now()}:${Math.random()}`)}`);
  }

  private async loadIndex(): Promise<StoredLocalTrack[]> {
    if (this.loaded) return this.tracks;
    const raw = await this.deps.storage
      .getItem(LOCAL_LIBRARY_STORAGE_KEY)
      .catch(() => null);
    this.tracks = parseStoredTracks(raw);
    this.loaded = true;
    return this.tracks;
  }

  private async persist(): Promise<void> {
    const payload: PersistedLocalLibrary = {
      version: 1,
      tracks: this.tracks,
    };
    await this.deps.storage.setItem(
      LOCAL_LIBRARY_STORAGE_KEY,
      JSON.stringify(payload)
    );
  }

  async listTracks(): Promise<readonly StoredLocalTrack[]> {
    return (await this.loadIndex()).slice();
  }

  /** Open the system audio picker, copy into app storage and record the file. */
  async importPicked(): Promise<StoredLocalTrack | null> {
    await this.loadIndex();
    const picked = await this.deps.files.pickAudio();
    if (!picked || !picked.uri) return null;
    const format = extensionForPick(picked);
    const id = String(this.idFactory()).replace(/[^A-Za-z0-9._-]/g, "");
    if (!/^[A-Za-z0-9._-]{6,96}$/.test(id)) {
      throw new Error("Could not allocate a stable local track id.");
    }
    if (this.tracks.some((track) => track.id === id)) {
      throw new Error("Local track id collision; please try importing again.");
    }
    const relativePath = validateLocalRelativePath(
      `${LOCAL_LIBRARY_DIR}/${id}.${format}`
    );
    await this.deps.files.copyToAppStorage(picked.uri, relativePath);
    const { title, artist } = deriveTitleArtist(picked.name);
    const track: StoredLocalTrack = {
      id,
      title,
      artist,
      album: "Imported",
      durationMs: 0,
      relativePath,
      format,
      bytes:
        typeof picked.size === "number" && Number.isFinite(picked.size)
          ? Math.max(0, picked.size)
          : 0,
      addedAt: this.now(),
    };
    this.tracks.push(track);
    try {
      await this.persist();
    } catch (err) {
      this.tracks = this.tracks.filter((entry) => entry.id !== track.id);
      await this.deps.files.deleteFile(relativePath).catch(() => {});
      throw err;
    }
    return track;
  }

  async remove(id: string): Promise<boolean> {
    await this.loadIndex();
    const track = this.tracks.find((entry) => entry.id === id);
    if (!track) return false;
    this.tracks = this.tracks.filter((entry) => entry.id !== id);
    await this.persist();
    await this.deps.files.deleteFile(track.relativePath).catch(() => {});
    return true;
  }

  private toRecord(track: StoredLocalTrack): LocalTrackRecord {
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      streamUrl: this.deps.files.resolveUri(track.relativePath),
      artworkUrl: null,
      kbps: undefined,
      khz: undefined,
      format: track.format,
      playable: true,
      folder: "Imported",
    };
  }

  async snapshot(): Promise<LocalLibrarySnapshot> {
    const tracks = await this.loadIndex();
    const records = tracks.map((track) => this.toRecord(track));
    const playlists: LocalPlaylistRecord[] = [
      {
        id: "local:imported",
        name: "Imported Audio",
        subtitle: `${records.length} file(s) \u00b7 ${formatBytes(
          tracks.reduce((sum, track) => sum + track.bytes, 0)
        )}`,
        trackIds: tracks.map((track) => track.id),
      },
    ];
    return { folders: ["Imported"], tracks: records, playlists };
  }

  createGateway(): LocalLibraryGateway {
    return {
      getLibrary: () => this.snapshot(),
      rescan: () => this.snapshot(),
    };
  }

  createProvider(): LocalMusicProvider {
    return new LocalMusicProvider(this.createGateway());
  }
}

export const localLibraryNativeConstants = {
  allowedExtensions: [...ALLOWED_AUDIO_EXTENSIONS],
};

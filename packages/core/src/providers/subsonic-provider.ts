import type { KeyValueStore } from "../spotify/rate-limiter.js";
import type {
  AuthParams,
  AuthState,
  LyricsPayload,
  MusicSourceProvider,
  PagedResult,
  ProviderCapabilities,
  ResolvedPlayback,
  SearchResults,
  SearchType,
  UnifiedPlaylist,
  UnifiedTrack,
} from "./types.js";
import {
  buildSubsonicAuthQuery,
  buildSubsonicUrl,
  normalizeSubsonicConfig,
  serverHost,
  type SubsonicServerConfig,
} from "./subsonic/auth.js";
import {
  SubsonicApiError,
  SubsonicAuthError,
  SubsonicClient,
  SubsonicNetworkError,
  subsonicErrorMessage,
  type SubsonicAlbum,
  type SubsonicAlbumListType,
  type SubsonicClientOptions,
  type SubsonicFetch,
  type SubsonicPlaylist,
  type SubsonicSong,
  type SubsonicStructuredLyrics,
} from "./subsonic/client.js";

export * from "./subsonic/index.js";

/** Key inside `%APPDATA%\carozerra-player\kv-store.json`. */
export const SUBSONIC_CONFIG_KEY = "ss:config";
const TRACK_ID_PREFIX = "subsonic:";
const PLAYLIST_ID_PREFIX = "pl:";
const ALBUM_ID_PREFIX = "album:";

export interface SubsonicTestResult {
  ok: boolean;
  message: string;
  baseUrl?: string;
  version?: string;
  openSubsonic?: boolean;
}

export interface SubsonicAlbumSummary {
  id: string;
  name: string;
  artist: string;
  trackCount: number;
  durationMs: number;
  year?: number;
  coverArtId?: string | null;
}

type CoverArtBuilder = (coverArtId: string) => string;

function splitArtists(song: SubsonicSong): string[] {
  const fromArray = (song.artists ?? [])
    .map((artist) => artist.name?.trim())
    .filter((name): name is string => Boolean(name));
  if (fromArray.length) return fromArray;
  return String(song.artist ?? "")
    .split(/\s*(?:\/|;|&|feat\.?|ft\.)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function stripPrefix(id: string, prefix: string): string {
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function toTrack(song: SubsonicSong, coverArt: CoverArtBuilder): UnifiedTrack {
  const coverArtId = song.coverArt ?? song.albumId ?? null;
  return {
    id: `${TRACK_ID_PREFIX}${song.id}`,
    source: "subsonic",
    title: song.title?.trim() || "Untitled",
    artists: splitArtists(song),
    album: song.album?.trim() || "Unknown Album",
    durationMs: Math.max(0, Math.round((song.duration ?? 0) * 1000)),
    artworkUrl: coverArtId ? coverArt(coverArtId) : null,
    playable: song.isDir !== true,
    kbps: song.bitRate,
    format: song.suffix || song.contentType,
    playbackRef: {
      subsonicId: song.id,
      suffix: song.suffix ?? null,
      contentType: song.contentType ?? null,
      coverArtId,
      albumId: song.albumId ?? null,
      track: song.track ?? null,
      discNumber: song.discNumber ?? null,
      durationMs: Math.round((song.duration ?? 0) * 1000),
    },
  };
}

function toPlaylist(
  playlist: SubsonicPlaylist,
  coverArt: CoverArtBuilder
): UnifiedPlaylist {
  return {
    id: `${PLAYLIST_ID_PREFIX}${playlist.id}`,
    source: "subsonic",
    name: playlist.name?.trim() || "Untitled Playlist",
    subtitle:
      [playlist.owner, playlist.comment].filter(Boolean).join(" · ") || undefined,
    trackCount: playlist.songCount ?? playlist.entry?.length ?? 0,
    artworkUrl: playlist.coverArt ? coverArt(playlist.coverArt) : null,
    editable: false,
  };
}

function toAlbumPlaylist(
  album: SubsonicAlbum,
  coverArt: CoverArtBuilder
): UnifiedPlaylist {
  return {
    id: `${ALBUM_ID_PREFIX}${album.id}`,
    source: "subsonic",
    name: album.name?.trim() || "Untitled Album",
    subtitle: ["Album", album.artist].filter(Boolean).join(" · "),
    trackCount: album.songCount ?? album.song?.length ?? 0,
    artworkUrl: album.coverArt ? coverArt(album.coverArt) : null,
    editable: false,
  };
}

function toAlbumSummary(album: SubsonicAlbum): SubsonicAlbumSummary {
  return {
    id: album.id,
    name: album.name?.trim() || "Untitled Album",
    artist: album.artist?.trim() || "Unknown Artist",
    trackCount: album.songCount ?? album.song?.length ?? 0,
    durationMs: Math.max(0, Math.round((album.duration ?? 0) * 1000)),
    year: album.year,
    coverArtId: album.coverArt ?? null,
  };
}

/** Convert OpenSubsonic structured lyrics into an LRC-style synced document. */
export function formatStructuredLyrics(
  structured: SubsonicStructuredLyrics[]
): LyricsPayload | null {
  const entry =
    structured.find((item) => Array.isArray(item.line) && item.line.length > 0) ??
    structured[0];
  if (!entry?.line?.length) return null;

  const lines = entry.line.map((line) => ({
    startMs: line.start ?? null,
    value: line.value ?? "",
  }));
  const hasTiming = lines.some((line) => line.startMs !== null && line.startMs >= 0);
  const plain = lines
    .map((line) => line.value)
    .join("\n")
    .trim();

  if (!hasTiming) {
    return plain ? { plainLyrics: plain, source: "OpenSubsonic" } : null;
  }

  const stamp = (ms: number): string => {
    const safe = Math.max(0, Math.round(ms));
    const minutes = Math.floor(safe / 60_000);
    const seconds = Math.floor((safe % 60_000) / 1000);
    const centis = Math.floor((safe % 1000) / 10);
    return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}]`;
  };

  const synced = lines
    .map((line) => (line.startMs !== null ? `${stamp(line.startMs)}` : "") + line.value)
    .join("\n");

  return { syncedLyrics: synced, plainLyrics: plain || undefined, source: "OpenSubsonic" };
}

export function describeSubsonicError(err: unknown): string {
  if (err instanceof SubsonicAuthError) return err.message;
  if (err instanceof SubsonicNetworkError) return err.message;
  if (err instanceof SubsonicApiError) {
    return `Server error ${err.code}: ${subsonicErrorMessage(err.code)}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * MIT-clean, `BUILD_FLAVOR=store` safe OpenSubsonic `1.16.1` client.
 * Bring-Your-Own-Server only: no bundled credentials, no scraping, and no
 * personal-only bridges. Works with Navidrome, Aurral, `apps/companion`,
 * and any other Subsonic / OpenSubsonic server.
 */
export class SubsonicProvider implements MusicSourceProvider {
  readonly id = "subsonic" as const;
  readonly displayName = "Subsonic";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: true,
    canRemoteControl: false,
    supportsOfflineCache: true,
  };

  private client: SubsonicClient | null = null;
  private loaded = false;

  constructor(
    private readonly store: KeyValueStore,
    private readonly fetchFn: SubsonicFetch,
    private readonly options: SubsonicClientOptions = {}
  ) {}

  private loadClient(): SubsonicClient | null {
    if (this.loaded) return this.client;
    this.loaded = true;
    const stored = this.store.get<SubsonicServerConfig>(SUBSONIC_CONFIG_KEY);
    if (!stored?.serverUrl) return null;
    try {
      this.client = new SubsonicClient(stored, this.fetchFn, this.options);
    } catch {
      this.client = null;
    }
    return this.client;
  }

  private requireClient(): SubsonicClient {
    const client = this.loadClient();
    if (!client) {
      throw new Error(
        "No self-hosted server configured. Add your Navidrome / Aurral server URL first."
      );
    }
    return client;
  }

  private coverArtBuilder(client: SubsonicClient, base: string): CoverArtBuilder {
    const auth = buildSubsonicAuthQuery(client.getConfig());
    return (coverArtId: string) =>
      buildSubsonicUrl(base, "getCoverArt", { ...auth, id: coverArtId, size: 300 });
  }

  /** Current stored config, for UI prefill. */
  getServerConfig(): SubsonicServerConfig | null {
    return this.loadClient()?.getConfig() ?? null;
  }

  /** Force a fresh LAN/WAN probe (used by "Test Connection"). */
  resetFailover(): void {
    this.loadClient()?.resetFailover();
  }

  async testConnection(
    config?: Partial<SubsonicServerConfig>
  ): Promise<SubsonicTestResult> {
    try {
      const normalized = config
        ? normalizeSubsonicConfig(config)
        : this.requireClient().getConfig();
      const probe = new SubsonicClient(normalized, this.fetchFn, this.options);
      const ping = await probe.ping();
      const version = ping.openSubsonic
        ? `OpenSubsonic ${ping.version}`
        : `Subsonic ${ping.version}`;
      return {
        ok: true,
        message: `Connected to ${serverHost(ping.baseUrl)} · ${version}`,
        baseUrl: ping.baseUrl,
        version: ping.version,
        openSubsonic: ping.openSubsonic,
      };
    } catch (err) {
      return { ok: false, message: describeSubsonicError(err) };
    }
  }

  async getAuthState(): Promise<AuthState> {
    const config = this.loadClient()?.getConfig() ?? null;
    if (!config) {
      return {
        connected: false,
        note: "Not connected — add a Navidrome / Aurral server URL",
      };
    }
    const lan = config.localUrl ? ` · LAN ${serverHost(config.localUrl)}` : "";
    return {
      connected: true,
      accountName: config.username || (config.apiKey ? "API key" : "Self-hosted"),
      note: `${serverHost(config.serverUrl)}${lan}`,
    };
  }

  async signIn(params?: AuthParams): Promise<AuthState> {
    const config = normalizeSubsonicConfig({
      serverUrl: params?.serverUrl ?? "",
      localUrl: params?.localUrl ?? null,
      username: params?.username ?? null,
      password: params?.password ?? null,
      apiKey: params?.apiKey ?? null,
      authMode: params?.authMode,
      bitrateKbps: params?.bitrateKbps ?? null,
    });
    const client = new SubsonicClient(config, this.fetchFn, this.options);
    await client.ping();

    this.client = client;
    this.loaded = true;
    this.store.set(SUBSONIC_CONFIG_KEY, config);
    return this.getAuthState();
  }

  async signOut(): Promise<void> {
    this.client = null;
    this.loaded = true;
    this.store.del(SUBSONIC_CONFIG_KEY);
  }

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    const client = this.requireClient();
    const base = await client.resolveBase();
    const coverArt = this.coverArtBuilder(client, base);
    const items = (await client.getPlaylists()).map((playlist) =>
      toPlaylist(playlist, coverArt)
    );
    return { items, total: items.length, nextCursor: null };
  }

  async getPlaylistTracks(
    playlistId: string,
    _cursor?: string
  ): Promise<PagedResult<UnifiedTrack>> {
    const client = this.requireClient();
    const base = await client.resolveBase();
    const coverArt = this.coverArtBuilder(client, base);

    let songs: SubsonicSong[];
    if (playlistId.startsWith(ALBUM_ID_PREFIX)) {
      const album = await client.getAlbum(stripPrefix(playlistId, ALBUM_ID_PREFIX));
      songs = album.song ?? [];
    } else {
      const playlist = await client.getPlaylist(
        stripPrefix(playlistId, PLAYLIST_ID_PREFIX)
      );
      songs = playlist.entry ?? [];
    }

    const items = songs
      .filter((song) => Boolean(song?.id))
      .map((song) => toTrack(song, coverArt));
    return { items, total: items.length, nextCursor: null };
  }

  async search(
    query: string,
    types?: SearchType[],
    _cursor?: string
  ): Promise<SearchResults> {
    const client = this.requireClient();
    const base = await client.resolveBase();
    const coverArt = this.coverArtBuilder(client, base);

    const wanted = (type: SearchType): boolean =>
      !types || types.length === 0 || types.includes(type);

    const result = await client.search3(query, {
      songCount: wanted("track") ? 50 : 0,
      albumCount: wanted("album") || wanted("playlist") ? 25 : 0,
      artistCount: 0,
    });

    const tracks = result.songs.map((song) => toTrack(song, coverArt));
    const albums = result.albums.map((album) => toAlbumPlaylist(album, coverArt));
    return {
      tracks: { items: tracks, total: tracks.length, nextCursor: null },
      playlists: { items: albums, total: albums.length, nextCursor: null },
    };
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    const client = this.requireClient();
    const subsonicId = String(track.playbackRef.subsonicId ?? "");
    if (!subsonicId) {
      throw new Error(`Missing Subsonic id for track ${track.id}`);
    }
    const bitrate = client.getConfig().bitrateKbps ?? null;
    const url = await client.resolveStreamUrl(subsonicId, {
      maxBitRateKbps: bitrate,
      format: bitrate && bitrate > 0 ? "mp3" : "raw",
    });
    return { kind: "stream-url", url };
  }

  /** Build an authenticated `getCoverArt` URL for a cover-art id. */
  async getCoverArtUrl(coverArtId: string, size = 300): Promise<string> {
    return this.requireClient().resolveCoverArtUrl(coverArtId, size);
  }

  async getLyrics(track: UnifiedTrack): Promise<LyricsPayload | null> {
    const client = this.loadClient();
    if (!client) return null;
    const subsonicId = String(track.playbackRef.subsonicId ?? "");
    if (!subsonicId) return null;

    try {
      const structured = await client.getLyricsBySongId(subsonicId);
      const lyrics = formatStructuredLyrics(structured);
      if (lyrics) return lyrics;
    } catch {
      // `songLyrics` extension is optional — fall back to the legacy endpoint.
    }

    try {
      const plain = await client.getLegacyLyrics(track.artists[0] ?? "", track.title);
      return plain ? { plainLyrics: plain, source: "Subsonic" } : null;
    } catch {
      return null;
    }
  }

  /** `getAlbumList2` browse (used by mobile / CarPlay in later phases). */
  async listAlbums(
    type: SubsonicAlbumListType = "newest",
    size = 50,
    offset = 0
  ): Promise<PagedResult<SubsonicAlbumSummary>> {
    const client = this.requireClient();
    const albums = await client.getAlbumList2(type, size, offset);
    const items = albums.map(toAlbumSummary);
    return {
      items,
      total: items.length,
      nextCursor: albums.length === size ? String(offset + size) : null,
    };
  }

  async getAlbum(id: string): Promise<{
    album: SubsonicAlbumSummary;
    tracks: UnifiedTrack[];
  }> {
    const client = this.requireClient();
    const base = await client.resolveBase();
    const coverArt = this.coverArtBuilder(client, base);
    const album = await client.getAlbum(stripPrefix(id, ALBUM_ID_PREFIX));
    return {
      album: toAlbumSummary(album),
      tracks: (album.song ?? []).map((song) => toTrack(song, coverArt)),
    };
  }

  /** Non-fatal scrobble: never throws, returns whether the server accepted it. */
  async scrobble(track: UnifiedTrack, submission = true): Promise<boolean> {
    const client = this.loadClient();
    const subsonicId = String(track.playbackRef.subsonicId ?? "");
    if (!client || !subsonicId) return false;
    return client.scrobble(subsonicId, { submission });
  }
}

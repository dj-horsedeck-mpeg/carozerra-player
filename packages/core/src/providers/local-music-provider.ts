import { isComplianceAllowed, type BuildFlavor } from "../config/build-flavor.js";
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
  SourceId,
  UnifiedPlaylist,
  UnifiedTrack,
} from "./types.js";

export interface LocalTrackRecord {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  streamUrl: string;
  artworkUrl?: string | null;
  kbps?: number;
  khz?: number;
  format?: string;
  playable: boolean;
  drmProtected?: boolean;
  drmReason?: string;
  folder?: string;
  hasLyrics?: boolean;
}

export interface LocalPlaylistRecord {
  id: string;
  name: string;
  trackIds: string[];
  subtitle?: string;
}

export interface ItunesDiscoveryResult {
  musicDirs: string[];
  xmlLibraries: string[];
  importedDirs: string[];
  importedXmls: string[];
}

export interface LocalLibrarySnapshot {
  folders: string[];
  tracks: LocalTrackRecord[];
  playlists: LocalPlaylistRecord[];
  drmSkippedCount?: number;
}

/**
 * Runtime-injected gateway so packages/core never imports platform filesystem or desktop runtime modules.
 */
export interface LocalLibraryGateway {
  getLibrary(): Promise<LocalLibrarySnapshot>;
  rescan(): Promise<LocalLibrarySnapshot>;
  detectItunes?(): Promise<ItunesDiscoveryResult>;
  getLyrics?(trackId: string): Promise<LyricsPayload | null>;
}

function toUnifiedTrack(rec: LocalTrackRecord): UnifiedTrack {
  const artists = rec.artist
    ? rec.artist
        .split(/,\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return {
    id: `file:${rec.id}`,
    source: "local",
    title: rec.title,
    artists: artists.length ? artists : ["Unknown Artist"],
    album: rec.album || "Unknown Album",
    durationMs: rec.durationMs,
    artworkUrl: rec.artworkUrl ?? null,
    playable: rec.playable && !rec.drmProtected,
    kbps: rec.kbps,
    khz: rec.khz,
    format: rec.format,
    playbackRef: {
      localId: rec.id,
      streamUrl: rec.streamUrl,
      folder: rec.folder ?? "",
      drmProtected: Boolean(rec.drmProtected),
      drmReason: rec.drmReason ?? "",
    },
  };
}

/**
 * Local Music & iTunes Media provider backed by an injected LocalLibraryGateway.
 */
export class LocalMusicProvider implements MusicSourceProvider {
  readonly id = "local" as const;
  readonly displayName = "Local / iTunes";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: true,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };

  private snapshot: LocalLibrarySnapshot | null = null;

  constructor(private readonly gateway: LocalLibraryGateway) {}

  async refresh(rescan = false): Promise<LocalLibrarySnapshot> {
    this.snapshot = rescan
      ? await this.gateway.rescan()
      : await this.gateway.getLibrary();
    return this.snapshot;
  }

  async detectAndImportItunes(): Promise<ItunesDiscoveryResult | null> {
    if (!this.gateway.detectItunes) return null;
    const result = await this.gateway.detectItunes();
    await this.refresh(false);
    return result;
  }

  private async ensureSnapshot(): Promise<LocalLibrarySnapshot> {
    if (!this.snapshot) {
      this.snapshot = await this.gateway.getLibrary();
    }
    return this.snapshot;
  }

  async getAuthState(): Promise<AuthState> {
    const snap = await this.ensureSnapshot();
    const drmNote = snap.drmSkippedCount
      ? ` (${snap.drmSkippedCount} DRM skipped)`
      : "";
    return {
      connected: true,
      accountName: `${snap.tracks.length} local tracks${drmNote}`,
    };
  }

  async signIn(_params?: AuthParams): Promise<AuthState> {
    return this.getAuthState();
  }

  async signOut(): Promise<void> {
    // Local library stays available without auth.
  }

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    const snap = await this.refresh(false);
    const byId = new Map(snap.tracks.map((t) => [t.id, t]));
    const playlists: UnifiedPlaylist[] = [
      {
        id: "local:all",
        source: "local",
        name: "All Local Songs",
        subtitle: `${snap.folders.length} folder(s)`,
        trackCount: snap.tracks.length,
        artworkUrl: snap.tracks.find((t) => t.artworkUrl)?.artworkUrl ?? null,
      },
      ...snap.playlists.map((pl) => {
        const firstArt =
          pl.trackIds
            .map((id) => byId.get(id)?.artworkUrl)
            .find(Boolean) ?? null;
        return {
          id: pl.id,
          source: "local" as const,
          name: pl.name,
          subtitle: pl.subtitle ?? `${pl.trackIds.length} songs`,
          trackCount: pl.trackIds.length,
          artworkUrl: firstArt,
        };
      }),
    ];
    return { items: playlists, total: playlists.length, nextCursor: null };
  }

  async getPlaylistTracks(
    playlistId: string
  ): Promise<PagedResult<UnifiedTrack>> {
    const snap = await this.ensureSnapshot();
    if (playlistId === "local:all") {
      const items = snap.tracks.map(toUnifiedTrack);
      return { items, total: items.length, nextCursor: null };
    }
    const found = snap.playlists.find((p) => p.id === playlistId);
    if (!found) {
      return { items: [], total: 0, nextCursor: null };
    }
    const byId = new Map(snap.tracks.map((t) => [t.id, t]));
    const items = found.trackIds
      .map((id) => byId.get(id))
      .filter((t): t is LocalTrackRecord => Boolean(t))
      .map(toUnifiedTrack);
    return { items, total: items.length, nextCursor: null };
  }

  async search(
    query: string,
    _types?: SearchType[]
  ): Promise<SearchResults> {
    const snap = await this.ensureSnapshot();
    const term = query.trim().toLowerCase();
    const matchedTracks = (
      term
        ? snap.tracks.filter(
            (t) =>
              t.title.toLowerCase().includes(term) ||
              t.artist.toLowerCase().includes(term) ||
              t.album.toLowerCase().includes(term)
          )
        : snap.tracks
    ).map(toUnifiedTrack);

    const allPlaylists = (await this.listPlaylists()).items;
    const matchedPlaylists = term
      ? allPlaylists.filter((p) => p.name.toLowerCase().includes(term))
      : allPlaylists;

    return {
      tracks: {
        items: matchedTracks,
        total: matchedTracks.length,
        nextCursor: null,
      },
      playlists: {
        items: matchedPlaylists,
        total: matchedPlaylists.length,
        nextCursor: null,
      },
    };
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    if (track.playbackRef.drmProtected || !track.playable) {
      const reason = String(
        track.playbackRef.drmReason || "FairPlay DRM protected track"
      );
      throw new Error(reason);
    }
    const streamUrl = String(track.playbackRef.streamUrl || "");
    if (!streamUrl) {
      throw new Error(`Missing local streamUrl for track ${track.id}`);
    }
    return { kind: "stream-url", url: streamUrl };
  }

  async getLyrics(track: UnifiedTrack): Promise<LyricsPayload | null> {
    if (!this.gateway.getLyrics) return null;
    const localId = String(track.playbackRef.localId || "");
    return localId ? this.gateway.getLyrics(localId) : null;
  }
}

export class ProviderRegistry {
  private readonly providers = new Map<SourceId, MusicSourceProvider>();

  constructor(private readonly flavor: BuildFlavor) {}

  register(provider: MusicSourceProvider): boolean {
    if (!isComplianceAllowed(provider.capabilities.compliance, this.flavor)) {
      return false;
    }
    this.providers.set(provider.id, provider);
    return true;
  }

  get(id: SourceId): MusicSourceProvider | undefined {
    return this.providers.get(id);
  }

  list(): MusicSourceProvider[] {
    return [...this.providers.values()];
  }
}

import type {
  AuthParams,
  AuthState,
  MusicSourceProvider,
  PagedResult,
  ProviderCapabilities,
  ResolvedPlayback,
  SearchResults,
  SearchType,
  UnifiedPlaylist,
  UnifiedTrack,
} from "./types.js";

export interface AppleMusicTrackDto {
  id: string;
  title: string;
  artistName: string;
  albumName: string;
  durationMs: number;
  artworkUrl?: string | null;
}

export interface AppleMusicPlaylistDto {
  id: string;
  name: string;
  trackCount: number;
  artworkUrl?: string | null;
}

export interface AppleMusicBridge {
  configure(developerToken: string): Promise<void>;
  isAuthorized(): Promise<boolean>;
  authorize(): Promise<{ accountName?: string }>;
  unauthorize(): Promise<void>;
  listLibraryPlaylists(): Promise<AppleMusicPlaylistDto[]>;
  getPlaylistTracks(playlistId: string): Promise<AppleMusicTrackDto[]>;
  searchCatalog(query: string): Promise<AppleMusicTrackDto[]>;
}

function mapAppleTrack(t: AppleMusicTrackDto): UnifiedTrack {
  return {
    id: `am:${t.id}`,
    source: "apple-music",
    title: t.title,
    artists: t.artistName ? [t.artistName] : ["Unknown Artist"],
    album: t.albumName || "",
    durationMs: t.durationMs || 0,
    artworkUrl: t.artworkUrl ?? null,
    playable: true,
    playbackRef: { catalogOrLibraryId: t.id },
  };
}

/**
 * Store-safe Apple Music provider (MusicKit JS v3 on Desktop, native MusicKit on iOS).
 */
export class AppleMusicProvider implements MusicSourceProvider {
  readonly id = "apple-music" as const;
  readonly displayName = "Apple Music";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };

  private accountName = "Apple Music";

  constructor(private readonly bridge: AppleMusicBridge) {}

  async getAuthState(): Promise<AuthState> {
    const ok = await this.bridge.isAuthorized().catch(() => false);
    return ok
      ? { connected: true, accountName: this.accountName }
      : { connected: false, note: "Requires Apple MusicKit Developer Token" };
  }

  async signIn(params?: AuthParams): Promise<AuthState> {
    if (params?.clientId) {
      await this.bridge.configure(params.clientId.trim());
    }
    const res = await this.bridge.authorize();
    this.accountName = res.accountName || "Apple Music";
    return { connected: true, accountName: this.accountName };
  }

  async signOut(): Promise<void> {
    await this.bridge.unauthorize();
  }

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    const pls = await this.bridge.listLibraryPlaylists();
    const items: UnifiedPlaylist[] = pls.map((p) => ({
      id: p.id,
      source: "apple-music",
      name: p.name,
      subtitle: `${p.trackCount} songs`,
      trackCount: p.trackCount,
      artworkUrl: p.artworkUrl ?? null,
    }));
    return { items, total: items.length, nextCursor: null };
  }

  async getPlaylistTracks(playlistId: string): Promise<PagedResult<UnifiedTrack>> {
    const tracks = await this.bridge.getPlaylistTracks(playlistId);
    const items = tracks.map(mapAppleTrack);
    return { items, total: items.length, nextCursor: null };
  }

  async search(query: string, _types?: SearchType[]): Promise<SearchResults> {
    const tracks = (await this.bridge.searchCatalog(query)).map(mapAppleTrack);
    return {
      tracks: { items: tracks, total: tracks.length, nextCursor: null },
      playlists: { items: [], total: 0, nextCursor: null },
    };
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    const id = String(track.playbackRef.catalogOrLibraryId || track.id.replace(/^am:/, ""));
    return {
      kind: "sdk-uri",
      sdk: "apple-musickit",
      uri: id,
    };
  }
}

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
} from "../types.js";

export interface YtmTrackDto {
  videoId: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs: number;
  type?: string;
  artworkUrl?: string | null;
}

export interface YtmPlaylistDto {
  id: string;
  name: string;
  subtitle?: string;
  artworkUrl?: string | null;
}

export interface YouTubeMusicBridge {
  status(): Promise<{ signedIn: boolean; accountName?: string }>;
  login(): Promise<boolean>;
  logout(): Promise<void>;
  listPlaylists(): Promise<YtmPlaylistDto[]>;
  getPlaylistTracks(playlistId: string): Promise<YtmTrackDto[]>;
  getLikedTracks(): Promise<YtmTrackDto[]>;
  search(query: string, filter?: "songs" | "videos"): Promise<YtmTrackDto[]>;
}

function mapYtmTrack(t: YtmTrackDto): UnifiedTrack {
  return {
    id: `ytm:${t.videoId}`,
    source: "youtube-music",
    title: t.title,
    artists: t.artists.length ? t.artists : ["YouTube Music"],
    album: t.album || "",
    durationMs: t.durationMs || 0,
    artworkUrl: t.artworkUrl ?? null,
    playable: true,
    playbackRef: { videoId: t.videoId, mvType: t.type ?? "" },
  };
}

/**
 * Personal-only YouTube Music provider (hidden Electron window InnerTube bridge).
 * Must NEVER be bundled into BUILD_FLAVOR=store builds.
 */
export class YouTubeMusicProvider implements MusicSourceProvider {
  readonly id = "youtube-music" as const;
  readonly displayName = "YouTube Music";
  readonly capabilities: ProviderCapabilities = {
    compliance: "personal-only",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };

  constructor(private readonly bridge: YouTubeMusicBridge) {}

  async getAuthState(): Promise<AuthState> {
    const st: { signedIn: boolean; accountName?: string } = await this.bridge
      .status()
      .catch(() => ({ signedIn: false }));
    return {
      connected: st.signedIn,
      accountName: st.accountName || (st.signedIn ? "YouTube Music" : undefined),
      note: st.signedIn ? undefined : "Personal build web session",
    };
  }

  async signIn(_params?: AuthParams): Promise<AuthState> {
    await this.bridge.login();
    return this.getAuthState();
  }

  async signOut(): Promise<void> {
    await this.bridge.logout();
  }

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    const pls = await this.bridge.listPlaylists();
    const items: UnifiedPlaylist[] = [
      {
        id: "LM",
        source: "youtube-music",
        name: "Liked Music",
        subtitle: "YouTube Music",
        trackCount: 0,
        artworkUrl: null,
      },
      ...pls.map((p) => ({
        id: p.id,
        source: "youtube-music" as const,
        name: p.name,
        subtitle: p.subtitle || "Playlist",
        trackCount: 0,
        artworkUrl: p.artworkUrl ?? null,
      })),
    ];
    return { items, total: items.length, nextCursor: null };
  }

  async getPlaylistTracks(playlistId: string): Promise<PagedResult<UnifiedTrack>> {
    const tracks =
      playlistId === "LM"
        ? await this.bridge.getLikedTracks()
        : await this.bridge.getPlaylistTracks(playlistId);
    const items = tracks.map(mapYtmTrack);
    return { items, total: items.length, nextCursor: null };
  }

  async search(query: string, _types?: SearchType[]): Promise<SearchResults> {
    const tracks = (await this.bridge.search(query, "songs")).map(mapYtmTrack);
    return {
      tracks: { items: tracks, total: tracks.length, nextCursor: null },
      playlists: { items: [], total: 0, nextCursor: null },
    };
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    const videoId = String(track.playbackRef.videoId || track.id.replace(/^ytm:/, ""));
    return {
      kind: "webview-bridge",
      bridgeId: "ytm",
      videoId,
    };
  }
}

export type SourceId =
  | "local"
  | "subsonic"
  | "spotify-premium"
  | "spotify-free"
  | "apple-music"
  | "youtube-music";

export type BuildCompliance = "store-safe" | "personal-only";

export interface ProviderCapabilities {
  compliance: BuildCompliance;
  canBrowsePlaylists: boolean;
  canEditPlaylists: boolean;
  canSearch: boolean;
  canStreamDirect: boolean;
  canRemoteControl: boolean;
  supportsOfflineCache: boolean;
}

export interface UnifiedTrack {
  id: string;
  source: SourceId;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  artworkUrl?: string | null;
  isrc?: string | null;
  playable: boolean;
  kbps?: number;
  khz?: number;
  format?: string;
  playbackRef: Record<string, unknown>;
}

export interface UnifiedPlaylist {
  id: string;
  source: SourceId;
  name: string;
  subtitle?: string;
  trackCount: number;
  artworkUrl?: string | null;
  editable?: boolean;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}

export type SearchType = "track" | "album" | "artist" | "playlist";

export interface SearchResults {
  tracks: PagedResult<UnifiedTrack>;
  playlists: PagedResult<UnifiedPlaylist>;
}

export interface AuthState {
  connected: boolean;
  accountName?: string;
  note?: string;
}

export interface AuthParams {
  clientId?: string;
  serverUrl?: string;
  username?: string | null;
  password?: string | null;
  /** Optional LAN URL used for self-hosted (Subsonic / OpenSubsonic) failover. */
  localUrl?: string | null;
  /** OpenSubsonic `apiKeyAuthentication` extension key. */
  apiKey?: string | null;
  authMode?: "token" | "password" | "apiKey";
  /** `null` = direct lossless stream; otherwise transcode at this bitrate. */
  bitrateKbps?: number | null;
}

export type ResolvedPlayback =
  | {
      kind: "stream-url";
      url: string;
      headers?: Record<string, string>;
      hls?: boolean;
    }
  | {
      kind: "sdk-uri";
      sdk: "spotify-eme" | "spotify-connect" | "apple-musickit";
      uri: string;
    }
  | {
      kind: "webview-bridge";
      bridgeId: "ytm";
      videoId: string;
    };

export interface LyricsPayload {
  syncedLyrics?: string;
  plainLyrics?: string;
  source: string;
}

export interface MusicSourceProvider {
  readonly id: SourceId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  getAuthState(): Promise<AuthState>;
  signIn(params?: AuthParams): Promise<AuthState>;
  signOut(): Promise<void>;

  listPlaylists(cursor?: string): Promise<PagedResult<UnifiedPlaylist>>;
  getPlaylistTracks(
    playlistId: string,
    cursor?: string
  ): Promise<PagedResult<UnifiedTrack>>;
  search(
    query: string,
    types?: SearchType[],
    cursor?: string
  ): Promise<SearchResults>;

  resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback>;
  getLyrics?(track: UnifiedTrack): Promise<LyricsPayload | null>;
}

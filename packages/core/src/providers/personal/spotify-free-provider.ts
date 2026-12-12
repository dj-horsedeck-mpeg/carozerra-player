import { pickBestMatch, type MatchCandidate } from "../../matching/track-matcher.js";
import type { KeyValueStore } from "../../spotify/rate-limiter.js";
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
import type { YouTubeMusicBridge } from "./youtube-music-provider.js";

export interface SpotifyWebTrackDto {
  id: string;
  uri: string;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  artworkUrl?: string | null;
}

export interface SpotifyWebPlaylistDto {
  id: string;
  name: string;
  trackCount: number;
  artworkUrl?: string | null;
}

export interface SpotifyWebSessionBridge {
  status(): Promise<{ signedIn: boolean; accountName?: string }>;
  login(): Promise<boolean>;
  logout(): Promise<void>;
  listPlaylists(): Promise<SpotifyWebPlaylistDto[]>;
  getPlaylistTracks(playlistId: string): Promise<SpotifyWebTrackDto[]>;
  getLikedTracks(): Promise<SpotifyWebTrackDto[]>;
  searchTracks(query: string): Promise<SpotifyWebTrackDto[]>;
}

const MATCH_TTL_MS = 30 * 86_400_000;

function mapFreeTrack(t: SpotifyWebTrackDto): UnifiedTrack {
  return {
    id: t.uri || `spotify:track:${t.id}`,
    source: "spotify-free",
    title: t.title,
    artists: t.artists.length ? t.artists : ["Unknown Artist"],
    album: t.album || "",
    durationMs: t.durationMs || 0,
    artworkUrl: t.artworkUrl ?? null,
    playable: true,
    playbackRef: { spotifyId: t.id, uri: t.uri },
  };
}

/**
 * Personal-only Spotify Free provider: reads playlists/metadata via web session
 * and resolves audio playback onto YouTube Music using TrackMatcher + 30d cache.
 * Must NEVER be bundled into BUILD_FLAVOR=store builds.
 */
export class SpotifyFreeProvider implements MusicSourceProvider {
  readonly id = "spotify-free" as const;
  readonly displayName = "Spotify (Free)";
  readonly capabilities: ProviderCapabilities = {
    compliance: "personal-only",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };

  constructor(
    private readonly spWeb: SpotifyWebSessionBridge,
    private readonly ytm: YouTubeMusicBridge,
    private readonly store: KeyValueStore
  ) {}

  async getAuthState(): Promise<AuthState> {
    const st: { signedIn: boolean; accountName?: string } = await this.spWeb
      .status()
      .catch(() => ({ signedIn: false }));
    return {
      connected: st.signedIn,
      accountName: st.accountName || (st.signedIn ? "Spotify Free" : undefined),
      note: st.signedIn ? "Audio matched via YouTube Music" : "Personal build web session",
    };
  }

  async signIn(_params?: AuthParams): Promise<AuthState> {
    await this.spWeb.login();
    return this.getAuthState();
  }

  async signOut(): Promise<void> {
    await this.spWeb.logout();
  }

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    const pls = await this.spWeb.listPlaylists();
    const items: UnifiedPlaylist[] = [
      {
        id: "liked",
        source: "spotify-free",
        name: "Liked Songs",
        subtitle: "Spotify Free",
        trackCount: 0,
        artworkUrl: null,
      },
      ...pls.map((p) => ({
        id: p.id,
        source: "spotify-free" as const,
        name: p.name,
        subtitle: `${p.trackCount} songs`,
        trackCount: p.trackCount,
        artworkUrl: p.artworkUrl ?? null,
      })),
    ];
    return { items, total: items.length, nextCursor: null };
  }

  async getPlaylistTracks(playlistId: string): Promise<PagedResult<UnifiedTrack>> {
    const rows =
      playlistId === "liked"
        ? await this.spWeb.getLikedTracks()
        : await this.spWeb.getPlaylistTracks(playlistId);
    const items = rows.map(mapFreeTrack);
    return { items, total: items.length, nextCursor: null };
  }

  async search(query: string, _types?: SearchType[]): Promise<SearchResults> {
    const tracks = (await this.spWeb.searchTracks(query)).map(mapFreeTrack);
    return {
      tracks: { items: tracks, total: tracks.length, nextCursor: null },
      playlists: { items: [], total: 0, nextCursor: null },
    };
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    const spId = String(track.playbackRef.spotifyId || track.id.split(":").pop() || "");
    const cacheKey = `spf:match:${spId}`;
    const cached = this.store.get<{ at: number; videoId: string }>(cacheKey);
    if (cached?.videoId && Date.now() - cached.at < MATCH_TTL_MS) {
      return { kind: "webview-bridge", bridgeId: "ytm", videoId: cached.videoId };
    }

    const q = `${track.title} ${track.artists[0] ?? ""}`.trim();
    const songHits = await this.ytm.search(q, "songs").catch(() => []);
    const candidates: MatchCandidate[] = songHits.map((s) => ({
      videoId: s.videoId,
      title: s.title,
      artists: s.artists,
      album: s.album,
      durationMs: s.durationMs,
      type: s.type,
    }));

    let match = pickBestMatch(
      {
        title: track.title,
        artist: track.artists.join(", "),
        album: track.album,
        durationMs: track.durationMs,
      },
      candidates
    );

    if (!match.best) {
      const vidHits = await this.ytm.search(q, "videos").catch(() => []);
      const combined = [
        ...candidates,
        ...vidHits.map((v) => ({
          videoId: v.videoId,
          title: v.title,
          artists: v.artists,
          album: v.album,
          durationMs: v.durationMs,
          type: v.type,
        })),
      ];
      match = pickBestMatch(
        {
          title: track.title,
          artist: track.artists.join(", "),
          album: track.album,
          durationMs: track.durationMs,
        },
        combined
      );
    }

    const picked = match.best ?? match.candidates[0];
    if (!picked?.videoId) {
      throw new Error(`No YouTube Music audio match found for "${track.title}"`);
    }

    this.store.set(cacheKey, { at: Date.now(), videoId: picked.videoId });
    return { kind: "webview-bridge", bridgeId: "ytm", videoId: picked.videoId };
  }
}

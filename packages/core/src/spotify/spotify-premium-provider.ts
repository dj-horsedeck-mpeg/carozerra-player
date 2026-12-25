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
} from "../providers/types.js";
import {
  SpotifyRateLimitedClient,
  type FetchLike,
  type KeyValueStore,
} from "./rate-limiter.js";

export interface PkceCryptoAdapter {
  randomBytes(length: number): Uint8Array;
  sha256Base64Url(input: string): Promise<string>;
}

export interface SpotifyOAuthBridge {
  authorizeWithPkce(authUrl: string): Promise<{ code: string; redirectUri: string }>;
}

export interface SpotifyConnectDevice {
  id: string;
  name: string;
  type: string;
  is_active: boolean;
  volume_percent: number | null;
}

interface StoredToken {
  access: string;
  refresh: string;
  exp: number;
  clientId: string;
}

interface SpImage {
  url: string;
  width?: number;
}
interface SpArtist {
  name: string;
}
interface SpTrack {
  id?: string;
  uri?: string;
  name?: string;
  duration_ms?: number;
  artists?: SpArtist[];
  album?: { name?: string; images?: SpImage[] };
  external_ids?: { isrc?: string };
  is_playable?: boolean;
}
interface SpPlaylist {
  id: string;
  name: string;
  description?: string;
  images?: SpImage[];
  tracks?: { total?: number };
  items?: { total?: number };
}

const DAY_MS = 86_400_000;
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const FOREIGN_PLAYLIST_ID_PATTERN = /^(local|folder|itunes|m3u)(?:[:/_-]|$)/i;

/**
 * Reject local/foreign playlist IDs (e.g. `local:all`, `folder:*`, `itunes:*`,
 * `m3u:*`, or anything containing `:`) before building a Spotify Web API URL.
 */
export function assertSpotifyPlaylistId(playlistId: string): string {
  const id = String(playlistId ?? "").trim();
  if (
    !id ||
    /[\s:/?#\\]/.test(id) ||
    FOREIGN_PLAYLIST_ID_PATTERN.test(id)
  ) {
    throw new Error(
      `Invalid Spotify playlist ID "${playlistId}" — refusing to query api.spotify.com with a non-Spotify playlist ID.`
    );
  }
  return id;
}

export async function createSpotifyPkcePair(
  crypto: PkceCryptoAdapter
): Promise<{ verifier: string; challenge: string }> {
  const verifier = Array.from(
    crypto.randomBytes(43),
    (b) => BASE64URL[b & 63]!
  ).join("");
  const challenge = await crypto.sha256Base64Url(verifier);
  return { verifier, challenge };
}

function mapSpotifyTrack(raw: SpTrack | null | undefined): UnifiedTrack | null {
  if (!raw?.uri || !raw.uri.startsWith("spotify:track:")) return null;
  const id = raw.id || raw.uri.split(":").pop() || "";
  if (!id) return null;
  return {
    id: raw.uri,
    source: "spotify-premium",
    title: raw.name || "Untitled",
    artists: (raw.artists ?? []).map((a) => a.name).filter(Boolean),
    album: raw.album?.name || "",
    durationMs: raw.duration_ms || 0,
    artworkUrl: raw.album?.images?.[0]?.url ?? null,
    isrc: raw.external_ids?.isrc ?? null,
    playable: raw.is_playable !== false,
    playbackRef: { uri: raw.uri, spotifyId: id },
  };
}

export class SpotifyPremiumProvider implements MusicSourceProvider {
  readonly id = "spotify-premium" as const;
  readonly displayName = "Spotify (Premium)";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: true,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: true,
    supportsOfflineCache: false,
  };

  readonly client: SpotifyRateLimitedClient;
  private targetConnectDeviceId: string | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(
    private readonly store: KeyValueStore,
    private readonly fetchFn: FetchLike,
    private readonly crypto: PkceCryptoAdapter,
    private readonly oauth: SpotifyOAuthBridge
  ) {
    this.client = new SpotifyRateLimitedClient(
      store,
      fetchFn,
      () => this.getAccessToken(),
      async () => {
        const tok = this.store.get<StoredToken>("sp:token");
        if (tok) {
          this.store.set("sp:token", { ...tok, exp: 0 });
        }
      }
    );
  }

  getClientId(): string {
    return this.store.get<string>("sp:clientId") || "";
  }

  setClientId(clientId: string): void {
    this.store.set("sp:clientId", clientId.trim());
  }

  setTargetConnectDevice(deviceId: string | null): void {
    this.targetConnectDeviceId = deviceId;
  }

  async getAuthState(): Promise<AuthState> {
    const tok = this.store.get<StoredToken>("sp:token");
    const me = this.store.get<{ display_name?: string; id?: string }>("sp:me");
    if (!tok?.access) {
      return {
        connected: false,
        note: this.getClientId() ? "Client ID saved — ready to sign in" : "Requires BYOCID Client ID",
      };
    }
    return {
      connected: true,
      accountName: me?.display_name || me?.id || "Spotify Premium",
    };
  }

  async signIn(params?: AuthParams): Promise<AuthState> {
    const clientId = (params?.clientId ?? this.getClientId()).trim();
    if (!clientId) {
      throw new Error("Spotify Premium requires your own Spotify Developer Client ID (BYOCID).");
    }
    this.setClientId(clientId);

    const { verifier, challenge } = await createSpotifyPkcePair(this.crypto);
    const state = Array.from(this.crypto.randomBytes(16), (b) =>
      b.toString(16).padStart(2, "0")
    ).join("");
    const scopes = [
      "streaming",
      "user-read-email",
      "user-read-private",
      "user-library-read",
      "playlist-read-private",
      "playlist-read-collaborative",
      "user-read-playback-state",
      "user-modify-playback-state",
    ].join(" ");

    const authParams = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      scope: scopes,
      state,
      code_challenge_method: "S256",
      code_challenge: challenge,
    });
    const { code, redirectUri } = await this.oauth.authorizeWithPkce(
      `https://accounts.spotify.com/authorize?${authParams.toString()}`
    );

    await this.exchangeToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    });

    const me = await this.client.request<{ id: string; display_name?: string }>("/me");
    this.store.set("sp:me", me);
    return {
      connected: true,
      accountName: me.display_name || me.id || "Spotify Premium",
    };
  }

  async signOut(): Promise<void> {
    this.store.del("sp:token");
    this.store.del("sp:me");
  }

  private async exchangeToken(form: Record<string, string>): Promise<StoredToken> {
    const resp = await this.fetchFn("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    const text = await resp.text();
    const json = JSON.parse(text) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!resp.ok || !json.access_token) {
      throw new Error(json.error_description || `Spotify token error (${resp.status})`);
    }
    const prev = this.store.get<StoredToken>("sp:token");
    const next: StoredToken = {
      access: json.access_token,
      refresh: json.refresh_token || prev?.refresh || "",
      exp: Date.now() + Math.max(60, (json.expires_in ?? 3600) - 60) * 1000,
      clientId: form.client_id || prev?.clientId || this.getClientId(),
    };
    this.store.set("sp:token", next);
    return next;
  }

  async getAccessToken(): Promise<string> {
    const tok = this.store.get<StoredToken>("sp:token");
    if (!tok?.access) throw new Error("Not signed in to Spotify Premium");
    if (Date.now() < tok.exp) return tok.access;
    if (!tok.refresh) throw new Error("Spotify session expired — please sign in again");

    this.refreshing ??= this.exchangeToken({
      grant_type: "refresh_token",
      refresh_token: tok.refresh,
      client_id: tok.clientId || this.getClientId(),
    })
      .then((t) => t.access)
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  async listPlaylists(cursor?: string): Promise<PagedResult<UnifiedPlaylist>> {
    const path = cursor || "/me/playlists?limit=50";
    const page = await this.client.request<{
      items?: SpPlaylist[];
      total?: number;
      next?: string | null;
    }>(path, { cacheTtlMs: 5 * 60_000 });

    const items: UnifiedPlaylist[] = (page.items ?? []).map((pl) => ({
      id: pl.id,
      source: "spotify-premium",
      name: pl.name,
      subtitle: `${pl.items?.total ?? pl.tracks?.total ?? 0} songs`,
      trackCount: pl.items?.total ?? pl.tracks?.total ?? 0,
      artworkUrl: pl.images?.[0]?.url ?? null,
      editable: true,
    }));

    if (!cursor) {
      items.unshift({
        id: "liked",
        source: "spotify-premium",
        name: "Liked Songs",
        subtitle: "Your saved tracks",
        trackCount: 0,
        artworkUrl: null,
      });
    }

    return {
      items,
      total: page.total ?? items.length,
      nextCursor: page.next ?? null,
    };
  }

  async getPlaylistTracks(
    playlistId: string,
    cursor?: string
  ): Promise<PagedResult<UnifiedTrack>> {
    const spotifyPlaylistId = assertSpotifyPlaylistId(playlistId);
    const primaryPath =
      cursor ||
      (spotifyPlaylistId === "liked"
        ? "/me/tracks?limit=50"
        : `/playlists/${encodeURIComponent(spotifyPlaylistId)}/items?limit=50`);

    let page: {
      items?: Array<{ track?: SpTrack; item?: SpTrack }>;
      total?: number;
      next?: string | null;
    };
    try {
      page = await this.client.request(primaryPath, {
        bulk: Boolean(cursor),
        cacheTtlMs: 2 * 60_000,
      });
    } catch (err) {
      // Fallback to legacy /tracks endpoint if /items is unsupported
      if (!cursor && spotifyPlaylistId !== "liked" && primaryPath.includes("/items")) {
        page = await this.client.request(
          `/playlists/${encodeURIComponent(spotifyPlaylistId)}/tracks?limit=50`,
          { bulk: false, cacheTtlMs: 2 * 60_000 }
        );
      } else {
        throw err;
      }
    }

    const items = (page.items ?? [])
      .map((entry) => mapSpotifyTrack(entry.item ?? entry.track))
      .filter((t): t is UnifiedTrack => Boolean(t));

    return {
      items,
      total: page.total ?? items.length,
      nextCursor: page.next ?? null,
    };
  }

  async getPlaylistMeta(playlistId: string): Promise<{ id: string; name: string }> {
    const spotifyPlaylistId = assertSpotifyPlaylistId(playlistId);
    if (spotifyPlaylistId === "liked") {
      return { id: "liked", name: "Liked Songs" };
    }
    const pl = await this.client.request<SpPlaylist>(
      `/playlists/${encodeURIComponent(spotifyPlaylistId)}?fields=id,name`,
      { cacheTtlMs: 5 * 60_000 }
    );
    return { id: pl.id || spotifyPlaylistId, name: pl.name || "Imported Spotify Playlist" };
  }

  async getAllPlaylistTracks(
    playlistId: string,
    maxPages = 20
  ): Promise<UnifiedTrack[]> {
    const out: UnifiedTrack[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = await this.getPlaylistTracks(playlistId, cursor);
      out.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out;
  }

  async search(
    query: string,
    _types?: SearchType[],
    cursor?: string
  ): Promise<SearchResults> {
    const path =
      cursor ||
      `/search?q=${encodeURIComponent(query)}&type=track,playlist&limit=25`;
    const res = await this.client.request<{
      tracks?: { items?: SpTrack[]; total?: number; next?: string | null };
      playlists?: { items?: SpPlaylist[]; total?: number; next?: string | null };
    }>(path, { cacheTtlMs: DAY_MS });

    const tracks = (res.tracks?.items ?? [])
      .map(mapSpotifyTrack)
      .filter((t): t is UnifiedTrack => Boolean(t));
    const playlists: UnifiedPlaylist[] = (res.playlists?.items ?? [])
      .filter(Boolean)
      .map((pl) => ({
        id: pl.id,
        source: "spotify-premium",
        name: pl.name,
        subtitle: `${pl.tracks?.total ?? 0} songs`,
        trackCount: pl.tracks?.total ?? 0,
        artworkUrl: pl.images?.[0]?.url ?? null,
      }));

    return {
      tracks: {
        items: tracks,
        total: res.tracks?.total ?? tracks.length,
        nextCursor: res.tracks?.next ?? null,
      },
      playlists: {
        items: playlists,
        total: res.playlists?.total ?? playlists.length,
        nextCursor: res.playlists?.next ?? null,
      },
    };
  }

  async listConnectDevices(): Promise<SpotifyConnectDevice[]> {
    const res = await this.client.request<{ devices?: SpotifyConnectDevice[] }>(
      "/me/player/devices"
    );
    return res.devices ?? [];
  }

  async playOnConnectDevice(deviceId: string, uris: string[]): Promise<void> {
    await this.client.request(
      `/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
      { method: "PUT", body: { uris } }
    );
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    const uri = String(track.playbackRef.uri || track.id);
    return {
      kind: "sdk-uri",
      sdk: this.targetConnectDeviceId ? "spotify-connect" : "spotify-eme",
      uri,
    };
  }
}

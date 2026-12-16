import {
  buildSubsonicAuthQuery,
  buildSubsonicUrl,
  generateSalt,
  normalizeSubsonicConfig,
  serverHost,
  type SubsonicQueryValue,
  type SubsonicServerConfig,
} from "./auth.js";

/** Minimal response contract so the desktop renderer can proxy via IPC. */
export interface SubsonicHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type SubsonicFetch = (
  url: string,
  init?: { headers?: Record<string, string>; timeoutMs?: number }
) => Promise<SubsonicHttpResponse>;

export class SubsonicApiError extends Error {
  readonly name: string = "SubsonicApiError";
  constructor(
    message: string,
    public readonly code: number,
    public readonly endpoint: string
  ) {
    super(message);
  }
}

/** Subsonic error `40` (and OpenSubsonic `44`): bad credentials / API key. */
export class SubsonicAuthError extends SubsonicApiError {
  readonly name: string = "SubsonicAuthError";
  constructor(message: string, endpoint: string, code = 40) {
    super(message, code, endpoint);
  }
}

/** Transport-level failure: DNS, offline, TLS, HTTP status, garbage body. */
export class SubsonicNetworkError extends Error {
  readonly name = "SubsonicNetworkError";
  constructor(
    message: string,
    public readonly endpoint: string,
    public readonly url?: string
  ) {
    super(message);
  }
}

const ERROR_HINTS: Record<number, string> = {
  0: "Server reported a generic error",
  10: "Required parameter is missing",
  20: "Incompatible Subsonic client version",
  30: "Incompatible Subsonic server version",
  40: "Wrong username or password",
  41: "Token authentication is not supported for this user",
  42: "Provided authentication is not valid for this user",
  43: "Conflicting authentication parameters were sent",
  44: "Invalid OpenSubsonic API key",
  50: "User is not authorized for this operation",
  60: "Server tried to update Subsonic client",
  70: "Requested data was not found",
};

export function subsonicErrorMessage(code: number, serverMessage?: string): string {
  const hint = ERROR_HINTS[code] ?? "Subsonic request failed";
  return serverMessage?.trim() ? `${hint}: ${serverMessage.trim()}` : hint;
}

export interface SubsonicBaseFields {
  status: "ok" | "failed";
  version?: string;
  openSubsonic?: boolean;
  type?: string;
  serverVersion?: string;
  error?: { code?: number; message?: string; helpUrl?: string };
}

export interface SubsonicSong {
  id: string;
  parent?: string;
  isDir?: boolean;
  title?: string;
  album?: string;
  artist?: string;
  artists?: Array<{ id?: string; name?: string }>;
  track?: number;
  year?: number;
  genre?: string;
  coverArt?: string;
  size?: number;
  contentType?: string;
  suffix?: string;
  duration?: number;
  bitRate?: number;
  samplingRate?: number;
  channelCount?: number;
  path?: string;
  discNumber?: number;
  albumId?: string;
  artistId?: string;
  type?: string;
  isVideo?: boolean;
}

export interface SubsonicPlaylist {
  id: string;
  name?: string;
  comment?: string;
  owner?: string;
  songCount?: number;
  duration?: number;
  created?: string;
  changed?: string;
  coverArt?: string;
  entry?: SubsonicSong[];
}

export interface SubsonicAlbum {
  id: string;
  name?: string;
  artist?: string;
  artistId?: string;
  coverArt?: string;
  songCount?: number;
  duration?: number;
  year?: number;
  created?: string;
  song?: SubsonicSong[];
}

export interface SubsonicArtist {
  id: string;
  name?: string;
  albumCount?: number;
  coverArt?: string;
}

export type SubsonicAlbumListType =
  | "newest"
  | "recent"
  | "frequent"
  | "highest"
  | "alphabeticalByName"
  | "alphabeticalByArtist"
  | "starred"
  | "random";

export interface SubsonicPingResult {
  version: string;
  openSubsonic: boolean;
  serverType?: string;
  baseUrl: string;
}

export interface SubsonicStructuredLyrics {
  displayArtist?: string;
  displayTitle?: string;
  lang?: string;
  synced?: boolean;
  offset?: number;
  line?: Array<{ start?: number; value?: string }>;
}

export interface SubsonicClientOptions {
  now?: () => number;
  salt?: () => string;
  /** LAN probe timeout; the reference design uses a fast ~2 s fallback. */
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** How long a LAN probe result is trusted before re-probing. */
  probeTtlMs?: number;
  headers?: Record<string, string>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TTL_MS = 60_000;

export class SubsonicClient {
  private config: SubsonicServerConfig;
  private activeBase: string | null = null;
  private probedAt = 0;

  constructor(
    config: SubsonicServerConfig | Partial<SubsonicServerConfig>,
    private readonly fetchFn: SubsonicFetch,
    private readonly options: SubsonicClientOptions = {}
  ) {
    this.config = normalizeSubsonicConfig(config);
  }

  getConfig(): SubsonicServerConfig {
    return this.config;
  }

  setConfig(config: SubsonicServerConfig | Partial<SubsonicServerConfig>): void {
    this.config = normalizeSubsonicConfig(config);
    this.activeBase = null;
    this.probedAt = 0;
  }

  /** Force a fresh LAN/WAN probe on the next request. */
  resetFailover(): void {
    this.activeBase = null;
    this.probedAt = 0;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private probeTimeout(): number {
    return this.config.probeTimeoutMs ?? this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  }

  private requestTimeout(): number {
    return (
      this.config.requestTimeoutMs ??
      this.options.requestTimeoutMs ??
      DEFAULT_REQUEST_TIMEOUT_MS
    );
  }

  private authQuery(): Record<string, string> {
    return buildSubsonicAuthQuery(
      this.config,
      this.options.salt ? this.options.salt() : generateSalt()
    );
  }

  /**
   * Pick the base URL for this burst of requests:
   *  1. No LAN URL configured -> primary URL.
   *  2. LAN URL configured -> fast probe; success = LAN, failure = primary.
   *  3. Probe results are cached for `probeTtlMs` so playback doesn't stall.
   */
  async resolveBase(forceProbe = false): Promise<string> {
    const primary = this.config.serverUrl;
    const lan = this.config.localUrl;
    if (!lan || lan === primary) {
      this.activeBase = primary;
      return primary;
    }

    const now = this.now();
    if (!forceProbe && this.activeBase && now - this.probedAt < (this.options.probeTtlMs ?? DEFAULT_PROBE_TTL_MS)) {
      return this.activeBase;
    }

    this.probedAt = now;
    this.activeBase = (await this.probe(lan)) ? lan : primary;
    return this.activeBase;
  }

  private fallbackFor(base: string): string | null {
    const { serverUrl, localUrl } = this.config;
    if (base === serverUrl && localUrl && localUrl !== serverUrl) return localUrl;
    if (base === localUrl && serverUrl) return serverUrl;
    return null;
  }

  private async probe(base: string): Promise<boolean> {
    try {
      const url = buildSubsonicUrl(base, "ping", this.authQuery());
      const response = await this.fetchWithTimeout(url, this.probeTimeout());
      if (!response.ok) return false;
      const payload = parseEnvelope(await response.text(), "ping", url);
      return payload.status === "ok";
    } catch {
      return false;
    }
  }

  private fetchWithTimeout(
    url: string,
    timeoutMs: number
  ): Promise<SubsonicHttpResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Request timed out after ${timeoutMs} ms`)),
        timeoutMs
      );
    });
    const request = this.fetchFn(url, {
      headers: { Accept: "application/json", ...(this.options.headers ?? {}) },
      timeoutMs,
    });
    return Promise.race([request, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private async requestAt<T>(
    base: string,
    endpoint: string,
    params: Record<string, SubsonicQueryValue>,
    timeoutMs: number
  ): Promise<SubsonicBaseFields & T> {
    const url = buildSubsonicUrl(base, endpoint, {
      ...this.authQuery(),
      ...params,
    });

    let response: SubsonicHttpResponse;
    try {
      response = await this.fetchWithTimeout(url, timeoutMs);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SubsonicNetworkError(
        `Could not reach ${serverHost(base)}: ${detail}`,
        endpoint,
        url
      );
    }

    if (!response.ok) {
      throw new SubsonicNetworkError(
        `Server responded with HTTP ${response.status} (${serverHost(base)})`,
        endpoint,
        url
      );
    }

    const payload = parseEnvelope(await response.text(), endpoint, url);
    if (payload.status !== "ok") {
      const code = Number(payload.error?.code ?? 0);
      const message = subsonicErrorMessage(code, payload.error?.message);
      if (code === 40 || code === 41 || code === 42 || code === 44) {
        throw new SubsonicAuthError(message, endpoint, code);
      }
      throw new SubsonicApiError(message, code, endpoint);
    }
    return payload as SubsonicBaseFields & T;
  }

  private async request<T>(
    endpoint: string,
    params: Record<string, SubsonicQueryValue> = {}
  ): Promise<SubsonicBaseFields & T> {
    const base = await this.resolveBase();
    const timeoutMs = this.requestTimeout();
    try {
      return await this.requestAt<T>(base, endpoint, params, timeoutMs);
    } catch (err) {
      if (!(err instanceof SubsonicNetworkError)) throw err;
      const fallback = this.fallbackFor(base);
      if (!fallback) throw err;

      this.activeBase = fallback;
      this.probedAt = this.now();
      try {
        return await this.requestAt<T>(fallback, endpoint, params, timeoutMs);
      } catch (fallbackErr) {
        if (fallbackErr instanceof SubsonicNetworkError) {
          throw new SubsonicNetworkError(
            `${err.message}; fallback ${serverHost(fallback)} also failed: ${fallbackErr.message}`,
            endpoint,
            fallbackErr.url
          );
        }
        throw fallbackErr;
      }
    }
  }

  async ping(): Promise<SubsonicPingResult> {
    const res = await this.request("ping");
    return {
      version: res.version ?? this.config.apiVersion ?? "1.16.1",
      openSubsonic: res.openSubsonic === true,
      serverType: res.type,
      baseUrl: this.activeBase ?? this.config.serverUrl,
    };
  }

  async getPlaylists(): Promise<SubsonicPlaylist[]> {
    const res = await this.request<{ playlists?: { playlist?: SubsonicPlaylist[] } }>(
      "getPlaylists"
    );
    return res.playlists?.playlist ?? [];
  }

  async getPlaylist(id: string): Promise<SubsonicPlaylist> {
    const res = await this.request<{ playlist?: SubsonicPlaylist }>("getPlaylist", { id });
    if (!res.playlist) throw new SubsonicApiError("Playlist not found", 70, "getPlaylist");
    return res.playlist;
  }

  async getAlbumList2(
    type: SubsonicAlbumListType = "newest",
    size = 50,
    offset = 0
  ): Promise<SubsonicAlbum[]> {
    const res = await this.request<{ albumList2?: { album?: SubsonicAlbum[] } }>(
      "getAlbumList2",
      { type, size, offset }
    );
    return res.albumList2?.album ?? [];
  }

  async getAlbum(id: string): Promise<SubsonicAlbum> {
    const res = await this.request<{ album?: SubsonicAlbum }>("getAlbum", { id });
    if (!res.album) throw new SubsonicApiError("Album not found", 70, "getAlbum");
    return res.album;
  }

  async search3(
    query: string,
    options: {
      songCount?: number;
      albumCount?: number;
      artistCount?: number;
      songOffset?: number;
      albumOffset?: number;
    } = {}
  ): Promise<{
    songs: SubsonicSong[];
    albums: SubsonicAlbum[];
    artists: SubsonicArtist[];
  }> {
    const res = await this.request<{
      searchResult3?: {
        song?: SubsonicSong[];
        album?: SubsonicAlbum[];
        artist?: SubsonicArtist[];
      };
    }>("search3", {
      query,
      songCount: options.songCount ?? 50,
      albumCount: options.albumCount ?? 0,
      artistCount: options.artistCount ?? 0,
      songOffset: options.songOffset ?? 0,
      albumOffset: options.albumOffset ?? 0,
    });
    return {
      songs: res.searchResult3?.song ?? [],
      albums: res.searchResult3?.album ?? [],
      artists: res.searchResult3?.artist ?? [],
    };
  }

  /**
   * Build an authenticated `stream` URL. `format=raw` + no `maxBitRate`
   * streams the original lossless file; a bitrate triggers MP3 transcode.
   */
  async resolveStreamUrl(
    id: string,
    options: { maxBitRateKbps?: number | null; format?: "raw" | "mp3" | "aac" } = {}
  ): Promise<string> {
    const base = await this.resolveBase();
    const bitrate = options.maxBitRateKbps ?? null;
    const params: Record<string, SubsonicQueryValue> = { id };
    if (bitrate && bitrate > 0) {
      params.maxBitRate = Math.round(bitrate);
      params.format = options.format && options.format !== "raw" ? options.format : "mp3";
    } else {
      params.format = "raw";
    }
    return buildSubsonicUrl(base, "stream", { ...this.authQuery(), ...params });
  }

  async resolveCoverArtUrl(id: string, size = 300): Promise<string> {
    const base = await this.resolveBase();
    return buildSubsonicUrl(base, "getCoverArt", {
      ...this.authQuery(),
      id,
      size,
    });
  }

  /** Fire-and-forget scrobble (`submission=false` = now playing). */
  async scrobble(
    id: string,
    options: { submission?: boolean; timeMs?: number } = {}
  ): Promise<boolean> {
    try {
      await this.request("scrobble", {
        id,
        submission: options.submission !== false,
        time: options.timeMs ?? this.now(),
      });
      return true;
    } catch {
      return false;
    }
  }

  async getLyricsBySongId(id: string): Promise<SubsonicStructuredLyrics[]> {
    const res = await this.request<{
      lyricsList?: { structuredLyrics?: SubsonicStructuredLyrics[] };
    }>("getLyricsBySongId", { id });
    return res.lyricsList?.structuredLyrics ?? [];
  }

  async getLegacyLyrics(
    artist: string,
    title: string
  ): Promise<string | null> {
    const res = await this.request<{
      lyrics?: { value?: string; artist?: string; title?: string };
    }>("getLyrics", { artist, title });
    return res.lyrics?.value?.trim() || null;
  }
}

function parseEnvelope(
  text: string,
  endpoint: string,
  url: string
): SubsonicBaseFields {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SubsonicNetworkError(
      "Server did not return JSON — is this an OpenSubsonic / Subsonic server?",
      endpoint,
      url
    );
  }
  const payload = (body as Record<string, SubsonicBaseFields> | null)?.[
    "subsonic-response"
  ];
  if (!payload) {
    throw new SubsonicNetworkError(
      "Unexpected response shape (missing subsonic-response envelope)",
      endpoint,
      url
    );
  }
  return payload;
}

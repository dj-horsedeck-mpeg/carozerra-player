import {
  SUBSONIC_CONFIG_KEY,
  SubsonicAuthError,
  SubsonicClient,
  SubsonicNetworkError,
  SubsonicProvider,
  buildSubsonicAuthQuery,
  buildSubsonicUrl,
  describeSubsonicError,
  type AuthState,
  type MusicSourceProvider,
  type PagedResult,
  type ProviderCapabilities,
  type ResolvedPlayback,
  type SearchResults,
  type SearchType,
  type SubsonicAlbumListType,
  type SubsonicFetch,
  type SubsonicHttpResponse,
  type SubsonicServerConfig,
  type UnifiedPlaylist,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  isLegacyAuthTlsSafe,
  normalizeBitrate,
  type ServerPointer,
  type ServerProfile,
  type ServerSecret,
  type StreamBitrate,
} from "./profile";

export type MobileFetch = SubsonicFetch;

interface KeyValueStore {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
  del(key: string): void;
}

export interface MobileCryptoPort {
  getRandomBytes(byteCount: number): Uint8Array;
}

export interface MobileServerDeps {
  fetch: MobileFetch;
  crypto: MobileCryptoPort;
  platform?: "ios" | "android" | "other";
  now?: () => number;
  pingTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface GlobalFetchLikeResponse {
  url?: string;
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export type GlobalFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  }
) => Promise<GlobalFetchLikeResponse>;

const MAX_REDIRECTS = 2;
const DEFAULT_PING_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** How long a base URL is trusted before the primary is probed again. */
const BASE_HEALTH_TTL_MS = 30_000;
const IOS_INCOMPATIBLE_FORMATS = new Set(["ogg", "opus", "wma", "ape", "wv", "dsf"]);

function isTlsErrorDetail(detail: string): boolean {
  return /certificate|tls|ssl|handshake|self[- ]signed|unable to verify|hostname mismatch/i.test(
    detail
  );
}

/** Strip query strings, auth parameters and obvious secrets from error text. */
export function redactServerText(text: string): string {
  return String(text ?? "")
    .replace(/([?&](?:u|t|s|p|apiKey|password|token)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/enc:[0-9a-f]+/gi, "enc:[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/([?&][^=\s&]+=[^&\s"']+)/g, (match) => {
      // Never surface signed query strings in user-facing errors.
      return match.includes("=") ? "?[redacted]" : match;
    })
    .slice(0, 400);
}

export function sanitizeServerError(err: unknown): string {
  if (err instanceof SubsonicAuthError || err instanceof SubsonicNetworkError) {
    return redactServerText(err.message);
  }
  const message = err instanceof Error ? err.message : String(err);
  return redactServerText(message);
}

/**
 * Wrap the platform fetch with strict timeout + redirect rules:
 * - cross-origin redirects are rejected;
 * - same-origin redirects are followed at most twice;
 * - TLS errors are marked so failover never masks them.
 */
export function createSafeFetch(
  baseFetch: GlobalFetchLike = (url, init) =>
    (globalThis.fetch as unknown as GlobalFetchLike)(url, init)
): MobileFetch {
  const run = async (
    url: string,
    init: { headers?: Record<string, string>; timeoutMs?: number } | undefined,
    redirectsLeft: number
  ): Promise<SubsonicHttpResponse> => {
    const timeoutMs = init?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          reject(new Error(`Request timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      });

      const response = await Promise.race([
        baseFetch(url, {
          method: "GET",
          headers: { Accept: "application/json", ...(init?.headers ?? {}) },
          redirect: "manual",
          signal: controller?.signal,
        }),
        timeout,
      ]);

      // RN may follow redirects before returning a response, even in manual mode.
      if (response.url && new URL(response.url).origin !== new URL(url).origin) {
        throw new Error("Cross-origin redirect blocked");
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get("location") ?? null;
        if (!location) {
          throw new Error(`Redirect (HTTP ${response.status}) without Location header`);
        }
        let from: URL;
        let to: URL;
        try {
          from = new URL(url);
          to = new URL(location, url);
        } catch {
          throw new Error("Invalid redirect URL");
        }
        if (to.origin !== from.origin) {
          throw new Error("Cross-origin redirect blocked");
        }
        if (redirectsLeft <= 0) {
          throw new Error("Too many redirects");
        }
        return await run(
          to.toString(),
          { headers: init?.headers, timeoutMs },
          redirectsLeft - 1
        );
      }

      return {
        ok: response.ok,
        status: response.status,
        text: () => response.text(),
      };
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.includes("redirect") ||
          err.message.includes("Redirect") ||
          err.message.includes("timed out"))
      ) {
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      if (isTlsErrorDetail(detail)) {
        throw new Error(`TLS validation failed: ${redactServerText(detail)}`);
      }
      throw new Error(`Network request failed: ${redactServerText(detail)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return (url, init) => run(url, init, MAX_REDIRECTS);
}

/** Fresh random salt built from the injected platform crypto bytes. */
export function makeFreshSalt(crypto: MobileCryptoPort): string {
  const bytes = crypto.getRandomBytes(16);
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) {
    throw new Error("Crypto port returned insufficient random bytes.");
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createMemoryStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): T | null {
      return map.has(key) ? (map.get(key) as T) : null;
    },
    set<T>(key: string, value: T): void {
      map.set(key, value);
    },
    del(key: string): void {
      map.delete(key);
    },
  };
}

export function buildSubsonicConfig(
  pointer: ServerPointer,
  secret: ServerSecret,
  baseUrl: string = pointer.url
): SubsonicServerConfig {
  if (secret.kind === "password" && secret.legacyPasswordAuth) {
    if (!isLegacyAuthTlsSafe(pointer)) {
      throw new Error("Legacy password authentication is only allowed over HTTPS.");
    }
  }
  const bitrate = normalizeBitrate(pointer.bitrate);
  return {
    serverUrl: baseUrl,
    localUrl: null,
    username: secret.kind === "password" ? secret.username : null,
    password: secret.kind === "password" ? secret.password : null,
    apiKey: secret.kind === "apiKey" ? secret.apiKey : null,
    authMode:
      secret.kind === "apiKey"
        ? "apiKey"
        : secret.kind === "password" && secret.legacyPasswordAuth
          ? "password"
          : "token",
    clientName: "carozerra",
    apiVersion: "1.16.1",
    bitrateKbps: bitrate === "original" ? null : bitrate,
    probeTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  };
}

function shouldTranscodeToMp3(
  deps: MobileServerDeps,
  track: UnifiedTrack,
  bitrate: StreamBitrate
): boolean {
  if (bitrate !== "original") return true;
  const suffix = String(track.playbackRef.suffix ?? track.format ?? "")
    .toLowerCase()
    .replace(/^\./, "");
  if (!IOS_INCOMPATIBLE_FORMATS.has(suffix)) return false;
  if (deps.platform === "ios") return true;
  if (deps.platform === undefined) {
    const ua =
      typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "";
    return /iPhone|iPad|iPod/i.test(ua);
  }
  return false;
}

export interface StreamRequest {
  url: string;
  headers?: Record<string, string>;
}

/**
 * Build a fresh, authenticated stream/download URL immediately before use.
 * The returned value contains short-lived credentials and must never be
 * persisted, logged or cached on disk.
 */
export function buildFreshStreamRequest(
  pointer: ServerPointer,
  secret: ServerSecret,
  track: UnifiedTrack,
  baseUrl: string,
  deps: MobileServerDeps,
  quality: StreamBitrate = pointer.bitrate
): StreamRequest {
  const subsonicId = String(track.playbackRef.subsonicId ?? "");
  if (!subsonicId) throw new Error(`Missing Subsonic id for track ${track.id}.`);
  const config = buildSubsonicConfig(pointer, secret, baseUrl);
  const normalizedQuality = normalizeBitrate(quality);
  const salt = makeFreshSalt(deps.crypto);
  const auth = buildSubsonicAuthQuery(config, salt);
  const params: Record<string, string | number | null | undefined> = {
    ...auth,
    id: subsonicId,
  };
  if (normalizedQuality !== "original") {
    params.maxBitRate = normalizedQuality;
    params.format = "mp3";
  } else if (shouldTranscodeToMp3(deps, track, normalizedQuality)) {
    params.format = "mp3";
  } else {
    params.format = "raw";
  }
  return { url: buildSubsonicUrl(baseUrl, "stream", params) };
}

function createSubsonicProvider(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  baseUrl: string
): SubsonicProvider {
  const config = buildSubsonicConfig(pointer, secret, baseUrl);
  const store = createMemoryStore();
  store.set(SUBSONIC_CONFIG_KEY, config);
  return new SubsonicProvider(store, deps.fetch, {
    salt: () => makeFreshSalt(deps.crypto),
    now: deps.now,
    probeTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    headers: { Accept: "application/json" },
  });
}

/**
 * Thin MusicSourceProvider wrapper that always mints fresh stream credentials
 * and applies iOS transcode rules.
 */
export class MobileSubsonicSource implements MusicSourceProvider {
  readonly id = "subsonic" as const;
  readonly displayName = "Subsonic";
  readonly capabilities: ProviderCapabilities;

  private provider: SubsonicProvider;

  constructor(
    provider: SubsonicProvider,
    private readonly pointer: ServerPointer,
    private readonly secret: ServerSecret,
    private readonly deps: MobileServerDeps,
    private activeBase: string
  ) {
    this.provider = provider;
    this.capabilities = provider.capabilities;
  }

  getBaseUrl(): string {
    return this.activeBase;
  }

  setBaseUrl(baseUrl: string): void {
    this.activeBase = baseUrl;
    this.provider = createSubsonicProvider(
      this.pointer,
      this.secret,
      this.deps,
      baseUrl
    );
  }

  async getAuthState(): Promise<AuthState> {
    return this.provider.getAuthState();
  }

  async signIn(): Promise<AuthState> {
    return this.provider.getAuthState();
  }

  async signOut(): Promise<void> {
    await this.provider.signOut();
  }

  listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    return this.provider.listPlaylists();
  }

  getPlaylistTracks(
    playlistId: string,
    cursor?: string
  ): Promise<PagedResult<UnifiedTrack>> {
    return this.provider.getPlaylistTracks(playlistId, cursor);
  }

  search(
    query: string,
    types?: SearchType[],
    cursor?: string
  ): Promise<SearchResults> {
    return this.provider.search(query, types, cursor);
  }

  async resolvePlayback(track: UnifiedTrack): Promise<ResolvedPlayback> {
    return {
      kind: "stream-url",
      ...buildFreshStreamRequest(
        this.pointer,
        this.secret,
        track,
        this.activeBase,
        this.deps,
        this.pointer.bitrate
      ),
    };
  }

  getLyrics(track: UnifiedTrack): ReturnType<SubsonicProvider["getLyrics"]> {
    return this.provider.getLyrics(track);
  }

  listAlbums(
    type: SubsonicAlbumListType = "newest",
    size = 50,
    offset = 0
  ): ReturnType<SubsonicProvider["listAlbums"]> {
    return this.provider.listAlbums(type, size, offset);
  }

  getAlbum(id: string): ReturnType<SubsonicProvider["getAlbum"]> {
    return this.provider.getAlbum(id);
  }

  getCoverArtUrl(coverArtId: string, size = 300): Promise<string> {
    return this.provider.getCoverArtUrl(coverArtId, size);
  }

  scrobble(track: UnifiedTrack, submission = true): Promise<boolean> {
    return this.provider.scrobble(track, submission);
  }

  getRawProvider(): SubsonicProvider {
    return this.provider;
  }
}

export interface ServerIdentity {
  key: string;
  type: string;
  version: string;
  openSubsonic: boolean;
}

export interface ConnectionProbe {
  primary: {
    ok: boolean;
    error?: unknown;
    identity?: ServerIdentity;
  };
  lan: {
    attempted: boolean;
    ok: boolean;
    error?: unknown;
    identity?: ServerIdentity;
  };
}

function identityFromPing(ping: {
  serverType?: string;
  version: string;
  openSubsonic: boolean;
}): ServerIdentity {
  const type = String(ping.serverType ?? "subsonic").trim().toLowerCase() || "subsonic";
  const version = String(ping.version ?? "1.16.1").trim();
  const openSubsonic = ping.openSubsonic === true;
  return {
    key: `${type}|${version}|${openSubsonic ? "open" : "legacy"}`,
    type,
    version,
    openSubsonic,
  };
}

function isAuthError(err: unknown): boolean {
  if (err instanceof SubsonicAuthError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /Wrong username|Wrong password|Invalid OpenSubsonic API key|not authorized|authentication/i.test(
    msg
  );
}

function isTlsFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return isTlsErrorDetail(msg);
}

function isUnreachableOrTimeout(err: unknown): boolean {
  if (isAuthError(err) || isTlsFailure(err)) return false;
  if (err instanceof SubsonicNetworkError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|Could not reach|Network request failed|Failed to fetch|fetch failed|Network request failed/i.test(
    msg
  );
}

async function pingBase(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  baseUrl: string
): Promise<ServerIdentity> {
  const config = buildSubsonicConfig(pointer, secret, baseUrl);
  const client = new SubsonicClient(config, deps.fetch, {
    salt: () => makeFreshSalt(deps.crypto),
    now: deps.now,
    probeTimeoutMs: deps.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
    requestTimeoutMs: deps.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
  });
  const ping = await client.ping();
  return identityFromPing(ping);
}

function hashText(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

async function readEnvelope(
  deps: MobileServerDeps,
  url: string
): Promise<Record<string, unknown>> {
  const response = await deps.fetch(url, {
    headers: { Accept: "application/json" },
    timeoutMs: deps.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
  });
  if (!response.ok) return {};
  try {
    const body = JSON.parse(await response.text()) as Record<string, unknown>;
    return (body["subsonic-response"] as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

/** Server software and extensions, readable without sending any credential. */
async function publicFingerprint(
  deps: MobileServerDeps,
  baseUrl: string
): Promise<string> {
  const query = { v: "1.16.1", c: "carozerra", f: "json" };
  const [ping, extensions] = await Promise.all([
    readEnvelope(deps, buildSubsonicUrl(baseUrl, "ping", query)),
    readEnvelope(deps, buildSubsonicUrl(baseUrl, "getOpenSubsonicExtensions", query)),
  ]);
  if (!ping.version) throw new Error("Server did not identify itself.");
  const list = Array.isArray(extensions.openSubsonicExtensions)
    ? (extensions.openSubsonicExtensions as Array<{ name?: unknown }>)
    : [];
  const names = list.map((item) => String(item?.name ?? "")).sort();
  return hashText(
    JSON.stringify([String(ping.type ?? ""), ping.openSubsonic === true, names])
  );
}

/** The library's music folders; requires authentication. */
async function libraryFingerprint(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  baseUrl: string
): Promise<string> {
  const config = buildSubsonicConfig(pointer, secret, baseUrl);
  const auth = buildSubsonicAuthQuery(config, makeFreshSalt(deps.crypto));
  const envelope = await readEnvelope(
    deps,
    buildSubsonicUrl(baseUrl, "getMusicFolders", auth)
  );
  if (envelope.status !== "ok") throw new Error("Could not read the music folders.");
  const folders = (envelope.musicFolders as { musicFolder?: unknown } | undefined)
    ?.musicFolder;
  const ids = (Array.isArray(folders) ? (folders as Array<{ id?: unknown; name?: unknown }>) : [])
    .map((folder) => `${String(folder.id)}:${String(folder.name ?? "")}`)
    .sort();
  return hashText(JSON.stringify(ids));
}

async function fingerprintServer(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  baseUrl: string
): Promise<string> {
  const open = await publicFingerprint(deps, baseUrl);
  return `${open}.${await libraryFingerprint(pointer, secret, deps, baseUrl)}`;
}

const LAN_MISMATCH =
  "LAN server identity does not match the confirmed server. Refusing to use it.";

/**
 * Gate automatic LAN use on the pinned fingerprint. The credential-free half is
 * compared first, so an unrelated host on a reused address receives nothing.
 * A plain-HTTP host can still be imitated, so API keys require HTTPS.
 */
async function verifyPinnedLan(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  pin: string | undefined
): Promise<void> {
  const lan = pointer.localURL;
  if (!lan) throw new Error("No LAN URL configured.");
  if (secret.kind === "apiKey" && !lan.startsWith("https://")) {
    throw new Error("API keys are only sent to an HTTPS LAN address automatically.");
  }
  if (!pin) {
    throw new Error("LAN server has not been confirmed yet. Reconnect from Settings.");
  }
  const [open, library] = pin.split(".");
  if ((await publicFingerprint(deps, lan)) !== open) throw new Error(LAN_MISMATCH);
  if ((await libraryFingerprint(pointer, secret, deps, lan)) !== library) {
    throw new Error(LAN_MISMATCH);
  }
}

/**
 * Probe primary first with a 5 s timeout. LAN is used only on
 * timeout/unreachable errors, never after TLS or authentication failures.
 * `confirming` marks a user-initiated connection: the only time a LAN host is
 * contacted while the primary works, or trusted before a pin exists.
 */
export async function probeServer(
  pointer: ServerPointer,
  secret: ServerSecret,
  deps: MobileServerDeps,
  options: { confirming?: boolean } = {}
): Promise<{
  base: "primary" | "lan";
  baseUrl: string;
  identity: ServerIdentity;
  lanApproved: boolean;
  lanPin?: string;
}> {
  const confirming = options.confirming !== false;
  try {
    const identity = await pingBase(pointer, secret, deps, pointer.url);
    let lanApproved = false;
    let lanPin = pointer.lanPin;
    if (pointer.localURL && pointer.localURL !== pointer.url) {
      // Derived from the primary, so the pin follows server upgrades.
      lanPin = await fingerprintServer(pointer, secret, deps, pointer.url).catch(
        () => pointer.lanPin
      );
      if (confirming) try {
        const lanIdentity = await pingBase(
          pointer,
          secret,
          deps,
          pointer.localURL
        );
        if (
          lanIdentity.key !== identity.key ||
          (lanPin &&
            (await fingerprintServer(pointer, secret, deps, pointer.localURL)) !== lanPin)
        ) {
          throw new Error(LAN_MISMATCH);
        }
        lanApproved = true;
      } catch (lanErr) {
        if (lanErr instanceof Error && /identity does not match/i.test(lanErr.message)) {
          throw lanErr;
        }
        // LAN unreachable at connect time is fine; we'll try it only later on
        // primary timeout/unreachable and verify its identity before use.
        lanApproved = false;
      }
    }
    return {
      base: "primary",
      baseUrl: pointer.url,
      identity,
      lanApproved,
      ...(lanPin ? { lanPin } : {}),
    };
  } catch (primaryErr) {
    if (!isUnreachableOrTimeout(primaryErr) || !pointer.localURL) {
      throw primaryErr;
    }
    let lanPin = pointer.lanPin;
    if (lanPin || !confirming) {
      await verifyPinnedLan(pointer, secret, deps, lanPin);
    }
    const lanIdentity = await pingBase(pointer, secret, deps, pointer.localURL);
    lanPin ??= await fingerprintServer(pointer, secret, deps, pointer.localURL).catch(
      () => undefined
    );
    return {
      base: "lan",
      baseUrl: pointer.localURL,
      identity: lanIdentity,
      lanApproved: true,
      ...(lanPin ? { lanPin } : {}),
    };
  }
}

export interface MobileServerSession {
  pointer: ServerPointer;
  secret: ServerSecret;
  identity: ServerIdentity;
  usedLanAtConnect: boolean;
  lanApproved: boolean;
  source: MobileSubsonicSource;
  /** Base URL for a download/stream, cached and failing back to primary. */
  resolveDownloadBase(): Promise<string>;
  /** Forget cached health after a network change or stream failure. */
  invalidateBase(): void;
  dispose(): void;
  /** Mint a fresh authenticated request immediately before playback/download. */
  resolveFreshStream(
    track: UnifiedTrack,
    quality?: StreamBitrate
  ): Promise<StreamRequest>;
}

/**
 * Validate a profile against the network and create the runtime session.
 * Session state is in-memory only; never persist signed URLs or salts. The
 * returned `pointer.lanPin` is the one non-secret value worth persisting.
 */
export async function connectMobileServer(
  profile: ServerProfile,
  deps: MobileServerDeps,
  options: { confirming?: boolean } = {}
): Promise<MobileServerSession> {
  const { secret } = profile;
  const probe = await probeServer(profile.pointer, secret, deps, {
    confirming: options.confirming === true,
  });
  const pointer: ServerPointer = probe.lanPin
    ? { ...profile.pointer, lanPin: probe.lanPin }
    : profile.pointer;
  const identity = probe.identity;
  const now = deps.now ?? (() => Date.now());
  let activeBase = probe.baseUrl;
  let lanApproved = probe.lanApproved;
  let checkedAt: number | null = now();
  let inFlight: Promise<string> | null = null;
  let failbackTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const provider = createSubsonicProvider(pointer, secret, deps, activeBase);
  const source = new MobileSubsonicSource(provider, pointer, secret, deps, activeBase);

  const onLan = () => activeBase !== pointer.url;

  const use = (base: string): string => {
    if (base !== activeBase) {
      activeBase = base;
      source.setBaseUrl(base);
    }
    checkedAt = now();
    scheduleFailback();
    return base;
  };

  const probeBases = async (): Promise<string> => {
    try {
      await pingBase(pointer, secret, deps, pointer.url);
      return use(pointer.url);
    } catch (err) {
      if (!isUnreachableOrTimeout(err) || !pointer.localURL) throw err;
      try {
        if (!lanApproved) {
          await verifyPinnedLan(pointer, secret, deps, pointer.lanPin);
          lanApproved = true;
        }
      } catch (lanErr) {
        use(pointer.url);
        checkedAt = null;
        throw lanErr;
      }
      return use(pointer.localURL);
    }
  };

  /** Single flight: concurrent callers share one probe. */
  const refresh = (): Promise<string> =>
    (inFlight ??= probeBases().finally(() => {
      inFlight = null;
    }));

  function scheduleFailback(): void {
    if (failbackTimer !== null) clearTimeout(failbackTimer);
    failbackTimer = null;
    if (disposed || !onLan()) return;
    failbackTimer = setTimeout(() => {
      failbackTimer = null;
      void refresh().catch(() => {});
    }, BASE_HEALTH_TTL_MS);
  }
  scheduleFailback();

  const resolveDownloadBase = async (): Promise<string> => {
    if (!pointer.localURL) return pointer.url;
    if (checkedAt !== null && now() - checkedAt < BASE_HEALTH_TTL_MS) return activeBase;
    if (checkedAt !== null && onLan()) {
      // Keep streaming from the LAN while the primary is re-probed.
      void refresh().catch(() => {});
      return activeBase;
    }
    return refresh();
  };

  return {
    pointer,
    secret,
    identity,
    usedLanAtConnect: probe.base === "lan",
    get lanApproved() {
      return lanApproved;
    },
    source,
    resolveDownloadBase,
    invalidateBase() {
      // The LAN address may now belong to another network: verify it again.
      checkedAt = null;
      lanApproved = false;
      if (onLan()) {
        activeBase = pointer.url;
        source.setBaseUrl(activeBase);
      }
      if (pointer.localURL) void refresh().catch(() => {});
    },
    dispose() {
      disposed = true;
      if (failbackTimer !== null) clearTimeout(failbackTimer);
      failbackTimer = null;
    },
    async resolveFreshStream(track, quality = pointer.bitrate) {
      const base = await resolveDownloadBase();
      return buildFreshStreamRequest(
        pointer,
        secret,
        track,
        base,
        deps,
        quality
      );
    },
  };
}

/** Lightweight ping-only helper used by the Connection screen before saving. */
export async function testServerConnection(
  profile: ServerProfile,
  deps: MobileServerDeps
): Promise<{ ok: true; message: string; identity: ServerIdentity; baseUrl: string } | { ok: false; message: string }> {
  try {
    const probe = await probeServer(profile.pointer, profile.secret, deps);
    return {
      ok: true,
      message: `Connected to ${new URL(probe.baseUrl).host} · ${probe.identity.openSubsonic ? "OpenSubsonic" : "Subsonic"} ${probe.identity.version}`,
      identity: probe.identity,
      baseUrl: probe.baseUrl,
    };
  } catch (err) {
    return { ok: false, message: sanitizeServerError(err) };
  }
}

export function describeMobileServerError(err: unknown): string {
  if (
    err instanceof SubsonicAuthError ||
    err instanceof SubsonicNetworkError
  ) {
    return sanitizeServerError(err);
  }
  return redactServerText(describeSubsonicError(err));
}

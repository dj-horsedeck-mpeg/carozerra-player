/**
 * Soranix-inspired Spotify Web API rate limiter, endpoint budget tracker,
 * persistent 429 cooldowns, and LRU metadata cache (runtime-agnostic).
 */

export interface KeyValueStore {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
  del(key: string): void;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const API_BASE = "https://api.spotify.com/v1";

/** Rolling 30-minute safety budgets per normalized endpoint kind. */
export const SPOTIFY_ENDPOINT_BUDGETS: Record<string, number> = {
  "/artists/x/albums": 20,
  "/artists/x": 30,
  "/me/playlists": 6,
  "/playlists/x/items": 60,
  "/playlists/x/tracks": 60,
};

const BUDGET_WINDOW_MS = 30 * 60_000;
const MAX_CACHE_ENTRIES = 400;

export function normalizeSpotifyEndpointKey(pathOrUrl: string): string {
  return String(pathOrUrl)
    .replace(API_BASE, "")
    .split("?")[0]!
    .replace(/\/[0-9A-Za-z]{22}(?=\/|$)/g, "/x");
}

export class SpotifyApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly waitMs?: number
  ) {
    super(message);
    this.name = "SpotifyApiError";
  }
}

interface CacheEntry<T> {
  at: number;
  data: T;
}

export class SpotifyRateLimitedClient {
  private active = 0;
  private lastReqAt = 0;
  private pauseUntil = 0;
  private keyPause: Record<string, number> = {};
  private reqHist: Record<string, number[]> = {};
  private cacheIndex: string[] = [];
  private readonly memCache = new Map<string, CacheEntry<unknown>>();

  constructor(
    private readonly store: KeyValueStore,
    private readonly fetchFn: FetchLike,
    private readonly getToken: () => Promise<string>,
    private readonly onUnauthorized?: () => Promise<void>,
    private readonly nowFn: () => number = () => Date.now()
  ) {
    this.keyPause = this.store.get<Record<string, number>>("sp:reqPause") ?? {};
    this.reqHist = this.store.get<Record<string, number[]>>("sp:reqHist") ?? {};
    this.cacheIndex = this.store.get<string[]>("sp:cacheIdx") ?? [];
    const now = this.nowFn();
    for (const k of Object.keys(this.keyPause)) {
      if (normalizeSpotifyEndpointKey(k) !== k || (this.keyPause[k] ?? 0) < now) {
        delete this.keyPause[k];
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  recentRequestCount(kind: string): number {
    const cutoff = this.nowFn() - BUDGET_WINDOW_MS;
    const hist = this.reqHist[kind] ?? [];
    while (hist.length && hist[0]! < cutoff) hist.shift();
    this.reqHist[kind] = hist;
    return hist.length;
  }

  isOverBudget(pathOrUrl: string): boolean {
    const kind = normalizeSpotifyEndpointKey(pathOrUrl);
    const limit = SPOTIFY_ENDPOINT_BUDGETS[kind];
    return limit != null && this.recentRequestCount(kind) >= limit;
  }

  pausedForMs(pathOrUrl: string): number {
    const kind = normalizeSpotifyEndpointKey(pathOrUrl);
    const now = this.nowFn();
    return Math.max(0, (this.keyPause[kind] ?? 0) - now, this.pauseUntil - now);
  }

  private noteRequest(kind: string): void {
    if (SPOTIFY_ENDPOINT_BUDGETS[kind] == null) return;
    this.recentRequestCount(kind);
    const arr = (this.reqHist[kind] ??= []);
    arr.push(this.nowFn());
    this.store.set("sp:reqHist", this.reqHist);
  }

  private async waitSlot(bulk: boolean): Promise<void> {
    for (;;) {
      const now = this.nowFn();
      if (this.pauseUntil > now) {
        await this.sleep(Math.min(this.pauseUntil - now, 1000));
        continue;
      }
      const minGap = bulk ? 350 : 110;
      const maxConcurrent = bulk ? 1 : 3;
      const waitGap = minGap - (now - this.lastReqAt);
      if (this.active < maxConcurrent && waitGap <= 0) {
        this.active++;
        this.lastReqAt = now;
        return;
      }
      await this.sleep(Math.max(25, waitGap));
    }
  }

  private readCache<T>(path: string, ttlMs: number): T | null {
    const key = `sp:get:${path}`;
    const entry =
      (this.memCache.get(key) as CacheEntry<T> | undefined) ??
      this.store.get<CacheEntry<T>>(key);
    if (!entry) return null;
    if (this.nowFn() - entry.at >= ttlMs) return null;
    this.memCache.set(key, entry);
    return entry.data;
  }

  private writeCache<T>(path: string, data: T): void {
    const key = `sp:get:${path}`;
    const entry: CacheEntry<T> = { at: this.nowFn(), data };
    this.memCache.set(key, entry);
    this.store.set(key, entry);
    this.cacheIndex = this.cacheIndex.filter((p) => p !== path);
    this.cacheIndex.push(path);
    while (this.cacheIndex.length > MAX_CACHE_ENTRIES) {
      const evicted = this.cacheIndex.shift();
      if (evicted) {
        const ek = `sp:get:${evicted}`;
        this.memCache.delete(ek);
        this.store.del(ek);
      }
    }
    this.store.set("sp:cacheIdx", this.cacheIndex);
  }

  async request<T = unknown>(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      bulk?: boolean;
      cacheTtlMs?: number;
    } = {},
    attempt = 0
  ): Promise<T> {
    const method = (opts.method ?? "GET").toUpperCase();
    const cacheTtlMs = opts.cacheTtlMs ?? 0;

    if (cacheTtlMs > 0 && method === "GET" && attempt === 0) {
      const cached = this.readCache<T>(path, cacheTtlMs);
      if (cached !== null) return cached;
    }

    const key = normalizeSpotifyEndpointKey(path);
    const held = (this.keyPause[key] ?? 0) - this.nowFn();
    if (held > 0) {
      throw new SpotifyApiError(
        `Spotify asked to wait ${Math.ceil(held / 60_000)} min`,
        429,
        held
      );
    }

    const token = await this.getToken();
    await this.waitSlot(Boolean(opts.bulk));
    this.noteRequest(key);

    let resp: Awaited<ReturnType<FetchLike>>;
    try {
      const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
      resp = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(opts.body != null ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body != null ? JSON.stringify(opts.body) : undefined,
      });
    } finally {
      this.active--;
    }

    if (resp.status === 401 && attempt < 1) {
      await this.onUnauthorized?.();
      return this.request<T>(path, opts, attempt + 1);
    }

    if (resp.status === 429) {
      const txt = await resp.text().catch(() => "");
      const quota = /QUOTA_EXCEEDED/.test(txt);
      const ra = Number.parseInt(resp.headers.get("Retry-After") ?? "", 10);
      const fallbackSecs = quota ? 1800 : [2, 6, 15][Math.min(attempt, 2)]!;
      const waitMs = (Number.isFinite(ra) && ra > 0 ? ra : fallbackSecs) * 1000;

      if (quota || waitMs > 60_000) {
        this.keyPause[key] = this.nowFn() + waitMs;
        this.store.set("sp:reqPause", this.keyPause);
        throw new SpotifyApiError(
          `Spotify asked to wait ${Math.ceil(waitMs / 60_000)} min`,
          429,
          waitMs
        );
      }

      this.pauseUntil = Math.max(this.pauseUntil, this.nowFn() + waitMs);
      if (attempt < 3) {
        return this.request<T>(path, opts, attempt + 1);
      }
      throw new SpotifyApiError("Spotify rate limited (429)", 429, waitMs);
    }

    const txt = resp.status === 204 ? "" : await resp.text();
    let parsed: unknown = null;
    try {
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = null;
    }

    if (!resp.ok) {
      if (resp.status === 400 && /limit=50/.test(path) && attempt < 1) {
        return this.request<T>(
          path.replace("limit=50", "limit=10"),
          opts,
          attempt + 1
        );
      }
      const errObj = parsed as { error?: { message?: string }; error_description?: string } | null;
      throw new SpotifyApiError(
        errObj?.error?.message || errObj?.error_description || `HTTP ${resp.status}`,
        resp.status
      );
    }

    if (this.keyPause[key]) {
      delete this.keyPause[key];
      this.store.set("sp:reqPause", this.keyPause);
    }

    if (cacheTtlMs > 0 && method === "GET" && parsed != null) {
      this.writeCache(path, parsed as T);
    }
    return parsed as T;
  }
}

import {
  LocalMusicProvider,
  type PagedResult,
  type SearchResults,
  type UnifiedPlaylist,
  type UnifiedTrack,
} from "@carozerra/core/mobile";

import type {
  MobileSubsonicSource,
  StreamRequest,
} from "../server/subsonic";

export type AlbumSection =
  | "newest"
  | "recent"
  | "frequent"
  | "highest"
  | "alphabeticalByName"
  | "alphabeticalByArtist"
  | "starred"
  | "random";

export interface CatalogCapabilities {
  hasSubsonic: boolean;
  hasLocal: boolean;
  canBrowseAlbums: boolean;
  canSearch: boolean;
  canDownload: boolean;
  canStreamDirect: boolean;
}

export interface CatalogSources {
  subsonic?: MobileSubsonicSource | null;
  local?: LocalMusicProvider | null;
}

const DEFAULT_PAGE = 50;

function parseOffset(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  const value = Number(cursor);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function slicePage<T>(
  all: readonly T[],
  cursor: string | null | undefined,
  limit: number
): PagedResult<T> {
  const offset = parseOffset(cursor);
  const size = Math.max(1, Math.min(500, Math.floor(limit) || DEFAULT_PAGE));
  const items = all.slice(offset, offset + size);
  const next = offset + items.length;
  return {
    items,
    total: all.length,
    nextCursor: next < all.length ? String(next) : null,
  };
}

function collectionSourceFor(id: string): "subsonic" | "local" | null {
  if (id.startsWith("pl:") || id.startsWith("album:")) return "subsonic";
  if (id.startsWith("local")) return "local";
  return null;
}

/**
 * Unified library facade consumed by mobile screens.
 *
 * Playlists and albums are exposed only as `UnifiedPlaylist`/`UnifiedTrack`
 * values; capabilities (never provider internals) drive UI affordances.
 * Signed artwork URLs stay in memory and are never written to storage.
 */
export class MobileLibraryCatalog {
  private subsonic: MobileSubsonicSource | null = null;
  private local: LocalMusicProvider | null = null;
  private playlistsCache: UnifiedPlaylist[] | null = null;

  constructor(sources: CatalogSources = {}) {
    this.subsonic = sources.subsonic ?? null;
    this.local = sources.local ?? null;
  }

  setSources(sources: CatalogSources): void {
    if ("subsonic" in sources) this.subsonic = sources.subsonic ?? null;
    if ("local" in sources) this.local = sources.local ?? null;
    this.invalidate();
  }

  setSubsonicSource(source: MobileSubsonicSource | null): void {
    this.subsonic = source;
    this.invalidate();
  }

  setLocalProvider(provider: LocalMusicProvider | null): void {
    this.local = provider;
    this.invalidate();
  }

  invalidate(): void {
    this.playlistsCache = null;
  }

  getCapabilities(): CatalogCapabilities {
    const sub = this.subsonic?.capabilities;
    const local = this.local?.capabilities;
    return {
      hasSubsonic: Boolean(this.subsonic),
      hasLocal: Boolean(this.local),
      canBrowseAlbums: Boolean(this.subsonic),
      canSearch: Boolean(sub?.canSearch || local?.canSearch),
      canDownload: Boolean(sub?.supportsOfflineCache),
      canStreamDirect: Boolean(sub?.canStreamDirect || local?.canStreamDirect),
    };
  }

  private async loadAllPlaylists(): Promise<UnifiedPlaylist[]> {
    if (this.playlistsCache) return this.playlistsCache;
    const lists: UnifiedPlaylist[] = [];
    if (this.local) {
      try {
        const page = await this.local.listPlaylists();
        lists.push(...page.items);
      } catch {
        // Local library is optional while offline; remote playlists remain usable.
      }
    }
    if (this.subsonic) {
      const page = await this.subsonic.listPlaylists();
      lists.push(...page.items);
    }
    this.playlistsCache = lists;
    return lists;
  }

  async listPlaylistsPage(
    cursor: string | null = null,
    limit = DEFAULT_PAGE
  ): Promise<PagedResult<UnifiedPlaylist>> {
    const all = await this.loadAllPlaylists();
    return slicePage(all, cursor, limit);
  }

  async listAlbumCollectionsPage(
    type: AlbumSection = "newest",
    cursor: string | null = null,
    limit = 25
  ): Promise<PagedResult<UnifiedPlaylist>> {
    const source = this.subsonic;
    if (!source) {
      return { items: [], total: 0, nextCursor: null };
    }
    const offset = parseOffset(cursor);
    const size = Math.max(1, Math.min(500, Math.floor(limit) || 25));
    const page = await source.listAlbums(type, size, offset);
    const items = await Promise.all(
      page.items.map(async (album): Promise<UnifiedPlaylist> => {
        let artworkUrl: string | null = null;
        if (album.coverArtId) {
          try {
            artworkUrl = await source.getCoverArtUrl(album.coverArtId, 300);
          } catch {
            artworkUrl = null;
          }
        }
        return {
          id: `album:${album.id}`,
          source: "subsonic",
          name: album.name,
          subtitle: ["Album", album.artist].filter(Boolean).join(" \u00b7 "),
          trackCount: album.trackCount,
          artworkUrl,
          editable: false,
        };
      })
    );
    return {
      items,
      total: offset + items.length + (page.nextCursor ? 1 : 0),
      nextCursor: page.nextCursor,
    };
  }

  async getCollectionTracks(
    collectionId: string,
    cursor: string | null = null,
    limit = 500
  ): Promise<PagedResult<UnifiedTrack>> {
    const size = Math.max(1, Math.min(2000, Math.floor(limit) || 500));
    const offset = parseOffset(cursor);
    const preferred = collectionSourceFor(collectionId);
    let provider: MobileSubsonicSource | LocalMusicProvider | null = null;
    if (preferred === "subsonic") provider = this.subsonic;
    else if (preferred === "local") provider = this.local;
    else provider = this.local ?? this.subsonic;

    if (!provider) return { items: [], total: 0, nextCursor: null };
    const all = await provider.getPlaylistTracks(collectionId);
    return slicePage(all.items, String(offset), size);
  }

  async search(
    query: string,
    types?: Array<"track" | "album" | "artist" | "playlist">,
    cursor: string | null = null,
    limit = DEFAULT_PAGE
  ): Promise<SearchResults> {
    const term = query.trim();
    if (!term) {
      return {
        tracks: { items: [], total: 0, nextCursor: null },
        playlists: { items: [], total: 0, nextCursor: null },
      };
    }

    const tasks: Array<Promise<SearchResults>> = [];
    if (this.local) {
      tasks.push(this.local.search(term, types));
    }
    if (this.subsonic) {
      tasks.push(this.subsonic.search(term, types));
    }
    const settled = await Promise.allSettled(tasks);
    const fulfilled = settled
      .filter(
        (entry): entry is PromiseFulfilledResult<SearchResults> =>
          entry.status === "fulfilled"
      )
      .map((entry) => entry.value);
    if (!fulfilled.length && settled.length) {
      const first = settled.find(
        (entry): entry is PromiseRejectedResult => entry.status === "rejected"
      );
      throw first?.reason ?? new Error("Search failed.");
    }

    const tracks = fulfilled.flatMap((result) => result.tracks.items);
    const playlists = fulfilled.flatMap((result) => result.playlists.items);
    return {
      tracks: slicePage(tracks, cursor, limit),
      playlists: slicePage(playlists, cursor, limit),
    };
  }

  /** Request fresh live credentials for a track via the connected session. */
  async resolveTrackStream(
    track: UnifiedTrack,
    session: MobileSubsonicSource | null = this.subsonic
  ): Promise<StreamRequest | null> {
    if (!session || track.source !== "subsonic") return null;
    const resolved = await session.resolvePlayback(track);
    if (resolved.kind !== "stream-url") return null;
    return { url: resolved.url, headers: resolved.headers };
  }
}

export interface DebouncedSearchResult<T> {
  query: string;
  result: T | null;
  error: Error | null;
}

/**
 * Debounce search input and ignore stale responses by generation token.
 * Works with real timers in the app and fake timers in tests.
 */
export class DebouncedSearch<T> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly runner: (query: string) => Promise<T>,
    private readonly onResult: (outcome: DebouncedSearchResult<T>) => void,
    private readonly delayMs = 250
  ) {}

  schedule(query: string): void {
    if (this.disposed) return;
    const myGeneration = ++this.generation;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || myGeneration !== this.generation) return;
      void this.runner(query).then(
        (result) => {
          if (this.disposed || myGeneration !== this.generation) return;
          this.onResult({ query, result, error: null });
        },
        (err: unknown) => {
          if (this.disposed || myGeneration !== this.generation) return;
          this.onResult({
            query,
            result: null,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      );
    }, Math.max(0, this.delayMs));
  }

  cancel(): void {
    this.generation += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

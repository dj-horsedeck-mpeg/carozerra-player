import type {
  MusicSourceProvider,
  UnifiedPlaylist,
  UnifiedTrack,
} from "@carozerra/core";

export interface SourceRefreshState {
  playlists: UnifiedPlaylist[];
  activePlaylistId: string;
  visibleTracks: UnifiedTrack[];
}

export interface SourceRefreshHost<S extends string = string> {
  getActiveSource(): S;
  getProvider(source: S): MusicSourceProvider | undefined;
  getSearchQuery(): string;
  getQueueTracks(): UnifiedTrack[];
  getState(): SourceRefreshState;
  applyState(patch: Partial<SourceRefreshState>): void;
  setBannerNotice(message: string | null): void;
  renderSourceTabs(): void;
  renderSourceActions(
    provider: MusicSourceProvider | undefined,
    targetSource: S,
    isCancelled?: () => boolean
  ): Promise<void>;
  renderDrawerLists(): void;
  updateDrawerHeight?(source: S): void;
  rescanLocal?(): Promise<void>;
}

export function formatSourceLoadError(
  sourceLabel: string,
  subject: string,
  detail: unknown
): string {
  const message =
    detail instanceof Error && detail.message.trim()
      ? detail.message.trim()
      : typeof detail === "string" && detail.trim()
        ? detail.trim()
        : "Unknown error";
  return `Could not load ${sourceLabel} ${subject}: ${message}`;
}

/**
 * Coordinates source switches, playlist listing, and track loads with a
 * monotonic generation counter so stale async work can never overwrite the
 * newly-selected source's view state.
 */
export class SourceRefreshController<S extends string = string> {
  private sourceRefreshSeq = 0;

  constructor(private readonly host: SourceRefreshHost<S>) {}

  get currentSeq(): number {
    return this.sourceRefreshSeq;
  }

  /**
   * Invalidate any in-flight refresh and synchronously clear library state
   * when `activeSource` changes. The caller updates `activeSource` first.
   */
  resetForSourceSwitch(): void {
    this.sourceRefreshSeq += 1;
    this.host.applyState({
      playlists: [],
      activePlaylistId: "",
      visibleTracks: [],
    });
    this.host.renderDrawerLists();
  }

  private isStale(seq: number, targetSource: S): boolean {
    return seq !== this.sourceRefreshSeq || this.host.getActiveSource() !== targetSource;
  }

  async loadActivePlaylistTracks(
    targetSource: S = this.host.getActiveSource(),
    targetPlaylistId: string = this.host.getState().activePlaylistId,
    seq: number = ++this.sourceRefreshSeq
  ): Promise<void> {
    if (this.isStale(seq, targetSource)) return;
    if ((targetSource as string) === "queue") {
      this.host.applyState({ visibleTracks: this.host.getQueueTracks() });
      this.host.renderDrawerLists();
      return;
    }

    const prov = this.host.getProvider(targetSource);
    if (!prov) {
      if (this.isStale(seq, targetSource)) return;
      this.host.applyState({ visibleTracks: [] });
      this.host.renderDrawerLists();
      return;
    }

    const q = this.host.getSearchQuery().trim();
    try {
      if (q) {
        const res = await prov.search(q);
        if (this.isStale(seq, targetSource)) return;
        this.host.applyState({ visibleTracks: res.tracks.items });
      } else if (targetPlaylistId) {
        const res = await prov.getPlaylistTracks(targetPlaylistId);
        if (this.isStale(seq, targetSource)) return;
        this.host.applyState({ visibleTracks: res.items });
      } else {
        this.host.applyState({ visibleTracks: [] });
      }
    } catch (err) {
      if (this.isStale(seq, targetSource)) return;
      this.host.applyState({ visibleTracks: [] });
      this.host.setBannerNotice(
        formatSourceLoadError(
          prov.displayName || String(targetSource),
          "playlist tracks",
          err
        )
      );
    }
    if (this.isStale(seq, targetSource)) return;
    this.host.renderDrawerLists();
  }

  async refreshActiveSource(rescanLocal = false): Promise<void> {
    const targetSource = this.host.getActiveSource();
    const seq = ++this.sourceRefreshSeq;
    this.host.renderSourceTabs();
    if (this.isStale(seq, targetSource)) return;
    this.host.updateDrawerHeight?.(targetSource);

    const prov =
      (targetSource as string) === "queue"
        ? undefined
        : this.host.getProvider(targetSource);
    await this.host.renderSourceActions(prov, targetSource, () =>
      this.isStale(seq, targetSource)
    );
    if (this.isStale(seq, targetSource)) return;

    if ((targetSource as string) === "queue") {
      await this.loadActivePlaylistTracks(targetSource, "", seq);
      return;
    }
    if ((targetSource as string) === "local" && rescanLocal) {
      await this.host.rescanLocal?.();
      if (this.isStale(seq, targetSource)) return;
    }
    if (!prov) return;

    let nextPlaylists: UnifiedPlaylist[] = [];
    let nextPlaylistId = "";
    let listError: string | null = null;
    try {
      const auth = await prov.getAuthState();
      if (this.isStale(seq, targetSource)) return;
      if (auth.connected) {
        const listed = await prov.listPlaylists();
        if (this.isStale(seq, targetSource)) return;
        nextPlaylists = listed.items;
        const currentId = this.host.getState().activePlaylistId;
        nextPlaylistId = nextPlaylists.some((p) => p.id === currentId)
          ? currentId
          : nextPlaylists[0]?.id ?? "";
      }
    } catch (err) {
      if (this.isStale(seq, targetSource)) return;
      nextPlaylists = [];
      nextPlaylistId = "";
      listError = formatSourceLoadError(
        prov.displayName || String(targetSource),
        "playlists",
        err
      );
    }
    if (this.isStale(seq, targetSource)) return;
    this.host.applyState({
      playlists: nextPlaylists,
      activePlaylistId: nextPlaylistId,
      ...(listError ? { visibleTracks: [] } : {}),
    });
    this.host.renderDrawerLists();
    if (listError) {
      this.host.setBannerNotice(listError);
      return;
    }
    await this.loadActivePlaylistTracks(targetSource, nextPlaylistId, seq);
  }
}

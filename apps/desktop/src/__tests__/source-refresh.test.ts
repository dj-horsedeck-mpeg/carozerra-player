import { describe, expect, it } from "vitest";
import type {
  MusicSourceProvider,
  PagedResult,
  SourceId,
  UnifiedPlaylist,
  UnifiedTrack,
} from "@carozerra/core";
import {
  SourceRefreshController,
  type SourceRefreshHost,
  type SourceRefreshState,
} from "../renderer/source-refresh.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const emptyTracks: PagedResult<UnifiedTrack> = {
  items: [],
  total: 0,
  nextCursor: null,
};
const emptyPlaylists: PagedResult<UnifiedPlaylist> = {
  items: [],
  total: 0,
  nextCursor: null,
};

function makeProvider(
  id: SourceId,
  overrides: Partial<
    Pick<
      MusicSourceProvider,
      "getAuthState" | "listPlaylists" | "getPlaylistTracks" | "search"
    >
  > = {}
): MusicSourceProvider {
  return {
    id,
    displayName: id === "spotify-premium" ? "Spotify (Premium)" : id,
    capabilities: {
      compliance: "store-safe",
      canBrowsePlaylists: true,
      canEditPlaylists: true,
      canSearch: true,
      canStreamDirect: false,
      canRemoteControl: false,
      supportsOfflineCache: false,
    },
    getAuthState: async () => ({ connected: true }),
    signIn: async () => ({ connected: true }),
    signOut: async () => {},
    listPlaylists: async () => emptyPlaylists,
    getPlaylistTracks: async () => emptyTracks,
    search: async () => ({ tracks: emptyTracks, playlists: emptyPlaylists }),
    resolvePlayback: async () => ({ kind: "stream-url", url: "" }),
    ...overrides,
  };
}

const localPlaylists: UnifiedPlaylist[] = [
  { id: "local:all", source: "local", name: "All Local Songs", trackCount: 2 },
  { id: "local:music", source: "local", name: "Music", trackCount: 1 },
];

const localTracks: UnifiedTrack[] = [
  {
    id: "file:local-1",
    source: "local",
    title: "Local Song",
    artists: ["Local Artist"],
    album: "Local Album",
    durationMs: 120_000,
    playable: true,
    playbackRef: {},
  },
];

const spotifyPlaylists: UnifiedPlaylist[] = [
  {
    id: "37i9dQZF1DXcBWIGoYBM5M",
    source: "spotify-premium",
    name: "Spotify Mix",
    trackCount: 1,
  },
];

const spotifyTracks: UnifiedTrack[] = [
  {
    id: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
    source: "spotify-premium",
    title: "Midnight City",
    artists: ["M83"],
    album: "Hurry Up, We're Dreaming",
    durationMs: 243_000,
    playable: true,
    playbackRef: { uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC" },
  },
];

function createHarness(providers: Partial<Record<SourceId | "queue", MusicSourceProvider>>) {
  const state: SourceRefreshState = {
    playlists: [],
    activePlaylistId: "",
    visibleTracks: [],
  };
  const notices: Array<string | null> = [];
  const renderLog: string[] = [];
  let activeSource: SourceId | "queue" = "local";
  const host: SourceRefreshHost<SourceId | "queue"> = {
    getActiveSource: () => activeSource,
    getProvider: (source) => providers[source],
    getSearchQuery: () => "",
    getQueueTracks: () => [],
    getState: () => state,
    applyState: (patch) => {
      if (patch.playlists !== undefined) state.playlists = patch.playlists;
      if (patch.activePlaylistId !== undefined) {
        state.activePlaylistId = patch.activePlaylistId;
      }
      if (patch.visibleTracks !== undefined) state.visibleTracks = patch.visibleTracks;
    },
    setBannerNotice: (msg) => {
      notices.push(msg);
    },
    renderSourceTabs: () => {
      renderLog.push("tabs");
    },
    renderSourceActions: async (_prov, source) => {
      renderLog.push(`actions:${source}`);
    },
    renderDrawerLists: () => {
      renderLog.push("drawer");
    },
    updateDrawerHeight: () => {},
  };
  const controller = new SourceRefreshController<SourceId | "queue">(host);
  return {
    controller,
    state,
    notices,
    renderLog,
    switchTo(next: SourceId | "queue") {
      activeSource = next;
      controller.resetForSourceSwitch();
    },
  };
}

describe("SourceRefreshController race & source-switch cancellation", () => {
  it("ignores an in-flight local refresh after switching to Spotify and clears stale local state immediately", async () => {
    const localListStarted = deferred<void>();
    const localListResult = deferred<PagedResult<UnifiedPlaylist>>();
    const spotifyTrackCalls: string[] = [];
    const localTrackCalls: string[] = [];

    const local = makeProvider("local", {
      listPlaylists: () => {
        localListStarted.resolve();
        return localListResult.promise;
      },
      getPlaylistTracks: async (playlistId) => {
        localTrackCalls.push(playlistId);
        return { items: localTracks, total: localTracks.length, nextCursor: null };
      },
    });
    const spotify = makeProvider("spotify-premium", {
      listPlaylists: async () => ({
        items: spotifyPlaylists,
        total: spotifyPlaylists.length,
        nextCursor: null,
      }),
      getPlaylistTracks: async (playlistId) => {
        spotifyTrackCalls.push(playlistId);
        return { items: spotifyTracks, total: spotifyTracks.length, nextCursor: null };
      },
    });

    const harness = createHarness({ local, "spotify-premium": spotify });
    harness.state.playlists = localPlaylists;
    harness.state.activePlaylistId = "local:all";
    harness.state.visibleTracks = localTracks;

    const localRefresh = harness.controller.refreshActiveSource(false);
    await localListStarted.promise;

    harness.switchTo("spotify-premium");
    // Reset happens synchronously before any provider call for the new source.
    expect(harness.state.playlists).toEqual([]);
    expect(harness.state.activePlaylistId).toBe("");
    expect(harness.state.visibleTracks).toEqual([]);
    expect(harness.renderLog).toContain("drawer");

    await harness.controller.refreshActiveSource(false);

    // The old local listPlaylists response resolves late; it must be discarded.
    localListResult.resolve({
      items: localPlaylists,
      total: localPlaylists.length,
      nextCursor: null,
    });
    await localRefresh;

    expect(harness.state.playlists).toEqual(spotifyPlaylists);
    expect(harness.state.activePlaylistId).toBe("37i9dQZF1DXcBWIGoYBM5M");
    expect(harness.state.visibleTracks).toEqual(spotifyTracks);
    expect(spotifyTrackCalls).toEqual(["37i9dQZF1DXcBWIGoYBM5M"]);
    expect(spotifyTrackCalls).not.toContain("local:all");
    expect(localTrackCalls).toEqual([]);
  });

  it("lets a newer refresh on the same source win over an older slow response", async () => {
    const firstStarted = deferred<void>();
    const firstResult = deferred<PagedResult<UnifiedPlaylist>>();
    let listCalls = 0;

    const freshPlaylists: UnifiedPlaylist[] = [
      { id: "fresh-pl", source: "spotify-premium", name: "Fresh", trackCount: 0 },
    ];
    const provider = makeProvider("spotify-premium", {
      listPlaylists: () => {
        listCalls += 1;
        if (listCalls === 1) {
          firstStarted.resolve();
          return firstResult.promise;
        }
        return Promise.resolve({
          items: freshPlaylists,
          total: freshPlaylists.length,
          nextCursor: null,
        });
      },
      getPlaylistTracks: async () => emptyTracks,
    });

    const harness = createHarness({ "spotify-premium": provider });
    harness.switchTo("spotify-premium");
    const firstRefresh = harness.controller.refreshActiveSource(false);
    await firstStarted.promise;

    await harness.controller.refreshActiveSource(false);
    firstResult.resolve({
      items: localPlaylists,
      total: localPlaylists.length,
      nextCursor: null,
    });
    await firstRefresh;

    expect(harness.state.playlists).toEqual(freshPlaylists);
    expect(harness.state.activePlaylistId).toBe("fresh-pl");
  });

  it("shows a clear error banner when a non-cancelled playlist load fails", async () => {
    const provider = makeProvider("spotify-premium", {
      getPlaylistTracks: async (playlistId) => {
        throw new Error(`Invalid Spotify playlist ID "${playlistId}"`);
      },
    });
    const harness = createHarness({ "spotify-premium": provider });
    harness.switchTo("spotify-premium");
    harness.state.playlists = spotifyPlaylists;
    harness.state.activePlaylistId = "local:all";

    await harness.controller.loadActivePlaylistTracks("spotify-premium", "local:all");

    expect(harness.state.visibleTracks).toEqual([]);
    expect(harness.notices.at(-1)).toContain(
      "Could not load Spotify (Premium) playlist tracks"
    );
    expect(harness.notices.at(-1)).toContain("Invalid Spotify playlist ID");
    expect(harness.notices.at(-1)).not.toMatch(/Widevine|Castlabs|VMP/i);
  });

  it("does not show a stale failure banner after a source switch cancels the load", async () => {
    const loadStarted = deferred<void>();
    const loadResult = deferred<PagedResult<UnifiedTrack>>();
    const spotify = makeProvider("spotify-premium", {
      getPlaylistTracks: () => {
        loadStarted.resolve();
        return loadResult.promise;
      },
    });
    const local = makeProvider("local");
    const harness = createHarness({ "spotify-premium": spotify, local });
    harness.switchTo("spotify-premium");
    harness.state.playlists = spotifyPlaylists;
    harness.state.activePlaylistId = "37i9dQZF1DXcBWIGoYBM5M";

    const load = harness.controller.loadActivePlaylistTracks(
      "spotify-premium",
      "37i9dQZF1DXcBWIGoYBM5M"
    );
    await loadStarted.promise;
    harness.switchTo("local");
    loadResult.reject(new Error("late Spotify failure"));
    await load;

    expect(harness.state.visibleTracks).toEqual([]);
    expect(harness.notices).toEqual([]);
  });
});

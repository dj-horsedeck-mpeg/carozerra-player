import type { KeyValueStore, ProviderRegistry, QueueEngine } from "@carozerra/core";
import {
  SpotifyFreeProvider,
  YouTubeMusicProvider,
  type SpotifyWebPlaylistDto,
  type SpotifyWebSessionBridge,
  type SpotifyWebTrackDto,
  type YouTubeMusicBridge,
  type YtmPlaylistDto,
  type YtmTrackDto,
} from "@carozerra/core/personal";
import type { CarozerraDesktopBridge } from "../../../preload/preload.js";
import { YtmBridgePlaybackAdapter } from "./ytm-adapter.js";
import { isSpwExperimentalEnabled } from "./personal-safeguard.js";

/**
 * Registers personal-only providers (Spotify Free + YouTube Music) and the
 * hidden-window YTM PlaybackAdapter. Only loaded when __BUILD_FLAVOR__ === "personal".
 */
export function registerPersonalProvidersAndAdapters(
  bridge: CarozerraDesktopBridge,
  registry: ProviderRegistry,
  queue: QueueEngine,
  store: KeyValueStore
): void {
  const ytmBridge: YouTubeMusicBridge = {
    status: () => bridge.ytmCall!("status") as Promise<{ signedIn: boolean; accountName?: string }>,
    login: () => bridge.ytmCall!("login") as Promise<boolean>,
    logout: () => bridge.ytmCall!("logout") as Promise<void>,
    listPlaylists: () => bridge.ytmCall!("listPlaylists") as Promise<YtmPlaylistDto[]>,
    getPlaylistTracks: (id) => bridge.ytmCall!("getPlaylistTracks", [id]) as Promise<YtmTrackDto[]>,
    getLikedTracks: () => bridge.ytmCall!("getLikedTracks") as Promise<YtmTrackDto[]>,
    search: (q, filter) => bridge.ytmCall!("search", [q, filter]) as Promise<YtmTrackDto[]>,
  };

  const spwBridge: SpotifyWebSessionBridge = {
    status: () => {
      if (!isSpwExperimentalEnabled(store)) {
        return Promise.resolve({ signedIn: false });
      }
      return bridge.spwCall!("status") as Promise<{ signedIn: boolean; accountName?: string }>;
    },
    login: () => {
      if (!isSpwExperimentalEnabled(store)) {
        return Promise.reject(
          new Error("Enable 'Experimental Bridge — Throwaway Free Account Only' first.")
        );
      }
      return bridge.spwCall!("login") as Promise<boolean>;
    },
    logout: () => bridge.spwCall!("logout") as Promise<void>,
    listPlaylists: () => bridge.spwCall!("listPlaylists") as Promise<SpotifyWebPlaylistDto[]>,
    getPlaylistTracks: (id) =>
      bridge.spwCall!("getPlaylistTracks", [id]) as Promise<SpotifyWebTrackDto[]>,
    getLikedTracks: () => bridge.spwCall!("getLikedTracks") as Promise<SpotifyWebTrackDto[]>,
    searchTracks: (q) => bridge.spwCall!("searchTracks", [q]) as Promise<SpotifyWebTrackDto[]>,
  };

  registry.register(new SpotifyFreeProvider(spwBridge, ytmBridge, store));
  registry.register(new YouTubeMusicProvider(ytmBridge));
  queue.registerAdapter(new YtmBridgePlaybackAdapter(bridge));
}

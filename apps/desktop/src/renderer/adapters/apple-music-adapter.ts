import type {
  AppleMusicBridge,
  AppleMusicPlaylistDto,
  AppleMusicTrackDto,
  PlaybackAdapter,
  PlaybackAdapterEvents,
  ResolvedPlayback,
  UnifiedTrack,
} from "@carozerra/core";

declare global {
  interface Window {
    MusicKit?: {
      configure(opts: { developerToken: string; app: { name: string; build: string } }): Promise<MusicKitInstance>;
      getInstance(): MusicKitInstance;
    };
  }
}

interface MusicKitInstance {
  isAuthorized: boolean;
  volume: number;
  currentPlaybackTime: number;
  currentPlaybackDuration: number;
  playbackState: number;
  authorize(): Promise<string>;
  unauthorize(): Promise<void>;
  setQueue(opts: { song: string; startPlaying?: boolean }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  seekToTime(seconds: number): Promise<void>;
  api: {
    music(path: string, params?: Record<string, string>): Promise<{ data: { data?: Array<Record<string, unknown>> } }>;
  };
}

/**
 * MusicKit JS v3 bridge & PlaybackAdapter for Desktop Apple Music.
 */
export class AppleMusicDesktopAdapter implements AppleMusicBridge, PlaybackAdapter {
  readonly id = "apple-musickit";
  private instance: MusicKitInstance | null = null;
  private developerToken = "";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private events: PlaybackAdapterEvents = {};

  supports(resolved: ResolvedPlayback): boolean {
    return resolved.kind === "sdk-uri" && resolved.sdk === "apple-musickit";
  }

  private async loadSdk(): Promise<void> {
    if (window.MusicKit) return;
    await new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Could not load Apple MusicKit JS v3"));
      document.head.appendChild(s);
    });
  }

  async configure(developerToken: string): Promise<void> {
    this.developerToken = developerToken;
    await this.loadSdk();
    this.instance = await window.MusicKit!.configure({
      developerToken,
      app: { name: "Carozerra Player", build: "0.2.0" },
    });
  }

  async isAuthorized(): Promise<boolean> {
    return Boolean(this.instance?.isAuthorized);
  }

  async authorize(): Promise<{ accountName?: string }> {
    if (!this.instance) {
      if (!this.developerToken) {
        throw new Error("Configure an Apple MusicKit Developer Token first.");
      }
      await this.configure(this.developerToken);
    }
    await this.instance!.authorize();
    return { accountName: "Apple Music" };
  }

  async unauthorize(): Promise<void> {
    await this.instance?.unauthorize();
  }

  async listLibraryPlaylists(): Promise<AppleMusicPlaylistDto[]> {
    if (!this.instance?.isAuthorized) return [];
    const res = await this.instance.api.music("/v1/me/library/playlists", { limit: "50" });
    return (res.data?.data ?? []).map((p) => {
      const attrs = (p.attributes ?? {}) as Record<string, unknown>;
      return {
        id: String(p.id),
        name: String(attrs.name ?? "Playlist"),
        trackCount: Number(attrs.trackCount ?? 0),
        artworkUrl: null,
      };
    });
  }

  async getPlaylistTracks(playlistId: string): Promise<AppleMusicTrackDto[]> {
    if (!this.instance?.isAuthorized) return [];
    const res = await this.instance.api.music(
      `/v1/me/library/playlists/${encodeURIComponent(playlistId)}/tracks`
    );
    return (res.data?.data ?? []).map((t) => {
      const attrs = (t.attributes ?? {}) as Record<string, unknown>;
      return {
        id: String(t.id),
        title: String(attrs.name ?? "Untitled"),
        artistName: String(attrs.artistName ?? ""),
        albumName: String(attrs.albumName ?? ""),
        durationMs: Number(attrs.durationInMillis ?? 0),
        artworkUrl: null,
      };
    });
  }

  async searchCatalog(query: string): Promise<AppleMusicTrackDto[]> {
    if (!this.instance) return [];
    const res = await this.instance.api.music("/v1/catalog/us/search", {
      term: query,
      types: "songs",
      limit: "25",
    });
    const songs = ((res.data as Record<string, unknown>)?.results as {
      songs?: { data?: Array<Record<string, unknown>> };
    })?.songs?.data ?? [];
    return songs.map((t) => {
      const attrs = (t.attributes ?? {}) as Record<string, unknown>;
      return {
        id: String(t.id),
        title: String(attrs.name ?? "Untitled"),
        artistName: String(attrs.artistName ?? ""),
        albumName: String(attrs.albumName ?? ""),
        durationMs: Number(attrs.durationInMillis ?? 0),
        artworkUrl: null,
      };
    });
  }

  async play(
    resolved: ResolvedPlayback,
    track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void> {
    if (resolved.kind !== "sdk-uri" || resolved.sdk !== "apple-musickit") return;
    if (!this.instance) throw new Error("Apple MusicKit is not configured");
    this.events = events;
    this.stopPoll();

    await this.instance.setQueue({ song: resolved.uri, startPlaying: true });
    this.pollTimer = setInterval(() => {
      if (!this.instance) return;
      const pos = Math.round(this.instance.currentPlaybackTime * 1000);
      const dur = Math.round(this.instance.currentPlaybackDuration * 1000) || track.durationMs;
      this.events.onProgress?.(pos, dur);
      if (dur > 3000 && pos >= dur - 600) {
        this.stopPoll();
        this.events.onEnded?.();
      }
    }, 500);
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pause(): Promise<void> {
    await this.instance?.pause();
  }

  async resume(): Promise<void> {
    await this.instance?.play();
  }

  async stop(): Promise<void> {
    this.stopPoll();
    await this.instance?.stop();
  }

  async seek(positionMs: number): Promise<void> {
    await this.instance?.seekToTime(positionMs / 1000);
  }

  async setVolume(volume01: number): Promise<void> {
    if (this.instance) {
      this.instance.volume = Math.max(0, Math.min(1, volume01));
    }
  }
}

import type {
  PlaybackAdapter,
  PlaybackAdapterEvents,
  ResolvedPlayback,
  SpotifyPremiumProvider,
  UnifiedTrack,
} from "@carozerra/core";

declare global {
  interface Window {
    Spotify?: {
      Player: new (opts: {
        name: string;
        getOAuthToken: (cb: (tok: string) => void) => void;
        volume?: number;
      }) => SpotifySdkPlayer;
    };
    onSpotifyWebPlaybackSDKReady?: () => void;
  }
}

interface SpotifySdkPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  activateElement?: () => Promise<void>;
  addListener(event: string, cb: (payload: Record<string, unknown>) => void): void;
  togglePlay(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(ms: number): Promise<void>;
  setVolume(v: number): Promise<void>;
  getCurrentState(): Promise<{
    paused: boolean;
    position: number;
    duration: number;
  } | null>;
}

/**
 * PlaybackAdapter for Spotify Premium:
 * - Uses Spotify Web Playback SDK (Widevine EME) when running in Castlabs Electron
 * - Falls back automatically to Spotify Connect remote playback (e.g. Phone or Desktop)
 *   when Widevine EME is unavailable or a Connect device is selected.
 */
export class SpotifyPlaybackAdapter implements PlaybackAdapter {
  readonly id = "spotify-playback";
  private sdkPlayer: SpotifySdkPlayer | null = null;
  private sdkDeviceId: string | null = null;
  private connectDeviceId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private events: PlaybackAdapterEvents = {};
  private sdkReadyPromise: Promise<string | null> | null = null;
  private lastSdkError = "";

  constructor(private readonly provider: SpotifyPremiumProvider) {}

  getLastSdkError(): string {
    return this.lastSdkError;
  }

  setConnectDeviceId(deviceId: string | null): void {
    this.connectDeviceId = deviceId;
    this.provider.setTargetConnectDevice(deviceId);
  }

  getSelectedConnectDeviceId(): string | null {
    return this.connectDeviceId;
  }

  async hasWidevineSupport(): Promise<boolean> {
    try {
      if (!navigator.requestMediaKeySystemAccess) return false;
      await navigator.requestMediaKeySystemAccess("com.widevine.alpha", [
        {
          initDataTypes: ["cenc"],
          audioCapabilities: [{ contentType: 'audio/mp4;codecs="mp4a.40.2"' }],
        },
      ]);
      return true;
    } catch {
      return false;
    }
  }

  supports(resolved: ResolvedPlayback): boolean {
    return (
      resolved.kind === "sdk-uri" &&
      (resolved.sdk === "spotify-eme" || resolved.sdk === "spotify-connect")
    );
  }

  private async ensureSdkDevice(): Promise<string | null> {
    if (this.connectDeviceId) return this.connectDeviceId;
    if (this.sdkDeviceId) return this.sdkDeviceId;
    if (this.sdkReadyPromise) return this.sdkReadyPromise;

    this.lastSdkError = "";
    this.sdkReadyPromise = (async () => {
      const hasWv = await this.hasWidevineSupport();
      if (!hasWv) {
        this.lastSdkError = "Widevine DRM unavailable in this runtime.";
        return null;
      }

      if (!window.Spotify) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Spotify SDK load timeout")), 10_000);
          window.onSpotifyWebPlaybackSDKReady = () => {
            clearTimeout(timer);
            resolve();
          };
          const s = document.createElement("script");
          s.src = "https://sdk.scdn.co/spotify-player.js";
          s.onerror = () => {
            clearTimeout(timer);
            reject(new Error("Failed to load Spotify Web Playback SDK"));
          };
          document.head.appendChild(s);
        }).catch((err) => {
          this.lastSdkError = err instanceof Error ? err.message : String(err);
        });
      }

      if (!window.Spotify) return null;

      return new Promise<string | null>((resolve) => {
        const player = new window.Spotify!.Player({
          name: "Carozerra Player",
          getOAuthToken: (cb) => {
            void this.provider
              .getAccessToken()
              .then(cb)
              .catch(() => {});
          },
          volume: 0.75,
        });
        const timeout = setTimeout(() => {
          this.lastSdkError ||= "Spotify built-in player timed out initializing.";
          resolve(null);
        }, 9000);
        player.addListener("ready", ({ device_id }) => {
          clearTimeout(timeout);
          this.sdkPlayer = player;
          this.sdkDeviceId = String(device_id);
          this.lastSdkError = "";
          resolve(this.sdkDeviceId);
        });
        player.addListener("not_ready", () => {
          this.sdkDeviceId = null;
        });
        player.addListener("initialization_error", ({ message }) => {
          clearTimeout(timeout);
          this.lastSdkError = `SDK init failed: ${String(message || "")}`;
          resolve(null);
        });
        player.addListener("authentication_error", ({ message }) => {
          clearTimeout(timeout);
          this.lastSdkError = `Spotify SDK auth rejected: ${String(message || "")}`;
          resolve(null);
        });
        player.addListener("account_error", ({ message }) => {
          clearTimeout(timeout);
          this.lastSdkError = `Spotify Premium required: ${String(message || "")}`;
          resolve(null);
        });
        player.addListener("playback_error", ({ message }) => {
          const msg = String(message || "Unknown DRM/playback error");
          console.error("[spotify-sdk] playback_error:", msg);
          this.events.onStatus?.("error", `Spotify DRM/playback error: ${msg}`);
        });
        player.addListener("autoplay_failed", () => {
          void player.activateElement?.().catch(() => {});
          this.events.onStatus?.(
            "paused",
            "Click Play on the faceplate to unlock audio output."
          );
        });
        void player.connect();
      });
    })().finally(() => {
      this.sdkReadyPromise = null;
    });

    return this.sdkReadyPromise;
  }

  async play(
    resolved: ResolvedPlayback,
    track: UnifiedTrack,
    events: PlaybackAdapterEvents
  ): Promise<void> {
    if (resolved.kind !== "sdk-uri") return;
    this.events = events;
    this.stopPoll();

    let deviceId = await this.ensureSdkDevice();
    const isUsingBuiltInSdk = Boolean(deviceId && !this.connectDeviceId && deviceId === this.sdkDeviceId);

    if (!deviceId) {
      if (this.lastSdkError) {
        throw new Error(this.lastSdkError);
      }
      const devices = await this.provider.listConnectDevices();
      const active = devices.find((d) => d.is_active) ?? devices[0];
      if (!active) {
        throw new Error(
          "Open Spotify on your PC or phone and play/pause a track to wake a Connect device."
        );
      }
      deviceId = active.id;
      this.setConnectDeviceId(deviceId);
    }

    if (isUsingBuiltInSdk) {
      await this.sdkPlayer?.activateElement?.().catch(() => {});
    }

    try {
      await this.provider.playOnConnectDevice(deviceId, [resolved.uri]);
    } catch (err) {
      if (isUsingBuiltInSdk) {
        // Fresh Web Playback SDK device IDs can take ~350ms to propagate on Spotify Connect
        await new Promise((r) => setTimeout(r, 400));
        await this.provider.playOnConnectDevice(deviceId, [resolved.uri]);
      } else {
        throw err;
      }
    }

    const dur = track.durationMs || 0;
    let lastPos = 0;
    this.pollTimer = setInterval(async () => {
      try {
        if (this.sdkPlayer && !this.connectDeviceId) {
          const st = await this.sdkPlayer.getCurrentState();
          if (st) {
            this.events.onProgress?.(st.position, st.duration || dur);
            if (st.paused && lastPos > 2000 && st.position === 0) {
              this.stopPoll();
              this.events.onEnded?.();
            }
            lastPos = st.position;
            return;
          }
        }
        const state = await this.provider.client.request<{
          is_playing?: boolean;
          progress_ms?: number;
          item?: { duration_ms?: number };
        }>("/me/player");
        const pos = state?.progress_ms ?? lastPos;
        const itemDur = state?.item?.duration_ms ?? dur;
        this.events.onProgress?.(pos, itemDur);
        if (state && !state.is_playing && itemDur > 5000 && pos >= itemDur - 1500) {
          this.stopPoll();
          this.events.onEnded?.();
        }
        lastPos = pos;
      } catch {
        // ignore transient poll hiccups
      }
    }, 1500);
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pause(): Promise<void> {
    if (this.sdkPlayer && !this.connectDeviceId) {
      await this.sdkPlayer.pause();
    } else {
      await this.provider.client.request("/me/player/pause", { method: "PUT" });
    }
  }

  async resume(): Promise<void> {
    if (this.sdkPlayer && !this.connectDeviceId) {
      await this.sdkPlayer.resume();
    } else {
      await this.provider.client.request("/me/player/play", { method: "PUT" });
    }
  }

  async stop(): Promise<void> {
    this.stopPoll();
    try {
      await this.pause();
    } catch {
      // ignore if already paused
    }
  }

  async seek(positionMs: number): Promise<void> {
    if (this.sdkPlayer && !this.connectDeviceId) {
      await this.sdkPlayer.seek(positionMs);
    } else {
      await this.provider.client.request(
        `/me/player/seek?position_ms=${Math.round(positionMs)}`,
        { method: "PUT" }
      );
    }
  }

  async setVolume(volume01: number): Promise<void> {
    const pct = Math.max(0, Math.min(100, Math.round(volume01 * 100)));
    if (this.sdkPlayer && !this.connectDeviceId) {
      await this.sdkPlayer.setVolume(volume01);
    } else if (this.connectDeviceId) {
      await this.provider.client
        .request(`/me/player/volume?volume_percent=${pct}`, { method: "PUT" })
        .catch(() => {});
    }
  }
}

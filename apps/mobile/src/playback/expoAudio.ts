import {
  clearAllPreloadedSources,
  createAudioPlayer,
  preload,
  setAudioModeAsync,
  type AudioPlayer,
  type AudioStatus,
} from "expo-audio";

import type {
  PlaybackAudioMetadata,
  PlaybackAudioPort,
  PlaybackAudioStatus,
  PlaybackSource,
} from "./queueAdapter";

function toSource(source: PlaybackSource) {
  return {
    uri: source.uri,
    ...(source.headers ? { headers: source.headers } : {}),
  };
}

/**
 * The single native Expo audio player adapter.
 *
 * - One `AudioPlayer` instance is created for the app lifetime with a 500 ms
 *   status interval; rotation/UI changes never recreate it.
 * - Lock-screen metadata/controls use `AudioPlayer`'s supported API.
 * - Teardown removes subscriptions and calls `player.remove()`.
 */
export class ExpoAudioPort implements PlaybackAudioPort {
  private readonly player: AudioPlayer;
  private configured = false;
  private configureTask: Promise<void> | null = null;
  private disposed = false;
  private readonly subscriptions = new Set<() => void>();

  constructor() {
    this.player = createAudioPlayer(null, { updateInterval: 500 });
  }

  configure(): Promise<void> {
    if (this.configureTask) return this.configureTask;
    this.configureTask = setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "doNotMix",
    })
      .then(() => {
        this.configured = true;
      })
      .catch((err) => {
        this.configureTask = null;
        throw err;
      });
    return this.configureTask;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  replace(source: PlaybackSource): void {
    if (this.disposed) return;
    this.player.replace(toSource(source));
  }

  async play(): Promise<void> {
    if (this.disposed) return;
    this.player.play();
  }

  async pause(): Promise<void> {
    if (this.disposed) return;
    this.player.pause();
  }

  async seek(seconds: number): Promise<void> {
    if (this.disposed) return;
    await this.player.seekTo(Math.max(0, seconds));
  }

  async stop(): Promise<void> {
    if (this.disposed) return;
    this.player.pause();
  }

  async setVolume(volume01: number): Promise<void> {
    if (this.disposed) return;
    this.player.volume = Math.max(0, Math.min(1, volume01));
  }

  async preload(source: PlaybackSource): Promise<void> {
    if (this.disposed) return;
    await preload(toSource(source), { preferredForwardBufferDuration: 20 });
  }

  clearPreload(): void {
    if (this.disposed) return;
    void clearAllPreloadedSources().catch(() => {});
  }

  async setActiveForLockScreen(metadata: PlaybackAudioMetadata): Promise<void> {
    if (this.disposed) return;
    this.player.setActiveForLockScreen(true, metadata);
  }

  updateLockScreenMetadata(metadata: PlaybackAudioMetadata): void {
    if (this.disposed) return;
    this.player.updateLockScreenMetadata(metadata);
  }

  clearLockScreenControls(): void {
    if (this.disposed) return;
    this.player.clearLockScreenControls();
  }

  subscribeStatus(listener: (status: PlaybackAudioStatus) => void): () => void {
    const subscription = this.player.addListener(
      "playbackStatusUpdate",
      (status: AudioStatus) => {
        if (this.disposed) return;
        listener({
          currentTime: Number.isFinite(status.currentTime)
            ? Math.max(0, status.currentTime)
            : 0,
          duration: Number.isFinite(status.duration)
            ? Math.max(0, status.duration)
            : 0,
          playing: status.playing === true,
          buffering: status.isBuffering === true,
          isLoaded: status.isLoaded === true,
          didJustFinish: status.didJustFinish === true,
        });
      }
    );
    const unsubscribe = () => {
      try {
        subscription.remove();
      } catch {
        // Subscription may already be gone during native teardown.
      }
      this.subscriptions.delete(unsubscribe);
    };
    this.subscriptions.add(unsubscribe);
    return unsubscribe;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsubscribe of Array.from(this.subscriptions)) {
      unsubscribe();
    }
    this.subscriptions.clear();
    try {
      this.player.pause();
    } catch {
      // Player may already be released.
    }
    try {
      this.player.clearLockScreenControls();
    } catch {
      // Best effort.
    }
    try {
      this.player.remove();
    } catch {
      // Best effort.
    }
    await clearAllPreloadedSources().catch(() => {});
  }
}

export function createExpoAudioPort(): ExpoAudioPort {
  return new ExpoAudioPort();
}

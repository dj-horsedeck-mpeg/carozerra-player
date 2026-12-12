import type {
  AuthParams,
  AuthState,
  MusicSourceProvider,
  PagedResult,
  ProviderCapabilities,
  ResolvedPlayback,
  SearchResults,
  SearchType,
  SourceId,
  UnifiedPlaylist,
  UnifiedTrack,
} from "./types.js";

function unimplemented(providerName: string, phase: string): never {
  throw new Error(
    `${providerName} is a Phase 1 stub — full adapter scheduled for ${phase}.`
  );
}

abstract class BaseProviderStub implements MusicSourceProvider {
  abstract readonly id: SourceId;
  abstract readonly displayName: string;
  abstract readonly capabilities: ProviderCapabilities;
  protected abstract readonly targetPhase: string;

  async getAuthState(): Promise<AuthState> {
    return {
      connected: false,
      note: `Stub (${this.targetPhase})`,
    };
  }

  async signIn(_params?: AuthParams): Promise<AuthState> {
    unimplemented(this.displayName, this.targetPhase);
  }

  async signOut(): Promise<void> {}

  async listPlaylists(): Promise<PagedResult<UnifiedPlaylist>> {
    return { items: [], total: 0, nextCursor: null };
  }

  async getPlaylistTracks(): Promise<PagedResult<UnifiedTrack>> {
    return { items: [], total: 0, nextCursor: null };
  }

  async search(
    _query: string,
    _types?: SearchType[]
  ): Promise<SearchResults> {
    return {
      tracks: { items: [], total: 0, nextCursor: null },
      playlists: { items: [], total: 0, nextCursor: null },
    };
  }

  async resolvePlayback(): Promise<ResolvedPlayback> {
    unimplemented(this.displayName, this.targetPhase);
  }
}

export class SubsonicProviderStub extends BaseProviderStub {
  readonly id = "subsonic" as const;
  readonly displayName = "Subsonic / Aurral";
  protected readonly targetPhase = "Phase 1/3";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: true,
    canSearch: true,
    canStreamDirect: true,
    canRemoteControl: false,
    supportsOfflineCache: true,
  };
}

export class SpotifyPremiumProviderStub extends BaseProviderStub {
  readonly id = "spotify-premium" as const;
  readonly displayName = "Spotify (Premium)";
  protected readonly targetPhase = "Phase 2";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: true,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: true,
    supportsOfflineCache: false,
  };
}

export class SpotifyFreeProviderStub extends BaseProviderStub {
  readonly id = "spotify-free" as const;
  readonly displayName = "Spotify (Free)";
  protected readonly targetPhase = "Phase 2";
  readonly capabilities: ProviderCapabilities = {
    compliance: "personal-only",
    canBrowsePlaylists: true,
    canEditPlaylists: true,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };
}

export class AppleMusicProviderStub extends BaseProviderStub {
  readonly id = "apple-music" as const;
  readonly displayName = "Apple Music";
  protected readonly targetPhase = "Phase 2";
  readonly capabilities: ProviderCapabilities = {
    compliance: "store-safe",
    canBrowsePlaylists: true,
    canEditPlaylists: false,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };
}

export class YouTubeMusicProviderStub extends BaseProviderStub {
  readonly id = "youtube-music" as const;
  readonly displayName = "YouTube Music";
  protected readonly targetPhase = "Phase 2";
  readonly capabilities: ProviderCapabilities = {
    compliance: "personal-only",
    canBrowsePlaylists: true,
    canEditPlaylists: true,
    canSearch: true,
    canStreamDirect: false,
    canRemoteControl: false,
    supportsOfflineCache: false,
  };
}

export type SdkDiagnosticKind = "widevine" | "spotify-api" | "spotify-auth" | "network";

export interface SdkDiagnosticBanner {
  kind: SdkDiagnosticKind;
  isDrm: boolean;
  message: string;
}

const SPOTIFY_WEB_API_HOST = /(^|\.)api\.spotify\.com$/i;

/**
 * True only for Widevine / license / EME / playback-SDK endpoints.
 * Ordinary `api.spotify.com/v1/...` metadata REST calls (playlists, search,
 * /me, etc.) are never DRM licensing requests.
 */
export function isWidevineDrmUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  if (SPOTIFY_WEB_API_HOST.test(host) && /^\/v1(?:\/|$)/.test(path)) {
    return false;
  }
  if (/(?:^|[.-])(?:widevine|license|cpapi|playplay)(?:[.-]|$)/.test(host)) {
    return true;
  }
  if (/(?:^|\.)playback\.spotify\.com$/.test(host)) {
    return true;
  }
  if (
    /\bspclient\b/.test(host) &&
    /\/(?:player|playback|license|widevine)(?:\/|$)/.test(path)
  ) {
    return true;
  }
  if (/widevine|license|cpapi|playplay/.test(path)) {
    return true;
  }
  if (/\/eme(?:\/|$)/.test(path)) {
    return true;
  }
  return /\/playback(?:\/|$)/.test(path);
}

export function buildHttpDiagnosticLine(
  statusCode: number,
  method: string,
  url: string
): string {
  return `HTTP ${statusCode} ${method.toUpperCase()} ${url}`;
}

export function buildNetworkDiagnosticLine(
  error: string,
  method: string,
  url: string
): string {
  return `NET_ERR ${error} ${method.toUpperCase()} ${url}`;
}

function describeEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function classifySdkDiagnostic(line: string): SdkDiagnosticBanner | null {
  const text = line.trim();
  if (!text) return null;

  const http = /^HTTP\s+(\d{3})\s+([A-Za-z]+)\s+(.+)$/.exec(text);
  if (http) {
    const status = Number(http[1]);
    const method = http[2]!.toUpperCase();
    const url = http[3]!.trim();
    const endpoint = describeEndpoint(url);

    if (isWidevineDrmUrl(url)) {
      if (status === 403) {
        return {
          kind: "widevine",
          isDrm: true,
          message: `Spotify Widevine DRM license rejected (HTTP 403 ${method} ${endpoint}). Castlabs EVS VMP signing is required by Spotify DRM.`,
        };
      }
      if (status >= 400) {
        return {
          kind: "widevine",
          isDrm: true,
          message: `Spotify Widevine DRM request failed (HTTP ${status} ${method} ${endpoint}).`,
        };
      }
      return null;
    }

    if (status === 401) {
      return {
        kind: "spotify-api",
        isDrm: false,
        message: `Spotify Web API returned HTTP 401 for ${method} ${endpoint} — sign in again or check your Spotify session.`,
      };
    }
    if (status === 403) {
      return {
        kind: "spotify-api",
        isDrm: false,
        message: `Spotify Web API returned HTTP 403 for ${method} ${endpoint} — check the playlist/request ID, account permissions, or Spotify app scopes.`,
      };
    }
    if (status >= 400 && /accounts\.spotify\.com\/api\/token/i.test(url)) {
      return {
        kind: "spotify-auth",
        isDrm: false,
        message: `Spotify token endpoint returned HTTP ${status}. Check your Client ID and redirect URI, then sign in again.`,
      };
    }
    return null;
  }

  const net = /^NET_ERR\s+(\S+)\s+([A-Za-z]+)\s+(.+)$/.exec(text);
  if (net) {
    const error = net[1]!;
    const method = net[2]!.toUpperCase();
    const url = net[3]!.trim();
    const endpoint = describeEndpoint(url);
    if (isWidevineDrmUrl(url)) {
      return {
        kind: "widevine",
        isDrm: true,
        message: `Spotify Widevine DRM request failed (${error} ${method} ${endpoint}).`,
      };
    }
    return {
      kind: "network",
      isDrm: false,
      message: `Spotify network error (${error} ${method} ${endpoint}).`,
    };
  }

  if (/\bwidevine\b/i.test(text)) {
    return {
      kind: "widevine",
      isDrm: true,
      message: `Spotify Widevine DRM error: ${text}`,
    };
  }
  return null;
}

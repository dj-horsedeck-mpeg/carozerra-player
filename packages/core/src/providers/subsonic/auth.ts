import { hexEncodeUtf8, md5Hex } from "./md5.js";

export type SubsonicAuthMode = "token" | "password" | "apiKey";

export const DEFAULT_SUBSONIC_API_VERSION = "1.16.1";
export const DEFAULT_SUBSONIC_CLIENT = "carozerra";

/**
 * User-supplied Bring-Your-Own-Server configuration. Everything here is
 * provided at runtime by the user (Navidrome, Aurral, or any OpenSubsonic
 * `1.16.1` server) and persisted in the desktop KV store only.
 */
export interface SubsonicServerConfig {
  /** Primary (WAN / Tailscale / reverse-proxy) server URL, e.g. `https://music.example.com`. */
  serverUrl: string;
  /** Optional LAN URL probed first while at home, e.g. `http://192.168.1.10:4533`. */
  localUrl?: string | null;
  username?: string | null;
  password?: string | null;
  /** OpenSubsonic `apiKeyAuthentication` extension key. */
  apiKey?: string | null;
  authMode?: SubsonicAuthMode;
  clientName?: string;
  apiVersion?: string;
  /** `null`/`0` = direct lossless stream; otherwise transcode to MP3 at this bitrate. */
  bitrateKbps?: number | null;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface SubsonicAuthQuery {
  [key: string]: string;
}

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:"]);

/** Trim, add a missing scheme, and strip accidental `/rest` suffixes. */
export function normalizeServerUrl(raw: string): string {
  let value = String(raw ?? "").trim();
  if (!value) throw new Error("Server URL is required.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error("Server URL must use http:// or https://");
  }

  const path = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/rest(\/.*)?$/i, "")
    .replace(/\/+$/, "");

  return `${parsed.protocol}//${parsed.host}${path}`;
}

function cleanOptional(value: unknown): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : null;
}

export function normalizeBitrateKbps(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed);
}

/**
 * Validate + normalize a user-entered server config. Throws a user-facing
 * `Error` for missing/invalid fields so the desktop panel can surface it.
 */
export function normalizeSubsonicConfig(
  input: Partial<SubsonicServerConfig>
): SubsonicServerConfig {
  const serverUrl = normalizeServerUrl(String(input.serverUrl ?? ""));
  const rawLocal = cleanOptional(input.localUrl);
  const localUrl = rawLocal ? normalizeServerUrl(rawLocal) : null;
  const username = cleanOptional(input.username);
  const password = input.password === undefined || input.password === null ? null : String(input.password);
  const apiKey = cleanOptional(input.apiKey);
  const authMode: SubsonicAuthMode =
    input.authMode === "apiKey" || input.authMode === "password" || input.authMode === "token"
      ? input.authMode
      : apiKey && !password
        ? "apiKey"
        : "token";

  if (authMode === "apiKey") {
    if (!apiKey) throw new Error("OpenSubsonic API key is required for API-key auth.");
  } else {
    if (!username) throw new Error("Username is required.");
    if (!password) throw new Error("Password is required.");
  }

  return {
    serverUrl,
    localUrl: localUrl && localUrl !== serverUrl ? localUrl : null,
    username,
    password,
    apiKey,
    authMode,
    clientName: cleanOptional(input.clientName) ?? DEFAULT_SUBSONIC_CLIENT,
    apiVersion: cleanOptional(input.apiVersion) ?? DEFAULT_SUBSONIC_API_VERSION,
    bitrateKbps: normalizeBitrateKbps(input.bitrateKbps),
    probeTimeoutMs: input.probeTimeoutMs,
    requestTimeoutMs: input.requestTimeoutMs,
  };
}

export function generateSalt(length = 16, rng: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let salt = "";
  for (let i = 0; i < length; i++) {
    salt += alphabet[Math.floor(rng() * alphabet.length) % alphabet.length] ?? "a";
  }
  return salt;
}

/**
 * Build the auth portion of every request:
 *  - token:    `u`, `s` (salt), `t = md5(password + salt)`  (standard Subsonic)
 *  - password: `u`, `p = enc:<hex>`                        (legacy Subsonic)
 *  - apiKey:   `apiKey`                                    (OpenSubsonic extension)
 * plus the shared `v` (protocol version), `c` (client) and `f=json`.
 */
export function buildSubsonicAuthQuery(
  config: SubsonicServerConfig,
  salt: string = generateSalt()
): SubsonicAuthQuery {
  const base: SubsonicAuthQuery = {
    v: config.apiVersion || DEFAULT_SUBSONIC_API_VERSION,
    c: config.clientName || DEFAULT_SUBSONIC_CLIENT,
    f: "json",
  };

  if (config.authMode === "apiKey") {
    if (!config.apiKey) throw new Error("Missing OpenSubsonic API key.");
    return { ...base, apiKey: config.apiKey };
  }

  if (!config.username) throw new Error("Missing Subsonic username.");

  if (config.authMode === "password") {
    if (config.password === null || config.password === undefined) {
      throw new Error("Missing Subsonic password.");
    }
    return {
      ...base,
      u: config.username,
      p: `enc:${hexEncodeUtf8(config.password)}`,
    };
  }

  if (config.password === null || config.password === undefined) {
    throw new Error("Missing Subsonic password.");
  }
  return {
    ...base,
    u: config.username,
    s: salt,
    t: md5Hex(`${config.password}${salt}`),
  };
}

export type SubsonicQueryValue = string | number | boolean | null | undefined;

export function buildSubsonicUrl(
  baseUrl: string,
  endpoint: string,
  params: Record<string, SubsonicQueryValue>
): string {
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`
    )
    .join("&");
  return `${baseUrl}/rest/${endpoint}.view${query ? `?${query}` : ""}`;
}

/** Host (with port) for user-facing error messages. */
export function serverHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

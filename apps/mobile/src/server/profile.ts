export const SERVER_POINTER_VERSION = 1 as const;

export const STREAM_BITRATES = ["original", 96, 128, 192, 256, 320] as const;
export type StreamBitrate = (typeof STREAM_BITRATES)[number];

export type ServerAuthKind = "password" | "apiKey";

/**
 * Non-secret pointer persisted in AsyncStorage. Secrets live exclusively in
 * SecureStore under `server.<id>`.
 */
export interface ServerPointer {
  version: typeof SERVER_POINTER_VERSION;
  id: string;
  url: string;
  localURL?: string;
  authKind: ServerAuthKind;
  bitrate: StreamBitrate;
  /** Fingerprint a LAN host must match before it is used automatically. */
  lanPin?: string;
}

export interface PasswordServerSecret {
  kind: "password";
  username: string;
  password: string;
  /**
   * Explicit legacy `p=enc:` mode. Only allowed when every configured endpoint
   * uses HTTPS. Default is salted `u`/`t`/`s` token authentication.
   */
  legacyPasswordAuth?: boolean;
}

export interface ApiKeyServerSecret {
  kind: "apiKey";
  apiKey: string;
}

export type ServerSecret = PasswordServerSecret | ApiKeyServerSecret;

export interface ServerProfile {
  pointer: ServerPointer;
  secret: ServerSecret;
}

export interface ServerFormInput {
  id?: string;
  url: string;
  localURL?: string | null;
  authKind?: ServerAuthKind;
  username?: string | null;
  password?: string | null;
  apiKey?: string | null;
  bitrate?: StreamBitrate | number | string | null;
  legacyPasswordAuth?: boolean;
}

const SECRET_STORE_PREFIX = "server.";
const ID_PATTERN = /^[A-Za-z0-9._-]{6,96}$/;

function isPrivateLanHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(host);
}

/**
 * Normalize a user-supplied Subsonic base URL.
 *
 * - Preserves reverse-proxy path prefixes (`https://host/music`).
 * - Removes trailing slashes.
 * - Rejects embedded credentials, query strings and fragments.
 * - Requires HTTPS for public endpoints. Plain HTTP is accepted only for an
 *   explicitly supplied loopback/private-LAN host (never as a global cleartext
 *   exception); TLS verification is always left enabled.
 */
export function normalizeServerBaseUrl(raw: string, label = "Server URL"): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(`${label} is required.`);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new Error(`${label} must include http:// or https://.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use https:// (or http:// on a trusted LAN).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain a username or password.`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${label} must not contain a query string or fragment.`);
  }
  if (parsed.protocol === "http:" && !isPrivateLanHostname(parsed.hostname)) {
    throw new Error(`${label} must use HTTPS outside a trusted private LAN.`);
  }
  if (/\/rest(\/.*)?$/i.test(parsed.pathname)) {
    throw new Error(`${label} should be the server base URL without /rest.`);
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export function normalizeBitrate(raw: unknown): StreamBitrate {
  if (raw === null || raw === undefined || raw === "") return "original";
  if (raw === "original" || raw === "0" || raw === 0) return "original";
  const numeric = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (
    Number.isInteger(numeric) &&
    (STREAM_BITRATES as readonly number[]).includes(numeric)
  ) {
    return numeric as StreamBitrate;
  }
  throw new Error(
    "Bitrate must be original, 96, 128, 192, 256, or 320 kbps."
  );
}

export function isLegacyAuthTlsSafe(pointer: ServerPointer): boolean {
  if (!pointer.url.startsWith("https://")) return false;
  if (pointer.localURL && !pointer.localURL.startsWith("https://")) return false;
  return true;
}

export function normalizeServerId(id: string): string {
  const trimmed = String(id ?? "").trim();
  if (!ID_PATTERN.test(trimmed)) {
    throw new Error(
      "Server id must be 6-96 characters of letters, digits, dot, dash or underscore."
    );
  }
  return trimmed;
}

export function generateServerId(random?: () => string): string {
  if (random) {
    const raw = String(random() ?? "").replace(/[^A-Za-z0-9_-]/g, "");
    if (raw.length >= 6) return raw.slice(0, 96);
  }
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `srv-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function secretStoreKey(serverId: string): string {
  return `${SECRET_STORE_PREFIX}${normalizeServerId(serverId)}`;
}

function requireNonEmpty(value: unknown, message: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(message);
  return text;
}

/**
 * Validate form input into a clean pointer + secret pair. Does not touch
 * storage or network; callers ping before persisting.
 */
export function buildServerProfile(
  input: ServerFormInput,
  id: string = input.id ?? generateServerId()
): ServerProfile {
  const normalizedId = normalizeServerId(id);
  const url = normalizeServerBaseUrl(input.url, "Primary server URL");
  const rawLocal = typeof input.localURL === "string" ? input.localURL.trim() : "";
  const localURL = rawLocal
    ? normalizeServerBaseUrl(rawLocal, "LAN server URL")
    : undefined;
  const bitrate = normalizeBitrate(input.bitrate);

  const hasApiKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
  const hasPassword =
    typeof input.password === "string" && input.password.length > 0;
  const authKind: ServerAuthKind =
    input.authKind ?? (hasApiKey && !hasPassword ? "apiKey" : "password");

  const pointer: ServerPointer = {
    version: SERVER_POINTER_VERSION,
    id: normalizedId,
    url,
    ...(localURL && localURL !== url ? { localURL } : {}),
    authKind,
    bitrate,
  };

  let secret: ServerSecret;
  if (authKind === "apiKey") {
    secret = {
      kind: "apiKey",
      apiKey: requireNonEmpty(input.apiKey, "OpenSubsonic API key is required."),
    };
  } else {
    const username = requireNonEmpty(input.username, "Username is required.");
    const password = requireNonEmpty(input.password, "Password is required.");
    if (input.legacyPasswordAuth && !isLegacyAuthTlsSafe(pointer)) {
      throw new Error(
        "Legacy password authentication is only allowed over HTTPS."
      );
    }
    secret = {
      kind: "password",
      username,
      password,
      ...(input.legacyPasswordAuth ? { legacyPasswordAuth: true } : {}),
    };
  }

  return { pointer, secret };
}

export function serializeServerSecret(secret: ServerSecret): string {
  if (secret.kind === "apiKey") {
    return JSON.stringify({ kind: "apiKey", apiKey: secret.apiKey });
  }
  return JSON.stringify({
    kind: "password",
    username: secret.username,
    password: secret.password,
    ...(secret.legacyPasswordAuth ? { legacyPasswordAuth: true } : {}),
  });
}

export function parseServerSecret(raw: string | null | undefined): ServerSecret | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "apiKey") {
    if (typeof record.apiKey !== "string" || !record.apiKey.trim()) return null;
    return { kind: "apiKey", apiKey: record.apiKey };
  }
  if (record.kind === "password") {
    if (
      typeof record.username !== "string" ||
      !record.username.trim() ||
      typeof record.password !== "string" ||
      !record.password
    ) {
      return null;
    }
    return {
      kind: "password",
      username: record.username,
      password: record.password,
      ...(record.legacyPasswordAuth === true ? { legacyPasswordAuth: true } : {}),
    };
  }
  return null;
}

export function parseServerPointer(raw: string | null | undefined): ServerPointer | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.version !== SERVER_POINTER_VERSION) return null;
  try {
    const id = normalizeServerId(String(record.id ?? ""));
    const url = normalizeServerBaseUrl(String(record.url ?? ""), "Primary server URL");
    const rawLocal = typeof record.localURL === "string" ? record.localURL : "";
    const localURL = rawLocal
      ? normalizeServerBaseUrl(rawLocal, "LAN server URL")
      : undefined;
    const authKind = record.authKind;
    if (authKind !== "password" && authKind !== "apiKey") return null;
    const bitrate = normalizeBitrate(record.bitrate);
    return {
      version: SERVER_POINTER_VERSION,
      id,
      url,
      ...(localURL && localURL !== url ? { localURL } : {}),
      authKind,
      bitrate,
      ...(localURL && typeof record.lanPin === "string" && record.lanPin
        ? { lanPin: record.lanPin }
        : {}),
    };
  } catch {
    return null;
  }
}

export function isPasswordSecret(
  secret: ServerSecret
): secret is PasswordServerSecret {
  return secret.kind === "password";
}

export function isApiKeySecret(secret: ServerSecret): secret is ApiKeyServerSecret {
  return secret.kind === "apiKey";
}

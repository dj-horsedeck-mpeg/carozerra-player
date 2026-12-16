import {
  normalizeSubsonicConfig,
  type AuthState,
  type SubsonicServerConfig,
} from "@carozerra/core";

export type SubsonicFormAuthMode = "password" | "apiKey";

export interface SubsonicFormValues {
  serverUrl: string;
  localUrl: string;
  authMode: SubsonicFormAuthMode;
  username: string;
  password: string;
  apiKey: string;
  bitrateKbps: string;
}

/**
 * Pure form -> config mapping for the Library drawer's
 * "Self-Hosted Server (Subsonic / Navidrome / Aurral)" panel.
 */
export function buildSubsonicConfigFromForm(
  values: SubsonicFormValues
): SubsonicServerConfig {
  const apiKeyMode = values.authMode === "apiKey";
  const bitrate = values.bitrateKbps.trim();
  return normalizeSubsonicConfig({
    serverUrl: values.serverUrl,
    localUrl: values.localUrl,
    authMode: apiKeyMode ? "apiKey" : "token",
    username: apiKeyMode ? null : values.username,
    password: apiKeyMode ? null : values.password,
    apiKey: apiKeyMode ? values.apiKey : null,
    bitrateKbps: bitrate ? Number(bitrate) : null,
  });
}

/** Human-readable status badge text for the drawer + setup wizard. */
export function subsonicStatusLabel(auth: AuthState): string {
  if (!auth.connected) return auth.note ?? "Not connected";
  const who = auth.accountName ? `Connected: ${auth.accountName}` : "Connected";
  return auth.note ? `${who} · ${auth.note}` : who;
}

/** Escape user-provided values before interpolating into panel HTML. */
export function escapeHtmlAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

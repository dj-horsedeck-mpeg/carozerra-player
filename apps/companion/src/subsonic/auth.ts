import { createHash, timingSafeEqual } from "node:crypto";
import type { CompanionConfig } from "../config.js";

export function md5Hex(value: string): string {
  return createHash("md5").update(value, "utf8").digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type AuthResult =
  | { ok: true; user: string; method: "token" | "password" | "apiKey" }
  | { ok: false; code: number; message: string };

export interface AuthParams {
  apiKey: string;
  u: string;
  t: string;
  s: string;
  p: string;
}

function decodePassword(p: string): string | null {
  if (!p.startsWith("enc:")) return p;
  const hex = p.slice(4);
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  return Buffer.from(hex, "hex").toString("utf8");
}

/**
 * Accept all three Subsonic/OpenSubsonic auth styles:
 *  - `u` + `t = md5(password + s)` + `s` (standard clients, Aura, Carozerra)
 *  - `u` + `p` (plain or `enc:<utf8 hex>`) (legacy clients)
 *  - `apiKey=<key>` (OpenSubsonic `apiKeyAuthentication`, aurral / aurral-pocket)
 */
export function authenticateSubsonic(
  params: AuthParams,
  config: Pick<CompanionConfig, "user" | "pass" | "apiKey">
): AuthResult {
  if (params.apiKey) {
    if (config.apiKey && safeEqual(params.apiKey, config.apiKey)) {
      return { ok: true, user: "apiKey", method: "apiKey" };
    }
    return { ok: false, code: 44, message: "Invalid OpenSubsonic API key" };
  }

  if (!config.user || !config.pass) {
    return {
      ok: false,
      code: 40,
      message: "Username/password authentication is not enabled on this server",
    };
  }

  if (!params.u || !safeEqual(params.u, config.user)) {
    return { ok: false, code: 40, message: "Wrong username or password" };
  }

  if (params.t && params.s) {
    const digest = md5Hex(`${config.pass}${params.s}`);
    if (safeEqual(params.t.toLowerCase(), digest)) {
      return { ok: true, user: config.user, method: "token" };
    }
    return { ok: false, code: 40, message: "Wrong username or password" };
  }

  if (params.p) {
    const decoded = decodePassword(params.p);
    if (decoded !== null && safeEqual(decoded, config.pass)) {
      return { ok: true, user: config.user, method: "password" };
    }
    return { ok: false, code: 40, message: "Wrong username or password" };
  }

  return { ok: false, code: 40, message: "Wrong username or password" };
}

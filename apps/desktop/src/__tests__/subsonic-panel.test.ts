import { describe, expect, it } from "vitest";
import {
  buildSubsonicConfigFromForm,
  escapeHtmlAttr,
  subsonicStatusLabel,
  type SubsonicFormValues,
} from "../renderer/subsonic-panel.js";

const baseForm: SubsonicFormValues = {
  serverUrl: "  music.example.com  ",
  localUrl: "",
  authMode: "password",
  username: "  alice  ",
  password: "s3cret",
  apiKey: "",
  bitrateKbps: "",
};

describe("Self-hosted server connection panel", () => {
  it("maps username/password form values into a token-auth config", () => {
    const config = buildSubsonicConfigFromForm({
      ...baseForm,
      localUrl: "http://192.168.1.10:4533",
      bitrateKbps: "192",
    });
    expect(config.serverUrl).toBe("https://music.example.com");
    expect(config.localUrl).toBe("http://192.168.1.10:4533");
    expect(config.username).toBe("alice");
    expect(config.password).toBe("s3cret");
    expect(config.authMode).toBe("token");
    expect(config.bitrateKbps).toBe(192);
    expect(config.apiKey).toBeNull();
  });

  it("keeps lossless default when no bitrate is chosen", () => {
    const config = buildSubsonicConfigFromForm({ ...baseForm, bitrateKbps: "" });
    expect(config.bitrateKbps).toBeNull();
  });

  it("uses the OpenSubsonic API key without leaking username/password", () => {
    const config = buildSubsonicConfigFromForm({
      ...baseForm,
      authMode: "apiKey",
      password: "ignored",
      apiKey: "KEY123",
    });
    expect(config.authMode).toBe("apiKey");
    expect(config.apiKey).toBe("KEY123");
    expect(config.password).toBeNull();
    expect(config.username).toBeNull();
  });

  it("surfaces friendly validation errors for missing fields", () => {
    expect(() => buildSubsonicConfigFromForm({ ...baseForm, serverUrl: " " })).toThrow(
      /Server URL/i
    );
    expect(() => buildSubsonicConfigFromForm({ ...baseForm, password: "" })).toThrow(
      /Password/i
    );
    expect(() =>
      buildSubsonicConfigFromForm({ ...baseForm, authMode: "apiKey", apiKey: "" })
    ).toThrow(/API key/i);
    expect(() =>
      buildSubsonicConfigFromForm({ ...baseForm, localUrl: "ftp://bad" })
    ).toThrow(/http/i);
  });

  it("formats connected / disconnected status badges", () => {
    expect(subsonicStatusLabel({ connected: false, note: "Not connected" })).toBe(
      "Not connected"
    );
    expect(subsonicStatusLabel({ connected: true })).toBe("Connected");
    expect(
      subsonicStatusLabel({
        connected: true,
        accountName: "alice",
        note: "music.example.com",
      })
    ).toBe("Connected: alice · music.example.com");
  });

  it("escapes stored credentials before interpolating into panel HTML", () => {
    expect(escapeHtmlAttr(`a"b<c>&'d'`)).toBe(
      "a&quot;b&lt;c&gt;&amp;&#39;d&#39;"
    );
  });
});

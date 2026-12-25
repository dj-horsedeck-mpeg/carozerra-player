import { describe, expect, it } from "vitest";
import {
  buildHttpDiagnosticLine,
  buildNetworkDiagnosticLine,
  classifySdkDiagnostic,
  isWidevineDrmUrl,
} from "../shared/sdk-diagnostics.js";

describe("SDK diagnostic classification (Widevine vs Spotify Web API)", () => {
  it("classifies ordinary Spotify Web API playlist 403s as API errors, never Widevine/VMP", () => {
    const line = buildHttpDiagnosticLine(
      403,
      "GET",
      "https://api.spotify.com/v1/playlists/local%3Aall/tracks?limit=50"
    );
    const diag = classifySdkDiagnostic(line);
    expect(diag?.kind).toBe("spotify-api");
    expect(diag?.isDrm).toBe(false);
    expect(diag?.message).toContain("HTTP 403");
    expect(diag?.message).toContain("api.spotify.com/v1/playlists/local%3Aall/tracks");
    expect(diag?.message).not.toMatch(/Widevine|Castlabs|VMP/i);

    const metadata = classifySdkDiagnostic(
      buildHttpDiagnosticLine(403, "GET", "https://api.spotify.com/v1/me/playlists")
    );
    expect(metadata?.kind).toBe("spotify-api");
    expect(metadata?.isDrm).toBe(false);
    expect(metadata?.message).not.toMatch(/Widevine|Castlabs|VMP/i);
  });

  it("surfaces regular Spotify Web API 401s accurately without blaming VMP signing", () => {
    const diag = classifySdkDiagnostic(
      buildHttpDiagnosticLine(401, "GET", "https://api.spotify.com/v1/me")
    );
    expect(diag?.kind).toBe("spotify-api");
    expect(diag?.isDrm).toBe(false);
    expect(diag?.message).toContain("HTTP 401");
    expect(diag?.message).not.toMatch(/Widevine|Castlabs|VMP/i);
  });

  it("classifies 403s on Widevine/license/cpapi/playplay/playback SDK endpoints as DRM", () => {
    const drmUrls = [
      "https://spclient.wg.spotify.com/widevine-license/v1/audio/license",
      "https://cpapi.spotify.com/v1/foo",
      "https://playplay.spotify.com/v1/bar",
      "https://playback.spotify.com/v1/session",
      "https://spclient.wg.spotify.com/playback/v1/track",
    ];
    for (const url of drmUrls) {
      expect(isWidevineDrmUrl(url)).toBe(true);
      const diag = classifySdkDiagnostic(buildHttpDiagnosticLine(403, "POST", url));
      expect(diag?.kind).toBe("widevine");
      expect(diag?.isDrm).toBe(true);
      expect(diag?.message).toMatch(/Castlabs EVS VMP signing/i);
    }
  });

  it("does not misclassify metadata REST URLs as Widevine endpoints", () => {
    expect(
      isWidevineDrmUrl("https://api.spotify.com/v1/playlists/local%3Aall/tracks?limit=50")
    ).toBe(false);
    expect(isWidevineDrmUrl("https://api.spotify.com/v1/search?q=license")).toBe(false);
    expect(isWidevineDrmUrl("https://api.spotify.com/v1/me/player/devices")).toBe(false);
    expect(isWidevineDrmUrl("https://accounts.spotify.com/api/token")).toBe(false);
  });

  it("handles token endpoint auth errors and network diagnostics without DRM wording", () => {
    const auth = classifySdkDiagnostic(
      buildHttpDiagnosticLine(400, "POST", "https://accounts.spotify.com/api/token")
    );
    expect(auth?.kind).toBe("spotify-auth");
    expect(auth?.message).not.toMatch(/Widevine|Castlabs|VMP/i);

    const apiNet = classifySdkDiagnostic(
      buildNetworkDiagnosticLine(
        "ERR_CONNECTION_RESET",
        "GET",
        "https://api.spotify.com/v1/playlists/local%3Aall/tracks?limit=50"
      )
    );
    expect(apiNet?.kind).toBe("network");
    expect(apiNet?.isDrm).toBe(false);
    expect(apiNet?.message).not.toMatch(/Widevine|Castlabs|VMP/i);

    const drmNet = classifySdkDiagnostic(
      buildNetworkDiagnosticLine(
        "ERR_CONNECTION_RESET",
        "POST",
        "https://spclient.wg.spotify.com/widevine-license/v1/audio/license"
      )
    );
    expect(drmNet?.kind).toBe("widevine");
    expect(drmNet?.isDrm).toBe(true);
  });
});

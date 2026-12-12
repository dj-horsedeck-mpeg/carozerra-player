import http from "node:http";
import { shell } from "electron";

export const DEFAULT_SPOTIFY_LOOPBACK_PORT = 43821;

export function getSpotifyLoopbackPort(): number {
  const raw = Number.parseInt(process.env.SPOTIFY_REDIRECT_PORT ?? "", 10);
  if (Number.isFinite(raw) && raw >= 1024 && raw <= 65535) return raw;
  return DEFAULT_SPOTIFY_LOOPBACK_PORT;
}

export function getSpotifyRedirectUri(): string {
  return `http://127.0.0.1:${getSpotifyLoopbackPort()}/callback`;
}

let activeServer: http.Server | null = null;

/**
 * Starts a deterministic 127.0.0.1 HTTP loopback server, opens the OAuth authorize URL
 * in the system browser, validates `state`, and resolves with the authorization `code`.
 * Uses 127.0.0.1 exclusively (never `localhost`, per Spotify's loopback redirect policy).
 */
export async function runOAuthLoopback(
  baseAuthorizeUrl: string
): Promise<{ code: string; redirectUri: string }> {
  const port = getSpotifyLoopbackPort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  let parsedAuth: URL;
  try {
    parsedAuth = new URL(baseAuthorizeUrl);
  } catch {
    throw new Error("Invalid OAuth authorize URL");
  }
  const expectedState = parsedAuth.searchParams.get("state");

  if (activeServer) {
    try {
      activeServer.close();
    } catch {
      // ignore previous server shutdown error
    }
    activeServer = null;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeServer === srv) activeServer = null;
      try {
        srv.close();
      } catch {
        // ignore
      }
      fn();
    };

    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (u.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const err = u.searchParams.get("error");
      const code = u.searchParams.get("code");
      const returnedState = u.searchParams.get("state");

      if (expectedState && returnedState !== expectedState) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<html><body style='background:#0b1016;color:#ff8a8a;font-family:sans-serif;text-align:center;padding:48px'><h3>OAuth state mismatch. Please retry sign-in from Carozerra.</h3></body></html>"
        );
        finish(() => reject(new Error("OAuth state mismatch")));
        return;
      }

      if (err || !code) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Authorization cancelled or failed. You can close this window.</h3>");
        finish(() => reject(new Error(err || "Missing OAuth authorization code")));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><body style='background:#0b1016;color:#12e0ff;font-family:sans-serif;text-align:center;padding:48px'><h2>Carozerra connected!</h2><p>You can close this tab and return to the stereo.</p></body></html>"
      );
      finish(() => resolve({ code, redirectUri }));
    });

    activeServer = srv;
    const timer = setTimeout(() => {
      finish(() => reject(new Error("OAuth sign-in timed out")));
    }, 180_000);

    srv.once("error", (e: NodeJS.ErrnoException) => {
      const msg =
        e.code === "EADDRINUSE"
          ? `Loopback port ${port} is already in use. Close any other listener on 127.0.0.1:${port} and try again.`
          : e.message;
      finish(() => reject(new Error(msg)));
    });

    srv.listen(port, "127.0.0.1", () => {
      parsedAuth.searchParams.set("redirect_uri", redirectUri);
      void shell.openExternal(parsedAuth.toString());
    });
  });
}

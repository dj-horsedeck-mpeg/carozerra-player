import { BrowserWindow, session } from "electron";

const SPW_URL = "https://open.spotify.com/";

const SPW_HOOK_SCRIPT = `(() => {
  if (window.__cxSpw) return;
  const W = window.__cxSpw = { h: {}, hashes: {}, scanned: false };
  try {
    Object.defineProperty(Navigator.prototype, 'requestMediaKeySystemAccess', {
      value: () => Promise.reject(new DOMException('disabled', 'NotSupportedError')),
      configurable: true,
    });
  } catch {}
  const note = (url, headers) => {
    if (!/api-partner\\.spotify\\.com|spclient\\.wg\\.spotify\\.com|api\\.spotify\\.com/.test(String(url))) return;
    const get = k => headers ? (typeof headers.get === 'function' ? headers.get(k) : headers[k] || headers[k.toLowerCase()]) : null;
    const a = get('authorization'), c = get('client-token');
    if (a) W.h.authorization = a;
    if (c) W.h['client-token'] = c;
  };
  const f0 = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input?.url;
      note(url, init?.headers || (input instanceof Request ? input.headers : null));
      if (init?.body && typeof init.body === 'string' && /pathfinder/.test(String(url))) {
        const b = JSON.parse(init.body);
        const h = b?.extensions?.persistedQuery?.sha256Hash;
        if (b.operationName && h) W.hashes[b.operationName] = h;
      }
    } catch {}
    return f0.apply(this, arguments);
  };
  const grab = t => {
    for (const m of t.matchAll(/"([A-Za-z0-9]+)","(?:query|mutation)","([0-9a-f]{64})"/g)) {
      if (!W.hashes[m[1]]) W.hashes[m[1]] = m[2];
    }
  };
  W.scan = async () => {
    const scripts = [...document.scripts].map(s => s.src).filter(u => /spotifycdn/.test(u));
    for (const u of scripts) {
      try { grab(await (await f0(u)).text()); } catch {}
    }
    W.scanned = true;
    return Object.keys(W.hashes).length;
  };
  W.status = () => ({ signedIn: !!W.h.authorization, hashes: Object.keys(W.hashes).length });
  W.query = async (name, variables) => {
    if (!W.hashes[name] && !W.scanned) await W.scan();
    const hash = W.hashes[name];
    if (!hash) throw new Error('unknown query ' + name);
    if (!W.h.authorization) throw new Error('not signed in');
    const r = await f0('https://api-partner.spotify.com/pathfinder/v2/query', {
      method: 'POST',
      headers: { ...W.h, 'content-type': 'application/json;charset=UTF-8', accept: 'application/json', 'app-platform': 'WebPlayer' },
      body: JSON.stringify({ variables: variables || {}, operationName: name, extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }),
    });
    if (!r.ok) throw new Error('Spotify answered ' + r.status);
    return (await r.json()).data;
  };
})();`;

let spwWin: BrowserWindow | null = null;
let loggingIn = false;

function ensureSpwWindow(show = false): BrowserWindow {
  if (spwWin && !spwWin.isDestroyed()) {
    if (show) spwWin.show();
    return spwWin;
  }
  const ses = session.fromPartition("persist:carozerra-spw");
  spwWin = new BrowserWindow({
    width: 980,
    height: 700,
    show,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  spwWin.on("close", (e) => {
    e.preventDefault();
    spwWin?.hide();
  });
  spwWin.webContents.on("did-finish-load", () => {
    void spwWin?.webContents.executeJavaScript(SPW_HOOK_SCRIPT).catch(() => {});
  });
  void spwWin.loadURL(SPW_URL);
  return spwWin;
}

export async function handleSpwCall(fn: string, args: unknown[] = []): Promise<unknown> {
  if (fn === "logout") {
    await session.fromPartition("persist:carozerra-spw").clearStorageData();
    if (spwWin && !spwWin.isDestroyed()) spwWin.destroy();
    spwWin = null;
    return true;
  }
  if (fn === "login") {
    loggingIn = true;
    const w = ensureSpwWindow(true);
    return new Promise((resolve) => {
      const check = setInterval(async () => {
        if (!loggingIn || w.isDestroyed()) {
          clearInterval(check);
          resolve(false);
          return;
        }
        try {
          const st = (await w.webContents.executeJavaScript("window.__cxSpw?.status?.()")) as {
            signedIn?: boolean;
          } | null;
          if (st?.signedIn) {
            loggingIn = false;
            clearInterval(check);
            w.hide();
            resolve(true);
          }
        } catch {
          // still navigating
        }
      }, 1000);
    });
  }

  const w = ensureSpwWindow(false);
  if (fn === "status") {
    return w.webContents
      .executeJavaScript("window.__cxSpw ? window.__cxSpw.status() : { signedIn: false }")
      .catch(() => ({ signedIn: false }));
  }

  if (fn === "listPlaylists") {
    const data = (await w.webContents.executeJavaScript(
      `window.__cxSpw.query('libraryV3', { filters: ['Playlists'], order: null, textFilter: '', features: [], limit: 50, offset: 0, flatten: false, expandedFolders: [], folderUri: null, includeFoldersWhenFlattening: true })`
    )) as { me?: { libraryV3?: { items?: Array<Record<string, unknown>> } } };
    const items = data?.me?.libraryV3?.items ?? [];
    return items
      .map((x: Record<string, unknown>) => {
        const item = (x.item as { data?: Record<string, unknown>; _uri?: string } | undefined);
        const d = item?.data ?? {};
        const uri = String(d.uri || item?._uri || "");
        if (!uri.startsWith("spotify:playlist:")) return null;
        return {
          id: uri.split(":").pop() || "",
          name: String(d.name || "Playlist"),
          trackCount: Number((d.content as { totalCount?: number } | undefined)?.totalCount ?? 0),
          artworkUrl: null,
        };
      })
      .filter(Boolean);
  }

  if (fn === "getPlaylistTracks") {
    const id = String(args[0] ?? "");
    const data = (await w.webContents.executeJavaScript(
      `window.__cxSpw.query('fetchPlaylist', ${JSON.stringify({ uri: `spotify:playlist:${id}`, offset: 0, limit: 100, enableWatchFeedEntrypoint: false })})`
    )) as { playlistV2?: { content?: { items?: Array<{ itemV2?: { data?: Record<string, unknown> } }> } } };
    return mapPfTracks(data?.playlistV2?.content?.items?.map((x) => x.itemV2?.data) ?? []);
  }

  if (fn === "getLikedTracks") {
    const data = (await w.webContents.executeJavaScript(
      `window.__cxSpw.query('fetchLibraryTracks', { offset: 0, limit: 100 })`
    )) as { me?: { library?: { tracks?: { items?: Array<{ track?: { data?: Record<string, unknown> } }> } } } };
    return mapPfTracks(data?.me?.library?.tracks?.items?.map((x) => x.track?.data) ?? []);
  }

  if (fn === "searchTracks") {
    const q = String(args[0] ?? "");
    const data = (await w.webContents.executeJavaScript(
      `window.__cxSpw.query('searchDesktop', ${JSON.stringify({ searchTerm: q, offset: 0, limit: 25, numberOfTopResults: 5, includeAudiobooks: false, includePreReleases: false, includeLocalConcertsField: false, includeArtistHasConcertsField: false })})`
    )) as { searchV2?: { tracksV2?: { items?: Array<{ item?: { data?: Record<string, unknown> } }> } } };
    return mapPfTracks(data?.searchV2?.tracksV2?.items?.map((x) => x.item?.data) ?? []);
  }

  throw new Error(`Unknown spw call: ${fn}`);
}

function mapPfTracks(rawList: Array<Record<string, unknown> | undefined>): unknown[] {
  return rawList
    .filter((d): d is Record<string, unknown> => Boolean(d && String(d.uri || "").startsWith("spotify:track:")))
    .map((d) => {
      const uri = String(d.uri);
      const artists = ((d.artists as { items?: Array<{ profile?: { name?: string } }> } | undefined)?.items ?? [])
        .map((a) => a.profile?.name || "")
        .filter(Boolean);
      const album = d.albumOfTrack as { name?: string; coverArt?: { sources?: Array<{ url: string }> } } | undefined;
      const dur =
        (d.trackDuration as { totalMilliseconds?: number } | undefined)?.totalMilliseconds ??
        (d.duration as { totalMilliseconds?: number } | undefined)?.totalMilliseconds ??
        0;
      return {
        id: uri.split(":").pop() || "",
        uri,
        title: String(d.name || "Untitled"),
        artists,
        album: String(album?.name || ""),
        durationMs: Number(dur) || 0,
        artworkUrl: album?.coverArt?.sources?.[0]?.url ?? null,
      };
    });
}

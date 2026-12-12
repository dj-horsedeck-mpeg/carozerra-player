import { BrowserWindow, session } from "electron";

const YTM_URL = "https://music.youtube.com/";

const YTM_PRELOAD_SCRIPT = `(() => {
  if (window.__cxYtmPreload) return;
  window.__cxYtmPreload = true;
  const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams', 'adBreakParams'];
  const prune = o => {
    if (!o || typeof o !== 'object') return o;
    for (const k of AD_KEYS) if (k in o) delete o[k];
    if (o.playerResponse) prune(o.playerResponse);
    if (Array.isArray(o)) for (const x of o) if (x && typeof x === 'object') prune(x);
    return o;
  };
  const parse = JSON.parse;
  JSON.parse = function (...a) { return prune(parse.apply(this, a)); };
  const json = Response.prototype.json;
  Response.prototype.json = async function (...a) { return prune(await json.apply(this, a)); };
  setInterval(() => { try { window._lact = Date.now(); } catch {} }, 30000);
})();`;

const YTM_BRIDGE_SCRIPT = `if (!window.__cxYtm) window.__cxYtm = (() => {
  const P = () => document.getElementById('movie_player');
  const V = () => document.querySelector('video');
  const txt = r => (r?.runs || []).map(x => x.text).join('') || r?.simpleText || '';
  const toMs = s => {
    const p = String(s || '').trim().split(':').map(Number);
    return p.length > 1 && !p.some(isNaN) ? p.reduce((a, b) => a * 60 + b, 0) * 1000 : 0;
  };
  const walk = (o, key, out = []) => {
    if (o && typeof o === 'object') {
      if (Array.isArray(o)) { for (const x of o) walk(x, key, out); return out; }
      for (const k in o) { if (k === key) out.push(o[k]); else walk(o[k], key, out); }
    }
    return out;
  };
  async function call(endpoint, body) {
    const cfg = window.ytcfg;
    if (!cfg?.get) throw new Error('YouTube Music is still loading');
    const headers = { 'content-type': 'application/json', 'x-goog-authuser': '0', 'x-origin': location.origin };
    const sid = (document.cookie.match(/(?:^|;\\s*)(?:__Secure-3PAPISID|SAPISID)=([^;]+)/) || [])[1];
    if (sid) {
      const ts = Math.floor(Date.now() / 1000);
      const h = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(ts + ' ' + sid + ' ' + location.origin));
      headers.authorization = 'SAPISIDHASH ' + ts + '_' + [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    const r = await fetch('/youtubei/v1/' + endpoint + '?prettyPrint=false', {
      method: 'POST', headers, credentials: 'include',
      body: JSON.stringify({ context: cfg.get('INNERTUBE_CONTEXT'), ...body }),
    });
    if (!r.ok) throw new Error('YouTube Music answered ' + r.status);
    return r.json();
  }
  function mapSong(r) {
    const we = walk(r.overlay, 'watchEndpoint')[0] || walk(r.flexColumns, 'watchEndpoint')[0];
    const id = r.playlistItemData?.videoId || we?.videoId;
    if (!id) return null;
    const type = we?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType || '';
    const cols = (r.flexColumns || []).map(c => c.musicResponsiveListItemFlexColumnRenderer?.text);
    const runs = cols.slice(1).flatMap(c => c?.runs || []);
    const durText = txt(r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text) ||
      runs.map(x => x.text).find(t => /^\\d+:\\d\\d(:\\d\\d)?$/.test(t.trim())) || '';
    const artists = runs.map(x => x.text).filter(t => t && t !== ' • ' && !/^\\d+:\\d\\d/.test(t)).slice(0, 1);
    const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    return { videoId: id, title: txt(cols[0]), artists, album: '', durationMs: toMs(durText), type, artworkUrl: thumbs[0]?.url || null };
  }
  const songs = j => walk(j, 'musicResponsiveListItemRenderer').map(mapSong).filter(Boolean);
  return {
    status() { return { signedIn: !!window.ytcfg?.get?.('LOGGED_IN') }; },
    state() {
      const p = P(), v = V();
      if (!p?.getPlayerState) return null;
      return {
        ps: p.getPlayerState(),
        pos: v ? Math.round(v.currentTime * 1000) : 0,
        dur: v && isFinite(v.duration) ? Math.round(v.duration * 1000) : 0,
      };
    },
    play() { P()?.playVideo(); },
    pause() { P()?.pauseVideo(); },
    seek(ms) { P()?.seekTo((Number(ms) || 0) / 1000, true); },
    vol(v) {
      const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
      if (!n) P()?.mute?.(); else { P()?.setVolume(n); P()?.unMute?.(); }
    },
    load(id, ms) { P()?.loadVideoById(String(id), (Number(ms) || 0) / 1000); },
    cue(id) { P()?.cueVideoById(String(id)); },
    async listPlaylists() {
      const j = await call('browse', { browseId: 'FEmusic_liked_playlists' });
      return walk(j, 'musicTwoRowItemRenderer').map(r => {
        const id = r.navigationEndpoint?.browseEndpoint?.browseId || '';
        if (!id.startsWith('VL')) return null;
        return { id: id.slice(2), name: txt(r.title), subtitle: txt(r.subtitle) };
      }).filter(p => p && p.id !== 'LM' && p.id !== 'SE');
    },
    async getPlaylistTracks(id) { return songs(await call('browse', { browseId: 'VL' + String(id) })); },
    async getLikedTracks() { return songs(await call('browse', { browseId: 'VLLM' })); },
    async search(q, filter) {
      const p = filter === 'videos' ? 'EgWKAQIQAWoMEA4QChADEAQQCRAF' : 'EgWKAQIIAWoMEA4QChADEAQQCRAF';
      return songs(await call('search', { query: String(q), params: p }));
    },
  };
})();`;

let ytmWin: BrowserWindow | null = null;
let ytmLoggingIn = false;

function ensureYtmWindow(show = false): BrowserWindow {
  if (ytmWin && !ytmWin.isDestroyed()) {
    if (show) ytmWin.show();
    return ytmWin;
  }
  const ses = session.fromPartition("persist:carozerra-ytm");
  ytmWin = new BrowserWindow({
    width: 980,
    height: 700,
    show,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  ytmWin.on("close", (e) => {
    e.preventDefault();
    ytmWin?.hide();
  });
  ytmWin.webContents.on("did-finish-load", () => {
    void ytmWin?.webContents.executeJavaScript(YTM_PRELOAD_SCRIPT).catch(() => {});
    void ytmWin?.webContents.executeJavaScript(YTM_BRIDGE_SCRIPT).catch(() => {});
  });
  void ytmWin.loadURL(YTM_URL);
  return ytmWin;
}

export async function handleYtmCall(fn: string, args: unknown[] = []): Promise<unknown> {
  if (fn === "logout") {
    await session.fromPartition("persist:carozerra-ytm").clearStorageData();
    if (ytmWin && !ytmWin.isDestroyed()) ytmWin.destroy();
    ytmWin = null;
    return true;
  }
  if (fn === "stop") {
    if (ytmWin && !ytmWin.isDestroyed()) {
      await ytmWin.webContents.executeJavaScript("window.__cxYtm?.pause?.()").catch(() => {});
    }
    return true;
  }
  if (fn === "login") {
    ytmLoggingIn = true;
    const w = ensureYtmWindow(true);
    return new Promise((resolve) => {
      const check = setInterval(async () => {
        if (!ytmLoggingIn || w.isDestroyed()) {
          clearInterval(check);
          resolve(false);
          return;
        }
        try {
          const st = (await w.webContents.executeJavaScript("window.__cxYtm?.status?.()")) as {
            signedIn?: boolean;
          } | null;
          if (st?.signedIn) {
            ytmLoggingIn = false;
            clearInterval(check);
            w.hide();
            resolve(true);
          }
        } catch {
          // navigating
        }
      }, 1000);
    });
  }

  const w = ensureYtmWindow(false);
  await w.webContents.executeJavaScript(YTM_BRIDGE_SCRIPT).catch(() => {});
  const callArgs = args.map((a) => JSON.stringify(a)).join(", ");
  return w.webContents.executeJavaScript(`window.__cxYtm.${fn}(${callArgs})`);
}

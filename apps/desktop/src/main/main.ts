import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as electronMod from "electron";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell } from "electron";
import {
  BASE_H,
  BASE_W,
  parseBuildFlavor,
  type BuildFlavor,
  type KeyValueStore,
} from "@carozerra/core";
import { loadLocalDotEnv } from "./env.js";
import { LocalLibraryService } from "./local-library.js";
import { getSpotifyRedirectUri, runOAuthLoopback } from "./oauth-loopback.js";
import { extractZipEntries } from "./zip-extract.js";
import {
  DesktopSkinStore,
  importDesktopSkinZipBytes,
} from "./custom-skins.js";
import {
  DESKTOP_STOCK_SKINS,
  resolveDesktopSkin,
} from "../shared/stock-skins.js";
import {
  buildHttpDiagnosticLine,
  buildNetworkDiagnosticLine,
} from "../shared/sdk-diagnostics.js";

// Attach before any other bootstrap work: a packaged Windows build has no
// attached console, so if a parent pipe (terminal, CI log capture, launcher)
// closes mid-log the stream emits EPIPE. Without a listener Node promotes that
// to an uncaught exception and shows a modal crash dialog. Ignore EPIPE and
// degrade any other stream error to a one-shot best-effort note.
let streamErrorReported = false;
for (const stream of [process.stdout, process.stderr]) {
  stream?.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") return;
    if (streamErrorReported) return;
    streamErrorReported = true;
    try {
      process.emitWarning(
        `[desktop] ${err?.code ?? "stream error"}: ${err?.message ?? String(err)}`
      );
    } catch {
      // Reporting is best-effort; never let it become a second failure.
    }
  });
}

loadLocalDotEnv([
  process.cwd(),
  path.resolve(__dirname, "../../.."),
  path.resolve(__dirname, "../.."),
]);

declare const __BUILD_FLAVOR__: string | undefined;

const BUILD_FLAVOR: BuildFlavor = parseBuildFlavor(
  typeof __BUILD_FLAVOR__ !== "undefined"
    ? __BUILD_FLAVOR__
    : process.env.BUILD_FLAVOR
);

function parseUserDataOverride(): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith("--user-data-dir=")) {
      const val = arg.slice("--user-data-dir=".length).trim();
      if (val) return val;
    }
  }
  const envDir = process.env.CAROZERRA_USER_DATA?.trim();
  return envDir || null;
}

const selftestArgEarly = parseSelftestArg();
const userDataOverride = parseUserDataOverride();
const DEDICATED_USER_DATA = selftestArgEarly
  ? path.join(os.tmpdir(), `carozerra-selftest-${process.pid}`)
  : userDataOverride
    ? path.resolve(userDataOverride)
    : path.join(app.getPath("appData"), "carozerra-player");
if (!selftestArgEarly && !userDataOverride) {
  try {
    const legacyDir = path.join(app.getPath("appData"), "Electron");
    fs.mkdirSync(DEDICATED_USER_DATA, { recursive: true });
    for (const file of ["kv-store.json", "local-library.json"]) {
      const src = path.join(legacyDir, file);
      const dst = path.join(DEDICATED_USER_DATA, file);
      if (!fs.existsSync(dst) && fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
      }
    }
  } catch {
    // ignore migration error
  }
}
app.setName("carozerra-player");
app.setPath("userData", DEDICATED_USER_DATA);
app.commandLine.appendSwitch("proxy-bypass-list", "127.0.0.1,localhost,<-loopback>");

const STARTUP_LOG_PATH = path.join(DEDICATED_USER_DATA, "startup.log");
function bootLog(msg: string): void {
  if (selftestArgEarly) return;
  try {
    fs.mkdirSync(DEDICATED_USER_DATA, { recursive: true });
    fs.appendFileSync(
      STARTUP_LOG_PATH,
      `[${new Date().toISOString()}] pid=${process.pid} ${msg}\n`,
      "utf8"
    );
  } catch {
    // ignore startup log errors
  }
}

const FACE_W = Math.round(BASE_W * 0.6); // ~935
const FACE_H = Math.round(BASE_H * 0.6); // ~302

let mainWindow: BrowserWindow | null = null;
let libraryService: LocalLibraryService | null = null;

function parseSelftestArg(): string | null {
  const idx = process.argv.indexOf("--selftest");
  if (idx < 0) return null;
  return process.argv[idx + 1] || "selftest.png";
}

async function runSelftest(win: BrowserWindow, outPath: string): Promise<number> {
  try {
    await new Promise((r) => setTimeout(r, 1300));
    const emeStatus = await Promise.race([
      win.webContents
        .executeJavaScript(
          'navigator.requestMediaKeySystemAccess ? navigator.requestMediaKeySystemAccess("com.widevine.alpha", [{initDataTypes:["cenc"],persistentState:"optional",audioCapabilities:[{contentType:"audio/mp4;codecs=\\"mp4a.40.2\\"",robustness:"SW_SECURE_CRYPTO"}]}]).then(a=>navigator.requestMediaKeySystemAccess("com.widevine.alpha",[{initDataTypes:["cenc"],persistentState:"required",audioCapabilities:[{contentType:"audio/mp4;codecs=\\"mp4a.40.2\\"",robustness:"SW_SECURE_CRYPTO"}]}]).then(()=>"WIDEVINE_PERSISTENT_OK").catch(e=>"WIDEVINE_OPT_OK_REQ_ERR:"+e)).catch(e=>String(e)) : "NO_EME"'
        )
        .catch((e) => String(e)),
      new Promise<string>((r) => setTimeout(() => r("EME_TIMEOUT"), 4000)),
    ]);
    console.log(`selftest EME check: ${emeStatus}`);

    let img: Electron.NativeImage;
    try {
      img = await win.webContents.capturePage();
    } catch (capErr) {
      const msg = capErr instanceof Error ? capErr.message : String(capErr);
      if (/surface not available/i.test(msg)) {
        console.warn(`selftest: skipping screenshot capture (${msg})`);
        return 0;
      }
      throw capErr;
    }

    const size = img.getSize();
    const bitmap = img.toBitmap();
    const seen = new Set<number>();

    for (let y = 0; y < size.height; y += 7) {
      for (let x = 0; x < size.width; x += 7) {
        const off = (y * size.width + x) * 4;
        const key =
          (bitmap[off]! << 16) | (bitmap[off + 1]! << 8) | bitmap[off + 2]!;
        seen.add(key);
      }
    }

    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, img.toPNG());
    console.log(
      `selftest (${BUILD_FLAVOR}): ${size.width}x${size.height}, ${seen.size} distinct sampled colours -> ${resolved}`
    );

    if (seen.size < 32) {
      console.error("selftest: rendered image looks blank (< 32 distinct colours)");
      return 1;
    }
    return 0;
  } catch (err) {
    console.error("selftest error:", err);
    return 1;
  }
}

let rendererServer: http.Server | null = null;
let rendererOrigin = "";
let rendererServerHits = 0;

async function startRendererServer(): Promise<string> {
  if (rendererServer) return rendererOrigin;
  const distDir = __dirname;
  const ALLOWED = new Map<string, string>([
    ["index.html", "text/html; charset=utf-8"],
    ["renderer.js", "text/javascript; charset=utf-8"],
    ["renderer.js.map", "application/json; charset=utf-8"],
    ["skins/carozerra-silver.webp", "image/webp"],
    ["skins/carozerra-gunmetal.webp", "image/webp"],
  ]);
  await new Promise<void>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      rendererServerHits++;
      const rel = decodeURIComponent(
        new URL(req.url || "/", "http://127.0.0.1").pathname
      ).replace(/^\/+/, "") || "index.html";
      bootLog(`rendererServer req ${req.method ?? "GET"} /${rel}`);
      const mime = ALLOWED.get(rel);
      if (!mime) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const filePath = path.join(distDir, rel);
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
      });
      res.end(fs.readFileSync(filePath));
    });
    srv.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        srv.listen(0, "127.0.0.1");
        return;
      }
      reject(err);
    });
    const onListening = () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind renderer HTTP server"));
        return;
      }
      rendererServer = srv;
      rendererOrigin = `http://127.0.0.1:${addr.port}`;
      resolve();
    };
    srv.once("listening", onListening);
    srv.listen(43822, "127.0.0.1");
  });
  return rendererOrigin;
}

function bringToFront(w: BrowserWindow): void {
  if (w.isDestroyed()) return;
  if (w.isMinimized()) w.restore();
  w.setAlwaysOnTop(true, "floating");
  w.show();
  w.moveTop();
  w.focus();
  setTimeout(() => {
    if (!w.isDestroyed()) {
      w.setAlwaysOnTop(false);
      w.moveTop();
      w.focus();
    }
  }, 500);
}

async function createWindow(
  selftestOut: string | null,
  kv: KvStore,
  skinStore: DesktopSkinStore
): Promise<BrowserWindow> {
  const iconPath =
    [
      path.join(__dirname, "assets/carozerra.ico"),
      path.join(__dirname, "../assets/carozerra.ico"),
    ].find((p) => fs.existsSync(p)) ?? path.join(__dirname, "../assets/carozerra.ico");
  const win = new BrowserWindow({
    width: FACE_W,
    height: FACE_H,
    minWidth: Math.round(BASE_W / 3),
    minHeight: Math.round(BASE_H / 3),
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    resizable: true,
    show: Boolean(selftestOut),
    ...(selftestOut ? { opacity: 0 } : {}),
    focusable: selftestOut === null,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      autoplayPolicy: "no-user-gesture-required",
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  bootLog(`createWindow BrowserWindow created id=${win.id}`);

  win.setAspectRatio(BASE_W / BASE_H);

  win.webContents.on("did-start-loading", () => {
    bootLog("webContents did-start-loading");
  });
  win.webContents.on("dom-ready", () => {
    bootLog("webContents dom-ready");
  });
  win.webContents.on("did-finish-load", () => {
    bootLog(`webContents did-finish-load title="${win.getTitle()}"`);
  });
  win.webContents.on("did-fail-load", (_ev, code, desc, url) => {
    bootLog(`webContents did-fail-load (${code}): ${desc} @ ${url}`);
    console.error(`[desktop] did-fail-load (${code}): ${desc} @ ${url}`);
  });
  win.webContents.on("render-process-gone", (_ev, details) => {
    bootLog(`webContents render-process-gone reason=${details.reason} exit=${details.exitCode}`);
  });
  let isReadyToShow = false;
  let resolveReadyToShow: (() => void) | null = null;
  const readyToShowPromise = new Promise<void>((r) => {
    resolveReadyToShow = r;
  });
  win.once("ready-to-show", () => {
    isReadyToShow = true;
    resolveReadyToShow?.();
    bootLog("win ready-to-show");
  });

  win.webContents.on("context-menu", () => {
    const send = (action: string) => {
      if (!win.isDestroyed()) win.webContents.send("app:menu-action", action);
    };
    let hasPersonalSkin = false;
    if (__BUILD_FLAVOR__ === "personal") {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { hasPersonalStagedSkin } = require("./personal/ipc.js") as typeof import("./personal/ipc.js");
        hasPersonalSkin = hasPersonalStagedSkin();
      } catch {
        hasPersonalSkin = false;
      }
    }
    const customMetas = skinStore.listMeta();
    const activeSkin = resolveDesktopSkin(
      kv,
      BUILD_FLAVOR,
      hasPersonalSkin ? "personal://default" : null,
      customMetas.map((m) => ({
        id: m.id,
        label: m.label,
        dataUrl: `saved://${m.id}`,
      }))
    );
    const skinSubmenu: Electron.MenuItemConstructorOptions[] = [
      ...DESKTOP_STOCK_SKINS.map((spec) => ({
        label: spec.id === "silver" ? `${spec.label} (Default)` : spec.label,
        type: "radio" as const,
        checked: activeSkin.selection === spec.id,
        click: () => send(`skin-${spec.id}`),
      })),
      ...(hasPersonalSkin
        ? [
            {
              label: "Personal Staged Skin",
              type: "radio" as const,
              checked:
                activeSkin.selection === "personal" ||
                (activeSkin.selection === "custom" &&
                  !activeSkin.customId &&
                  activeSkin.url === "personal://default"),
              click: () => send("skin-personal"),
            },
          ]
        : []),
      ...customMetas.map((meta) => ({
        label: meta.label,
        type: "radio" as const,
        checked:
          activeSkin.selection === "custom" && activeSkin.customId === meta.id,
        click: () => send(`skin-custom:${meta.id}`),
      })),
      { type: "separator" },
      { label: "Open Skins Tab", click: () => send("open-skins") },
      { label: "Import Custom Skin...", click: () => send("import-skin") },
    ];

    const menu = Menu.buildFromTemplate([
      { label: "Animation Picker (G)", click: () => send("open-gallery") },
      { label: "Library & Playlists (L)", click: () => send("open-library") },
      { type: "separator" },
      { label: "Toggle OEL Glow (F)", click: () => send("toggle-glow") },
      { label: "Import Custom .lkd Clips...", click: () => send("import-clips") },
      {
        label: "Faceplate Skin",
        submenu: skinSubmenu,
      },
      { type: "separator" },
      { label: "Setup Wizard", click: () => send("open-setup-wizard") },
      { label: "Pioneer Faceplate & Clips Guide...", click: () => send("open-pioneer-guide") },
      { label: "Controls Help (F1)", click: () => send("toggle-help") },
      { label: "Quit (Esc)", click: () => app.quit() },
    ]);
    menu.popup({ window: win });
  });

  const origin = await startRendererServer();
  bootLog(`startRendererServer ready origin=${origin}; calling loadURL`);
  let loadErr: unknown = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const hitsBefore = rendererServerHits;
    let settled = false;
    let domReady = false;
    const onDomReady = () => {
      domReady = true;
    };
    win.webContents.once("dom-ready", onDomReady);
    const stallTimer = setTimeout(() => {
      if (!settled && !domReady && rendererServerHits === hitsBefore && !win.isDestroyed()) {
        bootLog(`loadURL attempt ${attempt} stalled 3500ms without server hit; aborting to retry`);
        win.webContents.stop();
      }
    }, 3500);
    try {
      await win.loadURL(`${origin}/index.html`);
      settled = true;
      loadErr = null;
      break;
    } catch (err) {
      settled = true;
      loadErr = err;
      bootLog(`loadURL attempt ${attempt} failed: ${err instanceof Error ? err.message : String(err)}`);
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally {
      clearTimeout(stallTimer);
      win.webContents.removeListener("dom-ready", onDomReady);
    }
  }
  if (loadErr) {
    bootLog(`falling back to loadFile after loadURL failure`);
    await win.loadFile(path.join(__dirname, "index.html"));
  }
  bootLog(`loadURL resolved; waiting readyToShow=${isReadyToShow}`);
  if (!selftestOut) {
    if (!isReadyToShow) {
      await Promise.race([
        readyToShowPromise,
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
    }
    win.center();
    bringToFront(win);
    bootLog(`win.show() complete visible=${win.isVisible()} title="${win.getTitle()}"`);
  }
  return win;
}

function createKvStore(filePath: string): KeyValueStore {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    data = {};
  }
  const flush = () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  };
  return {
    get: <T>(k: string): T | null => (k in data ? (data[k] as T) : null),
    set: <T>(k: string, v: T) => {
      data[k] = v;
      flush();
    },
    del: (k: string) => {
      delete data[k];
      flush();
    },
  };
}

type KvStore = ReturnType<typeof createKvStore>;

function registerIpc(
  lib: LocalLibraryService,
  kv: KvStore,
  skinStore: DesktopSkinStore,
  selftestOut: string | null,
  ensureLibraryReady: () => Promise<unknown> = () => Promise.resolve()
): void {
  const customClipsDir = path.join(app.getPath("userData"), "custom-clips");

  const readCustomClips = () => {
    const items: Array<{ name: string; bytes: Uint8Array }> = [];
    const seen = new Set<string>();
    if (__BUILD_FLAVOR__ === "personal") {
      for (const stagedDir of [
        path.join(__dirname, "../local-assets/clips"),
        path.join(__dirname, "local-assets/clips"),
      ]) {
        if (!fs.existsSync(stagedDir)) continue;
        try {
          for (const f of fs.readdirSync(stagedDir)) {
            if (/\.lkd$/i.test(f)) seen.add(f.toLowerCase());
          }
        } catch {
          // ignore unreadable staged dir
        }
      }
    }
    const dirs = [customClipsDir];
    const savedDirs = kv.get("ui:customClipDirs");
    if (Array.isArray(savedDirs)) {
      for (const d of savedDirs) {
        if (typeof d === "string" && fs.existsSync(d)) dirs.push(d);
      }
    }
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        const key = file.toLowerCase();
        if (!/\.lkd$/i.test(file) || seen.has(key)) continue;
        seen.add(key);
        try {
          items.push({
            name: file,
            bytes: new Uint8Array(fs.readFileSync(path.join(dir, file))),
          });
        } catch {
          // skip unreadable custom file
        }
      }
    }
    return items;
  };

  ipcMain.handle("app:flavor", () => BUILD_FLAVOR);
  ipcMain.handle("app:is-selftest", () => selftestOut !== null);
  ipcMain.handle("app:env-defaults", () => ({
    spotifyClientId: (process.env.SPOTIFY_CLIENT_ID ?? "").trim(),
    spotifyRedirectUri: getSpotifyRedirectUri(),
    appleMusicDeveloperToken: (
      process.env.APPLE_MUSIC_DEVELOPER_TOKEN ?? ""
    ).trim(),
  }));
  ipcMain.handle("app:quit", () => app.quit());
  ipcMain.handle("app:open-external", async (_ev, rawUrl: string) => {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Unsupported external URL protocol");
    }
    await shell.openExternal(parsed.toString());
  });
  ipcMain.handle("app:copy-text", (_ev, text: string) => {
    clipboard.writeText(String(text ?? ""));
  });

  ipcMain.on("window:move", (_ev, dx: number, dy: number) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [x, y] = mainWindow.getPosition();
    mainWindow.setPosition(Math.round(x! + dx), Math.round(y! + dy));
  });

  ipcMain.handle("window:set-drawer-height", (_ev, drawerPx: number) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [w] = mainWindow.getSize();
    const faceH = Math.round((w! * BASE_H) / BASE_W);
    const extra = Math.max(0, Math.round(drawerPx));
    mainWindow.setAspectRatio(extra > 0 ? 0 : BASE_W / BASE_H);
    mainWindow.setSize(w!, faceH + extra);
  });

  ipcMain.handle("clips:list-custom", () => readCustomClips());

  ipcMain.handle("clips:pick-files", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Import Pioneer .lkd Animation Files",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Pioneer OEL Animation", extensions: ["lkd"] }],
    });
    if (res.canceled || !res.filePaths.length) return [];
    fs.mkdirSync(customClipsDir, { recursive: true });
    const imported: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const p of res.filePaths) {
      const name = path.basename(p);
      const bytes = new Uint8Array(fs.readFileSync(p));
      fs.writeFileSync(path.join(customClipsDir, name), bytes);
      imported.push({ name, bytes });
    }
    return imported;
  });

  ipcMain.handle("clips:pick-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select Custom .lkd Animations Folder",
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths[0]) return [];
    const folder = res.filePaths[0];
    const saved = Array.isArray(kv.get("ui:customClipDirs"))
      ? (kv.get("ui:customClipDirs") as string[])
      : [];
    if (!saved.includes(folder)) {
      kv.set("ui:customClipDirs", [...saved, folder]);
    }
    const imported: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const f of fs.readdirSync(folder)) {
      if (!/\.lkd$/i.test(f)) continue;
      imported.push({
        name: f,
        bytes: new Uint8Array(fs.readFileSync(path.join(folder, f))),
      });
    }
    return imported;
  });

  ipcMain.handle(
    "clips:save-dropped",
    (_ev, items: Array<{ name: string; bytes: Uint8Array }>) => {
      if (!Array.isArray(items) || !items.length) return [];
      fs.mkdirSync(customClipsDir, { recursive: true });
      const out: Array<{ name: string; bytes: Uint8Array }> = [];
      for (const item of items) {
        const name = path.basename(String(item?.name || ""));
        if (!name || !/\.lkd$/i.test(name) || !(item.bytes instanceof Uint8Array)) {
          continue;
        }
        fs.writeFileSync(path.join(customClipsDir, name), item.bytes);
        out.push({ name, bytes: item.bytes });
      }
      return out;
    }
  );

  ipcMain.handle("skins:list-custom", () => skinStore.list());

  ipcMain.handle("skins:import", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Import Custom Faceplate Skin or Pack",
      properties: ["openFile"],
      filters: [
        {
          name: "Faceplate Images & Skin Packs",
          extensions: ["png", "webp", "jpg", "jpeg", "zip", "carozerra-skin"],
        },
      ],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const p = res.filePaths[0];
    const bytes = new Uint8Array(fs.readFileSync(p));
    if (/\.(?:zip|carozerra-skin)$/i.test(p)) {
      return importDesktopSkinZipBytes(bytes, skinStore, {
        suggestedLabel: path.basename(p),
        customClipsDir,
      });
    }
    const skin = skinStore.saveBytes(bytes, path.basename(p), {
      activate: true,
    });
    return { skin, clips: [] };
  });

  ipcMain.handle(
    "skins:save-custom",
    (
      _ev,
      payload: { dataUrl?: string; label?: string }
    ) =>
      skinStore.saveDataUrl(
        String(payload?.dataUrl ?? ""),
        String(payload?.label ?? "Custom Skin"),
        { activate: true }
      )
  );

  ipcMain.handle("skins:delete-custom", (_ev, id: string) =>
    skinStore.delete(String(id ?? ""))
  );

  ipcMain.handle("skin:pick-custom", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select Custom Faceplate Image (PNG / WebP)",
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["png", "webp", "jpg", "jpeg"] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const p = res.filePaths[0];
    const bytes = new Uint8Array(fs.readFileSync(p));
    const saved = skinStore.saveBytes(bytes, path.basename(p), {
      activate: true,
    });
    return saved.dataUrl;
  });

  ipcMain.handle("skin-and-clips:pick-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select Carozerra / Custom Skin & .lkd Clips Folder",
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { folderPath: null, skinDataUrl: null, clips: [] };
    }
    const rootFolder = res.filePaths[0];
    const clipDirs = [
      rootFolder,
      path.join(rootFolder, "clips"),
      path.join(rootFolder, "assets", "clips"),
    ];
    const saved = Array.isArray(kv.get("ui:customClipDirs"))
      ? (kv.get("ui:customClipDirs") as string[])
      : [];
    const nextSaved = [...saved];
    const clips: Array<{ name: string; bytes: Uint8Array }> = [];
    const seenClips = new Set<string>();
    for (const dir of clipDirs) {
      if (!fs.existsSync(dir)) continue;
      let addedFromDir = 0;
      for (const f of fs.readdirSync(dir)) {
        if (!/\.lkd$/i.test(f) || seenClips.has(f)) continue;
        seenClips.add(f);
        try {
          clips.push({
            name: f,
            bytes: new Uint8Array(fs.readFileSync(path.join(dir, f))),
          });
          addedFromDir++;
        } catch {
          // skip unreadable .lkd file
        }
      }
      if (addedFromDir > 0 && !nextSaved.includes(dir)) {
        nextSaved.push(dir);
      }
    }
    if (nextSaved.length !== saved.length) {
      kv.set("ui:customClipDirs", nextSaved);
    }

    const skinSearchDirs = [
      path.join(rootFolder, "web"),
      path.join(rootFolder, "assets"),
      rootFolder,
    ];
    let skinFile: string | null = null;
    for (const extRe of [/\.webp$/i, /\.png$/i, /\.jpe?g$/i]) {
      for (const dir of skinSearchDirs) {
        if (!fs.existsSync(dir)) continue;
        const match = fs.readdirSync(dir).find((f) => {
          if (!extRe.test(f)) return false;
          try {
            return fs.statSync(path.join(dir, f)).size >= 4096;
          } catch {
            return false;
          }
        });
        if (match) {
          skinFile = path.join(dir, match);
          break;
        }
      }
      if (skinFile) break;
    }

    let skinDataUrl: string | null = null;
    if (skinFile) {
      const bytes = new Uint8Array(fs.readFileSync(skinFile));
      try {
        const saved = skinStore.saveBytes(bytes, path.basename(skinFile), {
          activate: true,
        });
        skinDataUrl = saved.dataUrl;
      } catch {
        skinDataUrl = null;
      }
    }

    return { folderPath: rootFolder, skinDataUrl, clips };
  });

  ipcMain.handle("skin-and-clips:download-pack", async () => {
    const zipUrl = "https://codeload.github.com/youxufkhan/carozerra/zip/refs/heads/main";
    const resp = await fetch(zipUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      throw new Error(`Download failed (HTTP ${resp.status})`);
    }
    const zipBytes = new Uint8Array(await resp.arrayBuffer());
    const entries = extractZipEntries(zipBytes);

    fs.mkdirSync(customClipsDir, { recursive: true });
    const clips: Array<{ name: string; bytes: Uint8Array }> = [];
    const seen = new Set<string>();

    let bestSkin: { name: string; bytes: Uint8Array; priority: number } | null = null;

    for (const entry of entries) {
      const norm = entry.name.replaceAll("\\", "/");
      const base = path.posix.basename(norm);
      if (/\.lkd$/i.test(base) && !seen.has(base)) {
        seen.add(base);
        fs.writeFileSync(path.join(customClipsDir, base), entry.bytes);
        clips.push({ name: base, bytes: entry.bytes });
        continue;
      }
      if (/\.(webp|png|jpe?g)$/i.test(base) && entry.bytes.length >= 4096) {
        const isWebp = /\.webp$/i.test(base);
        const inWebOrAssets = /\/(web|assets)\//i.test(norm);
        const priority = (isWebp ? 10 : 5) + (inWebOrAssets ? 10 : 0);
        if (!bestSkin || priority > bestSkin.priority) {
          bestSkin = { name: base, bytes: entry.bytes, priority };
        }
      }
    }

    let skinDataUrl: string | null = null;
    if (bestSkin) {
      try {
        const saved = skinStore.saveBytes(bestSkin.bytes, bestSkin.name, {
          activate: true,
        });
        skinDataUrl = saved.dataUrl;
      } catch {
        skinDataUrl = null;
      }
    }

    return { skinDataUrl, clips };
  });

  ipcMain.handle("kv:get", (_ev, key: string) => kv.get(key));
  ipcMain.handle("kv:set", (_ev, key: string, val: unknown) => kv.set(key, val));
  ipcMain.handle("kv:del", (_ev, key: string) => kv.del(key));

  ipcMain.handle("oauth:spotify-pkce", async (_ev, authUrl: string) =>
    runOAuthLoopback(String(authUrl))
  );

  // Self-Hosted (OpenSubsonic) JSON fetch proxy: avoids renderer CORS limits and
  // keeps credentials out of any disk-cached URL. Never logs request headers.
  ipcMain.handle(
    "subsonic:fetch",
    async (
      _ev,
      payload: { url?: string; headers?: Record<string, string>; timeoutMs?: number }
    ) => {
      let target: URL;
      try {
        target = new URL(String(payload?.url ?? ""));
      } catch {
        throw new Error("Invalid self-hosted server request URL");
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error("Unsupported self-hosted server URL protocol");
      }
      const headers: Record<string, string> = { Accept: "application/json" };
      for (const [key, value] of Object.entries(payload?.headers ?? {})) {
        if (typeof value === "string" && key.length > 0 && key.length < 64) {
          headers[key] = value;
        }
      }
      // Clamp caller timeouts so short LAN probes abort quickly (and nothing
      // can hang the main process indefinitely).
      const requested = Number(payload?.timeoutMs);
      const timeoutMs =
        Number.isFinite(requested) && requested > 0
          ? Math.min(Math.max(Math.round(requested), 250), 60_000)
          : 20_000;
      const resp = await fetch(target.toString(), {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: resp.ok, status: resp.status, body: await resp.text() };
    }
  );

  ipcMain.handle("local:list", async () => {
    await ensureLibraryReady();
    await lib.startHttpServer();
    return lib.getSnapshot();
  });

  ipcMain.handle("local:rescan", async () => {
    await ensureLibraryReady();
    return lib.rescan();
  });

  ipcMain.handle("local:detect-itunes", async () => lib.detectAndImportItunes());

  ipcMain.handle("local:pick-itunes-xml", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select iTunes Music Library.xml / Library.xml",
      properties: ["openFile"],
      filters: [{ name: "iTunes Library XML", extensions: ["xml"] }],
    });
    if (res.canceled || !res.filePaths[0]) return lib.getSnapshot();
    return lib.addItunesXml(res.filePaths[0]);
  });

  ipcMain.handle("local:pick-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select Local / iTunes Music Folder",
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths[0]) return lib.getSnapshot();
    return lib.addFolder(res.filePaths[0]);
  });

  ipcMain.handle("local:pick-files", async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined!, {
      title: "Select Local Audio Files or iTunes Library.xml",
      properties: ["openFile", "multiSelections"],
      filters: [
        {
          name: "Audio & iTunes Library",
          extensions: [
            "mp3",
            "m4a",
            "m4p",
            "aac",
            "flac",
            "ogg",
            "opus",
            "wav",
            "aiff",
            "aif",
            "webm",
            "xml",
          ],
        },
      ],
    });
    if (res.canceled || !res.filePaths.length) return lib.getSnapshot();
    return lib.addPaths(res.filePaths);
  });

  ipcMain.handle("local:add-paths", async (_ev, paths: string[]) =>
    lib.addPaths(Array.isArray(paths) ? paths : [])
  );

  ipcMain.handle("local:remove-folder", async (_ev, dir: string) =>
    lib.removeFolder(String(dir || ""))
  );

  ipcMain.handle(
    "local:save-imported-playlist",
    async (
      _ev,
      payload: {
        id?: string;
        name: string;
        trackIds: string[];
        matchedCount: number;
        missingCount: number;
      }
    ) => lib.saveImportedPlaylist(payload)
  );

  ipcMain.handle("local:delete-imported-playlist", async (_ev, id: string) =>
    lib.deleteImportedPlaylist(String(id || ""))
  );

  ipcMain.handle("local:lyrics", async (_ev, trackId: string) =>
    lib.getLyrics(String(trackId || ""))
  );

  // Build-time gated personal-only IPC (eliminated from BUILD_FLAVOR=store)
  if (__BUILD_FLAVOR__ === "personal") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { registerPersonalIpc } = require("./personal/ipc.js") as typeof import("./personal/ipc.js");
    registerPersonalIpc();
  }
}

const gotSingleLock = selftestArgEarly ? true : app.requestSingleInstanceLock();
if (!gotSingleLock) {
  bootLog("second-instance lock denied; quitting new process");
  app.quit();
} else {
  if (!selftestArgEarly) {
    try {
      fs.mkdirSync(DEDICATED_USER_DATA, { recursive: true });
      fs.writeFileSync(
        STARTUP_LOG_PATH,
        `[${new Date().toISOString()}] pid=${process.pid} primary lock acquired cwd=${process.cwd()}\n`,
        "utf8"
      );
    } catch {
      // ignore
    }
  }
  app.on("child-process-gone", (_ev, details) => {
    bootLog(`child-process-gone type=${details.type} reason=${details.reason} exit=${details.exitCode} name=${details.name ?? ""}`);
  });
  app.on("second-instance", () => {
    bootLog(`second-instance received; mainWindow=${mainWindow ? (mainWindow.isDestroyed() ? "destroyed" : "alive") : "null"}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      bringToFront(mainWindow);
    }
  });
}

app.whenReady().then(async () => {
  if (!gotSingleLock) return;
  bootLog("app.whenReady entered");
  if (process.platform === "win32") {
    app.setAppUserModelId("io.github.carozerra.player");
  }
  // Present standard Chrome User-Agent (without Electron/app tokens) to EME & Spotify SDK
  const defaultUa = session.defaultSession.getUserAgent();
  const chromeUa = defaultUa
    .replace(/\s*carozerra-player\/[^\s]+/gi, "")
    .replace(/\s*Electron\/[^\s]+/gi, "");
  session.defaultSession.setUserAgent(chromeUa);

  const debugLogPath = path.join(DEDICATED_USER_DATA, "spotify-debug.log");
  const appendSdkLog = (line: string) => {
    try {
      fs.appendFileSync(debugLogPath, `[${new Date().toISOString()}] ${line}\n`, "utf8");
    } catch {
      // ignore log write failure
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:sdk-diagnostic", line);
    }
  };

  const allowedPerms = new Set(["mediaKeySystem", "media", "audioCapture"]);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => {
    cb(allowedPerms.has(perm));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, perm) =>
    allowedPerms.has(perm)
  );
  session.defaultSession.webRequest.onCompleted(
    { urls: ["https://*.spotify.com/*", "https://*.scdn.co/*"] },
    (details) => {
      if (details.statusCode >= 400) {
        // Keep the raw URL in the log/diagnostic line; the renderer classifies
        // Widevine/DRM endpoint 403s separately from ordinary Web API 401/403s.
        appendSdkLog(
          buildHttpDiagnosticLine(details.statusCode, details.method, details.url)
        );
      }
    }
  );
  session.defaultSession.webRequest.onErrorOccurred(
    { urls: ["https://*.spotify.com/*", "https://*.scdn.co/*"] },
    (details) => {
      appendSdkLog(
        buildNetworkDiagnosticLine(details.error, details.method, details.url)
      );
    }
  );
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ["https://api.spotify.com/*"] },
    (details, callback) => {
      const h = { ...(details.responseHeaders ?? {}) };
      const existingKey = Object.keys(h).find(
        (k) => k.toLowerCase() === "access-control-expose-headers"
      );
      const cur = existingKey ? ([] as string[]).concat(h[existingKey] ?? []).join(", ") : "";
      if (existingKey) delete h[existingKey];
      h["Access-Control-Expose-Headers"] = [
        cur ? `${cur}, Retry-After` : "Retry-After",
      ];
      callback({ responseHeaders: h });
    }
  );
  const selftestOut = parseSelftestArg();
  const components = (
    electronMod as unknown as {
      components?: { whenReady?: () => Promise<void> };
    }
  ).components;
  if (components?.whenReady) {
    bootLog("components.whenReady starting");
    const componentsReady = Promise.race([
      components.whenReady(),
      new Promise<void>((r) => setTimeout(r, 10_000)),
    ])
      .then(() => {
        bootLog("components.whenReady settled");
      })
      .catch((err) => {
        bootLog(`components.whenReady warning: ${String(err)}`);
        console.warn("[desktop] Widevine component init warning:", err);
      });
    // Wait for Widevine only in headless --selftest where EME is probed immediately;
    // normal launches initialize Widevine in parallel so the faceplate opens immediately.
    if (selftestOut) {
      await componentsReady;
    }
  }
  const storePath = path.join(app.getPath("userData"), "local-library.json");
  const kvPath = path.join(app.getPath("userData"), "kv-store.json");
  const kv = createKvStore(kvPath);
  const skinStore = new DesktopSkinStore(
    path.join(app.getPath("userData"), "skins"),
    kv
  );
  skinStore.migrateLegacyDataUrl();
  libraryService = new LocalLibraryService(storePath);
  let initialRescanPromise: Promise<unknown> | null = null;
  const ensureInitialRescan = () => {
    if (!initialRescanPromise) {
      bootLog("initial library rescan starting");
      initialRescanPromise = libraryService!.rescan().then(
        (snap) => {
          bootLog(`initial library rescan done tracks=${snap.tracks.length}`);
          return snap;
        },
        (err) => {
          bootLog(`initial library rescan warning: ${String(err)}`);
          console.warn("[desktop] initial library rescan warning:", err);
          return libraryService!.getSnapshot();
        }
      );
    }
    return initialRescanPromise;
  };
  if (selftestOut) {
    await ensureInitialRescan();
    console.log("[selftest] app ready, initializing...");
  }
  registerIpc(libraryService, kv, skinStore, selftestOut, ensureInitialRescan);
  if (selftestOut) {
    let code = 1;
    try {
      console.log("[selftest] creating window + renderer server...");
      mainWindow = await createWindow(selftestOut, kv, skinStore);
      console.log("[selftest] entering runSelftest...");
      code = await runSelftest(mainWindow, selftestOut);
    } catch (err) {
      console.error("[selftest] unexpected failure:", err);
      code = 1;
    } finally {
      await libraryService?.stopHttpServer().catch(() => {});
      rendererServer?.close();
      try {
        fs.rmSync(DEDICATED_USER_DATA, { recursive: true, force: true });
      } catch {
        // Chromium subprocesses still hold temp handles until app.exit()
      }
      app.exit(code);
    }
    return;
  }
  try {
    mainWindow = await createWindow(selftestOut, kv, skinStore);
  } catch (err) {
    bootLog(`createWindow fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    console.error("[desktop] createWindow error:", err);
    app.quit();
    return;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  void libraryService?.stopHttpServer();
  rendererServer?.close();
});

import {
  AppleMusicProvider,
  LocalMusicProvider,
  NAV_DOWN,
  NAV_LEFT,
  NAV_RIGHT,
  NAV_UP,
  ProviderRegistry,
  QueueEngine,
  SpotifyPremiumProvider,
  SubsonicProvider,
  matchTracksToLocalLibrary,
  parsePlaylistMetadataInput,
  type KeyValueStore,
  type LocalLibraryGateway,
  type MusicSourceProvider,
  type PlaylistTrackInput,
  type SourceId,
  type UnifiedPlaylist,
  type UnifiedTrack,
} from "@carozerra/core";
import {
  FaceplateWidget,
  clipCategoryOf,
  decodeLkd,
  loadBuiltinClips,
  prettyClipName,
} from "@carozerra/faceplate";
import type { CarozerraDesktopBridge } from "../preload/preload.js";
import { AppleMusicDesktopAdapter } from "./adapters/apple-music-adapter.js";
import { SpotifyPlaybackAdapter } from "./adapters/spotify-adapter.js";
import { ClipGalleryController, createSlotFromClip, type GalleryClipSlot } from "./clip-gallery.js";
import { HtmlAudioAdapter } from "./html-audio-adapter.js";
import { SetupWizardController, getAutoOpenWizardStep } from "./setup-wizard.js";
import { SkinsTabController } from "./skins-tab.js";
import {
  buildSubsonicConfigFromForm,
  escapeHtmlAttr,
  subsonicStatusLabel,
  type SubsonicFormAuthMode,
  type SubsonicFormValues,
} from "./subsonic-panel.js";
import {
  SourceRefreshController,
  type SourceRefreshState,
} from "./source-refresh.js";
import { classifySdkDiagnostic } from "../shared/sdk-diagnostics.js";
import {
  DEFAULT_DESKTOP_STORE_SKIN,
  DESKTOP_CUSTOM_SKIN_ID_KEY,
  DESKTOP_CUSTOM_SKIN_KEY,
  DESKTOP_SKIN_KEY,
  DESKTOP_STOCK_SKINS,
  getDesktopStockSkin,
  resolveDesktopSkin,
  type DesktopBuiltInSkinId,
  type SavedCustomSkinItem,
} from "../shared/stock-skins.js";

declare const __BUILD_FLAVOR__: "store" | "personal" | undefined;
declare global {
  interface Window {
    carozerraDesktop: CarozerraDesktopBridge;
  }
}

const bridge = window.carozerraDesktop;

function formatTime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

async function createRendererKvStore(): Promise<KeyValueStore> {
  const cache = new Map<string, unknown>();
  // Preload critical keys synchronously into memory cache
  for (const k of [
    "sp:clientId",
    "sp:token",
    "sp:me",
    "sp:reqPause",
    "sp:reqHist",
    "sp:cacheIdx",
    "am:devToken",
    "ss:config",
    "ui:presetPins",
    "ui:stockSkin",
    "ui:customSkin",
    "ui:customSkinId",
    "ui:activeClip",
    "ui:onboardingDone",
    "ui:onboardingSeen",
    "ui:storeLookPromptDone",
  ]) {
    const val = await bridge.kvGet(k).catch(() => null);
    if (val != null) cache.set(k, val);
  }
  return {
    get: <T>(k: string) => (cache.has(k) ? (cache.get(k) as T) : null),
    set: <T>(k: string, v: T) => {
      cache.set(k, v);
      void bridge.kvSet(k, v);
    },
    del: (k: string) => {
      cache.delete(k);
      void bridge.kvDel(k);
    },
  };
}

async function bootstrap(): Promise<void> {
  const flavor =
    typeof __BUILD_FLAVOR__ !== "undefined"
      ? __BUILD_FLAVOR__
      : await bridge.getFlavor();

  const kvStore = await createRendererKvStore();
  const envDefaults = await bridge.getEnvDefaults().catch(() => ({
    spotifyClientId: "",
    spotifyRedirectUri: "http://127.0.0.1:43821/callback",
    appleMusicDeveloperToken: "",
  }));
  const registry = new ProviderRegistry(flavor);

  const gateway: LocalLibraryGateway = {
    getLibrary: () => bridge.localList(),
    rescan: () => bridge.localRescan(),
    detectItunes: () => bridge.localDetectItunes(),
    getLyrics: (id) => bridge.localLyrics(id),
  };
  const localProvider = new LocalMusicProvider(gateway);
  registry.register(localProvider);

  const spotifyPremium = new SpotifyPremiumProvider(
    kvStore,
    async (url, init) => {
      const r = await fetch(url, init);
      return {
        ok: r.ok,
        status: r.status,
        headers: { get: (n) => r.headers.get(n) },
        text: () => r.text(),
      };
    },
    {
      randomBytes: (len) => {
        const buf = new Uint8Array(len);
        crypto.getRandomValues(buf);
        return buf;
      },
      sha256Base64Url: async (input) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(input)
        );
        return btoa(String.fromCharCode(...new Uint8Array(digest)))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
      },
    },
    {
      authorizeWithPkce: (authUrl) => bridge.oauthSpotifyPkce(authUrl),
    }
  );
  registry.register(spotifyPremium);
  if (!spotifyPremium.getClientId() && envDefaults.spotifyClientId) {
    spotifyPremium.setClientId(envDefaults.spotifyClientId);
  }

  const appleAdapter = new AppleMusicDesktopAdapter();
  const savedAmToken =
    kvStore.get<string>("am:devToken") || envDefaults.appleMusicDeveloperToken;
  if (savedAmToken) {
    kvStore.set("am:devToken", savedAmToken);
    void appleAdapter.configure(savedAmToken).catch(() => {});
  }
  const appleMusic = new AppleMusicProvider(appleAdapter);
  registry.register(appleMusic);

  const subsonic = new SubsonicProvider(kvStore, async (url, init) => {
    const res = await bridge.subsonicFetch(url, init?.headers, init?.timeoutMs);
    return {
      ok: res.ok,
      status: res.status,
      text: async () => res.body,
    };
  });
  registry.register(subsonic);

  const audioAdapter = new HtmlAudioAdapter();
  const spotifyAdapter = new SpotifyPlaybackAdapter(spotifyPremium);
  const queue = new QueueEngine(registry);
  queue.registerAdapter(audioAdapter);
  queue.registerAdapter(spotifyAdapter);
  queue.registerAdapter(appleAdapter);

  // Build-time gated personal-only providers (stripped from BUILD_FLAVOR=store)
  let isProviderTabVisible = (_id: SourceId): boolean => true;
  let mountPersonalSafeguard:
    | ((hostEl: HTMLElement, onToggle: (enabled: boolean) => void) => void)
    | null = null;
  if (__BUILD_FLAVOR__ === "personal") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { registerPersonalProvidersAndAdapters } = require("./adapters/personal/register-personal.js") as typeof import("./adapters/personal/register-personal.js");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sg = require("./adapters/personal/personal-safeguard.js") as typeof import("./adapters/personal/personal-safeguard.js");
    await sg.initPersonalSafeguard(bridge, kvStore);
    registerPersonalProvidersAndAdapters(bridge, registry, queue, kvStore);
    isProviderTabVisible = (id) => sg.isPersonalProviderTabVisible(id, kvStore);
    mountPersonalSafeguard = (hostEl, onToggle) =>
      sg.renderPersonalBridgeSafeguard(hostEl, kvStore, onToggle);
  }

  const host = document.getElementById("faceplate-wrap")!;
  const drawerEl = document.getElementById("drawer")!;
  const tabLibraryBtn = document.getElementById("tab-library")!;
  const tabGalleryBtn = document.getElementById("tab-gallery")!;
  const tabSkinsBtn = document.getElementById("tab-skins")!;
  const libraryViewEl = document.getElementById("library-view")!;
  const galleryViewEl = document.getElementById("gallery-view")!;
  const skinsViewEl = document.getElementById("skins-view")!;
  const flavorBadge = document.getElementById("flavor-badge")!;
  const rdmBadge = document.getElementById("rdm-badge")!;
  const setupBadge = document.getElementById("setup-badge")!;
  const helpBadge = document.getElementById("help-badge")!;
  const setupWizardEl = document.getElementById("setup-wizard")!;
  const sourceTabsEl = document.getElementById("source-tabs")!;
  const sourceActionsEl = document.getElementById("source-actions")!;
  const spNoticeEl = document.getElementById("sp-notice")!;
  const importModalEl = document.getElementById("import-modal")!;
  const safeguardHostEl = document.getElementById("personal-safeguard")!;
  const playlistListEl = document.getElementById("playlist-list")!;
  const trackListEl = document.getElementById("track-list")!;
  const searchInput = document.getElementById("search-input") as HTMLInputElement;

  const setBannerNotice = (msg: string | null) => {
    if (!msg) {
      spNoticeEl.style.display = "none";
      spNoticeEl.innerHTML = "";
      return;
    }
    spNoticeEl.style.display = "flex";
    spNoticeEl.innerHTML = `<span>${msg}</span><button class="q-btn" id="btn-dismiss-notice">Dismiss</button>`;
    document.getElementById("btn-dismiss-notice")!.onclick = () => setBannerNotice(null);
  };

  flavorBadge.textContent = `FLAVOR: ${flavor.toUpperCase()}`;

  let drawerOpen = false;
  let drawerTab: "library" | "gallery" | "skins" = "library";
  let reopenDrawerAfterWizard = false;
  let setupWizard: SetupWizardController | null = null;
  let skinsTab: SkinsTabController | null = null;
  let activeSource: SourceId | "queue" = "local";
  let playlists: UnifiedPlaylist[] = [];
  let activePlaylistId = "local:all";
  let visibleTracks: UnifiedTrack[] = [];
  const availableProviders = registry.list();

  const applyDrawerLayout = async (
    open: boolean,
    tab: "library" | "gallery" | "skins"
  ) => {
    if (open && setupWizard?.isOpen()) {
      reopenDrawerAfterWizard = false;
      await setupWizard.close();
    }
    drawerOpen = open;
    drawerTab = tab;
    drawerEl.classList.toggle("open", drawerOpen);
    tabLibraryBtn.classList.toggle("active", tab === "library");
    tabGalleryBtn.classList.toggle("active", tab === "gallery");
    tabSkinsBtn.classList.toggle("active", tab === "skins");
    libraryViewEl.classList.toggle("active", tab === "library");
    galleryViewEl.classList.toggle("active", tab === "gallery");
    skinsViewEl.classList.toggle("active", tab === "skins");
    sourceTabsEl.style.display = tab === "library" ? "flex" : "none";
    searchInput.placeholder =
      tab === "gallery"
        ? "Filter animations (name or category)..."
        : tab === "skins"
          ? "Filter skins..."
          : "Search tracks or playlists...";
    if (tab === "skins") {
      skinsTab?.render();
    }
    await bridge.setDrawerHeight(
      drawerOpen ? (tab === "library" ? 320 : 375) : 0
    );
  };

  const toggleDrawer = async (
    force?: boolean,
    preferredTab?: "library" | "gallery" | "skins"
  ) => {
    const nextTab = preferredTab ?? drawerTab;
    const nextOpen =
      force !== undefined
        ? force
        : preferredTab && drawerOpen && drawerTab !== preferredTab
          ? true
          : !drawerOpen;
    await applyDrawerLayout(nextOpen, nextTab);
  };

  const triggerRdmAction = async (turnOffOnly = false) => {
    if (turnOffOnly) {
      queue.setShuffle(false);
      widget.flash("RDM: OFF");
      return;
    }
    const snap = queue.getState();
    // If no queue is loaded yet, automatically load current view's tracks
    if (!snap.queue.length && visibleTracks.length) {
      await queue.setQueue(visibleTracks, 0);
    }
    const picked = await queue.playRandomTrack();
    const srcName = picked
      ? picked.source.replace("-premium", "").replace("-free", "").toUpperCase()
      : activeSource.toUpperCase();
    widget.flash(`RDM: ${srcName}`);
  };

  let lastShiftKey = false;
  window.addEventListener("keydown", (ev) => {
    lastShiftKey = ev.shiftKey;
  });
  window.addEventListener("keyup", (ev) => {
    lastShiftKey = ev.shiftKey;
  });

  let gallery: ClipGalleryController | null = null;

  const saveAndActivateLkdItems = async (
    items: Array<{ name: string; bytes: Uint8Array }>
  ): Promise<number> => {
    const valid: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const item of items) {
      try {
        decodeLkd(item.bytes, item.name);
        valid.push(item);
      } catch (err) {
        widget.flash(err instanceof Error ? err.message : "BAD LKD");
      }
    }
    if (!valid.length) return 0;
    const saved = await bridge.clipsSaveDropped(valid).catch(() => valid);
    const decoded = saved
      .map((s) => {
        try {
          return decodeLkd(s.bytes, s.name);
        } catch {
          return null;
        }
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);
    if (decoded.length) {
      gallery?.addCustomClips(decoded, true);
      widget.flash(`IMPORTED ${decoded.length} CLIP(S)`);
    }
    return decoded.length;
  };

  const importDroppedLkd = async (files: FileList) => {
    const lkdToSave: Array<{ name: string; bytes: Uint8Array }> = [];
    const paths: string[] = [];
    for (const f of Array.from(files)) {
      if (/\.lkd$/i.test(f.name)) {
        lkdToSave.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
        continue;
      }
      const p = bridge.getFilePath(f);
      if (p) paths.push(p);
    }
    if (lkdToSave.length) {
      await saveAndActivateLkdItems(lkdToSave);
    }
    if (paths.length) {
      await bridge.localAddPaths(paths);
      await refreshActiveSource(true);
      widget.flash(`ADDED ${paths.length} ITEM(S)`);
    }
  };

  const widget = new FaceplateWidget(host, {
    onVolumeChange: (vol) => {
      void queue.setVolume(vol);
    },
    onDragWindow: (dx, dy) => {
      bridge.moveWindow(dx, dy);
    },
    onDropFiles: (files) => {
      void importDroppedLkd(files);
    },
    onControl: (hit) => {
      switch (hit.control) {
        case "PRESET": {
          const idx = hit.data ?? 0;
          void gallery?.triggerPreset(idx);
          break;
        }
        case "RDM":
          void triggerRdmAction(lastShiftKey);
          break;
        case "NAV_CENTER":
          void queue.togglePlayPause();
          break;
        case "NAV": {
          const hasQueue = queue.getState().queue.length > 0;
          if (hit.data === NAV_RIGHT) {
            if (hasQueue) void queue.next();
            else void gallery?.cycleClip(1);
          } else if (hit.data === NAV_LEFT) {
            if (hasQueue) void queue.previous();
            else void gallery?.cycleClip(-1);
          } else if (hit.data === NAV_UP) {
            if (lastShiftKey) {
              widget.adjustFps(2);
              gallery?.syncControlsUi();
            } else {
              void gallery?.cycleClip(-1);
            }
          } else if (hit.data === NAV_DOWN) {
            if (lastShiftKey) {
              widget.adjustFps(-2);
              gallery?.syncControlsUi();
            } else {
              void gallery?.cycleClip(1);
            }
          }
          break;
        }
        case "FUNCTION":
          widget.toggleGlow();
          gallery?.syncControlsUi();
          break;
        case "EQ":
          widget.cycleGlowIntensity();
          gallery?.syncControlsUi();
          break;
        case "EQEX":
          widget.toggleScanlines();
          gallery?.syncControlsUi();
          break;
        case "DISPLAY":
          widget.cycleDisplayMode();
          gallery?.syncControlsUi();
          break;
        case "TEXT":
          widget.toggleTextLine();
          break;
        case "AUDIO":
          widget.toggleMeters();
          break;
        case "TA":
          void queue.toggleMute();
          break;
        case "ENT":
          void toggleDrawer(undefined, "library");
          break;
        case "SOURCE": {
          const ids = availableProviders.map((p) => p.id);
          const curIdx = ids.indexOf(activeSource as SourceId);
          const nextProv = availableProviders[(curIdx + 1) % availableProviders.length]!;
          switchActiveSource(nextProv.id);
          widget.flash(nextProv.displayName);
          void refreshActiveSource(false);
          break;
        }
        case "OPEN":
          void toggleDrawer(undefined, "gallery");
          break;
        case "BAND":
          if (widget.isHelpOpen()) widget.hideHelp();
          else if (drawerOpen) void toggleDrawer(false);
          else void bridge.quit();
          break;
      }
    },
  });

  let defaultPersonalSkinUrl: string | null = null;
  let savedCustomSkins: SavedCustomSkinItem[] = await bridge
    .skinsListCustom()
    .catch(() => []);
  const skinSelectEl = document.getElementById("gal-skin-select") as HTMLSelectElement | null;

  const rebuildSkinSelectOptions = () => {
    if (!skinSelectEl) return;
    skinSelectEl.innerHTML = "";
    for (const s of DESKTOP_STOCK_SKINS) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.label;
      skinSelectEl.appendChild(opt);
    }
    if (defaultPersonalSkinUrl) {
      const opt = document.createElement("option");
      opt.value = "personal";
      opt.textContent = "Personal Staged Skin";
      skinSelectEl.appendChild(opt);
    }
    for (const item of savedCustomSkins) {
      const opt = document.createElement("option");
      opt.value = `custom:${item.id}`;
      opt.textContent = item.label;
      skinSelectEl.appendChild(opt);
    }
    const importOpt = document.createElement("option");
    importOpt.value = "import";
    importOpt.textContent = "Import Custom Skin...";
    skinSelectEl.appendChild(importOpt);
  };

  const syncSkinUi = () => {
    rebuildSkinSelectOptions();
    const resolved = resolveDesktopSkin(
      kvStore,
      flavor,
      defaultPersonalSkinUrl,
      savedCustomSkins
    );
    if (skinSelectEl) {
      if (resolved.selection === "custom" && resolved.customId) {
        skinSelectEl.value = `custom:${resolved.customId}`;
      } else if (
        resolved.selection === "personal" ||
        (resolved.selection === "custom" &&
          !resolved.customId &&
          defaultPersonalSkinUrl &&
          resolved.url === defaultPersonalSkinUrl)
      ) {
        skinSelectEl.value = "personal";
      } else if (
        resolved.selection === "silver" ||
        resolved.selection === "gunmetal" ||
        resolved.selection === "svg"
      ) {
        skinSelectEl.value = resolved.selection;
      }
    }
    skinsTab?.render();
    return resolved;
  };

  const applyResolvedSkin = () => {
    const resolved = syncSkinUi();
    widget.setSkinImage(resolved.url);
    return resolved;
  };

  const refreshSavedSkins = async () => {
    savedCustomSkins = await bridge.skinsListCustom().catch(() => []);
    return savedCustomSkins;
  };

  const selectStockSkinAction = (id: DesktopBuiltInSkinId) => {
    kvStore.set(DESKTOP_SKIN_KEY, id);
    const spec = getDesktopStockSkin(id);
    syncSkinUi();
    widget.setSkinImage(spec.url);
    widget.flash(spec.label.toUpperCase());
  };

  const selectPersonalSkinAction = () => {
    if (!defaultPersonalSkinUrl) return;
    kvStore.set(DESKTOP_SKIN_KEY, "personal");
    syncSkinUi();
    widget.setSkinImage(defaultPersonalSkinUrl);
    widget.flash("PERSONAL SKIN");
  };

  const selectCustomSkinById = (id: string) => {
    const target = savedCustomSkins.find((item) => item.id === id);
    if (!target) return;
    kvStore.set(DESKTOP_SKIN_KEY, "custom");
    kvStore.set(DESKTOP_CUSTOM_SKIN_ID_KEY, target.id);
    syncSkinUi();
    widget.setSkinImage(target.dataUrl);
    widget.flash(target.label.toUpperCase());
  };

  // Apply stock/saved skin immediately on startup so store builds launch with 2000s Silver Chrome.
  applyResolvedSkin();

  gallery = new ClipGalleryController(widget, kvStore, {
    categoriesEl: document.getElementById("gallery-categories")!,
    presetsEl: document.getElementById("gallery-presets")!,
    gridEl: document.getElementById("gallery-grid")!,
    fpsInput: document.getElementById("gallery-fps") as HTMLInputElement,
    fpsVal: document.getElementById("gallery-fps-val")!,
    glowBtn: document.getElementById("gal-glow") as HTMLButtonElement,
    scanBtn: document.getElementById("gal-scan") as HTMLButtonElement,
    dispBtn: document.getElementById("gal-disp") as HTMLButtonElement,
  });

  // Wire Gallery & Drawer bar controls
  tabLibraryBtn.onclick = () => void toggleDrawer(true, "library");
  tabGalleryBtn.onclick = () => void toggleDrawer(true, "gallery");
  tabSkinsBtn.onclick = () => void toggleDrawer(true, "skins");
  helpBadge.onclick = () => widget.toggleHelp();

  document.getElementById("gallery-fps")!.addEventListener("input", (ev) => {
    const val = Number((ev.target as HTMLInputElement).value);
    widget.setFps(val);
    gallery?.syncControlsUi();
  });
  document.getElementById("gal-glow")!.onclick = () => {
    widget.toggleGlow();
    gallery?.syncControlsUi();
  };
  document.getElementById("gal-scan")!.onclick = () => {
    widget.toggleScanlines();
    gallery?.syncControlsUi();
  };
  document.getElementById("gal-disp")!.onclick = () => {
    widget.cycleDisplayMode();
    gallery?.syncControlsUi();
  };

  const importClipFilesAction = async (): Promise<number> => {
    const items = await bridge.clipsPickFiles();
    if (!items.length) return 0;
    const decoded = items
      .map((s) => {
        try {
          return decodeLkd(s.bytes, s.name);
        } catch {
          return null;
        }
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);
    if (decoded.length) {
      gallery?.addCustomClips(decoded, true);
      widget.flash(`IMPORTED ${decoded.length} CLIP(S)`);
    }
    return decoded.length;
  };
  const importClipFolderAction = async (): Promise<number> => {
    const items = await bridge.clipsPickFolder();
    if (!items.length) return 0;
    const decoded = items
      .map((s) => {
        try {
          return decodeLkd(s.bytes, s.name);
        } catch {
          return null;
        }
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);
    if (decoded.length) {
      gallery?.addCustomClips(decoded, true);
      widget.flash(`FOLDER: ${decoded.length} CLIP(S)`);
    }
    return decoded.length;
  };
  const importCustomSkinAction = async () => {
    try {
      const res = await bridge.skinsImport();
      if (!res) {
        syncSkinUi();
        return;
      }
      if (res.clips.length) {
        const decoded = res.clips
          .map((s) => {
            try {
              return decodeLkd(s.bytes, s.name);
            } catch {
              return null;
            }
          })
          .filter((c): c is NonNullable<typeof c> => c !== null);
        if (decoded.length) {
          gallery?.addCustomClips(decoded, true);
        }
      }
      await refreshSavedSkins();
      if (res.skin) {
        kvStore.set(DESKTOP_SKIN_KEY, "custom");
        kvStore.set(DESKTOP_CUSTOM_SKIN_ID_KEY, res.skin.id);
        syncSkinUi();
        widget.setSkinImage(res.skin.dataUrl);
        widget.flash(res.skin.label.toUpperCase());
      } else {
        syncSkinUi();
        widget.flash(`IMPORTED ${res.clips.length} CLIP(S)`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to import skin";
      widget.flash(msg.slice(0, 32).toUpperCase());
      syncSkinUi();
    }
  };

  const removeCustomSkinAction = async (id: string) => {
    const res = await bridge.skinsDeleteCustom(id).catch(() => ({
      deleted: false,
      nextSelection: null,
    }));
    if (!res.deleted) return;
    await refreshSavedSkins();
    if (res.nextSelection) {
      kvStore.set(DESKTOP_SKIN_KEY, res.nextSelection);
      kvStore.del(DESKTOP_CUSTOM_SKIN_ID_KEY);
    }
    const resolved = applyResolvedSkin();
    widget.flash(resolved.label.toUpperCase());
  };

  const resetToDefaultSkinAction = () => {
    kvStore.set(DESKTOP_SKIN_KEY, DEFAULT_DESKTOP_STORE_SKIN);
    const resolved = applyResolvedSkin();
    widget.flash(resolved.label.toUpperCase());
  };

  skinsTab = new SkinsTabController({
    statusEl: document.getElementById("skins-active-badge")!,
    gridEl: document.getElementById("skins-grid")!,
    importBtn: document.getElementById("skins-import-btn") as HTMLButtonElement,
    resetBtn: document.getElementById("skins-reset-btn") as HTMLButtonElement,
    getResolvedSkin: () =>
      resolveDesktopSkin(kvStore, flavor, defaultPersonalSkinUrl, savedCustomSkins),
    getCustomSkins: () => savedCustomSkins,
    getPersonalSkinUrl: () => defaultPersonalSkinUrl,
    onSelectStock: (id) => selectStockSkinAction(id),
    onSelectPersonal: () => selectPersonalSkinAction(),
    onSelectCustom: (id) => selectCustomSkinById(id),
    onImportCustom: () => importCustomSkinAction(),
    onRemoveCustom: (id) => removeCustomSkinAction(id),
    onResetDefault: () => resetToDefaultSkinAction(),
  });
  skinsTab.render();

  if (skinSelectEl) {
    skinSelectEl.onchange = () => {
      const value = skinSelectEl.value;
      if (value === "import") {
        void importCustomSkinAction();
        return;
      }
      if (value === "personal") {
        selectPersonalSkinAction();
        return;
      }
      if (value.startsWith("custom:")) {
        selectCustomSkinById(value.slice("custom:".length));
        return;
      }
      selectStockSkinAction(value as DesktopBuiltInSkinId);
    };
  }

  document.getElementById("gal-import-files")!.onclick = () => void importClipFilesAction();
  document.getElementById("gal-import-folder")!.onclick = () => void importClipFolderAction();
  document.getElementById("gal-skin")!.onclick = () => void toggleDrawer(true, "skins");
  document.getElementById("gal-skin-reset")!.onclick = () => resetToDefaultSkinAction();
  document.getElementById("gal-pioneer-guide")!.onclick = () => {
    void setupWizard?.open(3);
  };

  const clipSlots: GalleryClipSlot[] = [];

  if (__BUILD_FLAVOR__ === "personal") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadPersonalStagedAssets } = require("./adapters/personal/personal-assets.js") as typeof import("./adapters/personal/personal-assets.js");
    const staged = await loadPersonalStagedAssets(bridge);
    if (staged) {
      defaultPersonalSkinUrl = staged.skinDataUrl;
      for (let i = 0; i < staged.clipFiles.length; i++) {
        const fname = staged.clipFiles[i]!;
        let initialClip = null;
        if (i === 0) {
          const bytes = await staged.readClipBytes(fname).catch(() => null);
          if (bytes) {
            try {
              initialClip = decodeLkd(bytes, fname);
            } catch {
              initialClip = null;
            }
          }
        }
        clipSlots.push({
          name: fname,
          title: prettyClipName(fname),
          category: clipCategoryOf(fname),
          clip: initialClip,
          loader: () => staged.readClipBytes(fname),
        });
      }
    }
  }

  if (!clipSlots.length) {
    for (const c of loadBuiltinClips()) {
      clipSlots.push(createSlotFromClip(c));
    }
  }

  // Load persisted custom user .lkd clips (deduplicating against already-loaded personal clips)
  const normClipKey = (s: string) => s.toLowerCase().replace(/\.lkd$/i, "");
  const existingClipKeys = new Set(clipSlots.map((s) => normClipKey(s.name)));
  const savedCustom = await bridge.clipsListCustom().catch(() => []);
  for (const item of savedCustom) {
    const itemKey = normClipKey(item.name);
    if (existingClipKeys.has(itemKey)) continue;
    try {
      const c = decodeLkd(item.bytes, item.name);
      const decodedKey = normClipKey(c.name);
      if (existingClipKeys.has(decodedKey)) continue;
      existingClipKeys.add(decodedKey);
      clipSlots.push({
        name: c.name,
        title: prettyClipName(c.name),
        category: clipCategoryOf(c.name),
        clip: c,
      });
    } catch {
      // skip invalid file
    }
  }

  applyResolvedSkin();

  gallery.initSlots(clipSlots);
  widget.start();

  bridge.onSdkDiagnostic((line) => {
    const diagnostic = classifySdkDiagnostic(line);
    if (diagnostic) setBannerNotice(diagnostic.message);
  });

  bridge.onMenuAction((action) => {
    if (action === "open-gallery") void toggleDrawer(true, "gallery");
    else if (action === "open-library") void toggleDrawer(true, "library");
    else if (action === "open-skins") void toggleDrawer(true, "skins");
    else if (action === "import-skin") void importCustomSkinAction();
    else if (action === "open-setup-wizard") void setupWizard?.open(1);
    else if (action === "open-pioneer-guide") void setupWizard?.open(3);
    else if (action === "toggle-glow") {
      widget.toggleGlow();
      gallery?.syncControlsUi();
    } else if (action === "import-clips") void importClipFilesAction();
    else if (action === "skin-silver") selectStockSkinAction("silver");
    else if (action === "skin-gunmetal") selectStockSkinAction("gunmetal");
    else if (action === "skin-svg") selectStockSkinAction("svg");
    else if (action === "skin-personal") selectPersonalSkinAction();
    else if (action.startsWith("skin-custom:")) {
      selectCustomSkinById(action.slice("skin-custom:".length));
    } else if (action === "pick-skin") void importCustomSkinAction();
    else if (action === "toggle-help") widget.toggleHelp();
  });

  setInterval(() => {
    widget.updateHud({ meterLevels: audioAdapter.readLevels() });
  }, 55);

  const renderSourceTabs = () => {
    const visibleProvs = availableProviders.filter((p) => isProviderTabVisible(p.id));
    if (activeSource !== "queue" && !isProviderTabVisible(activeSource)) {
      activeSource = "local";
      sourceRefresh.resetForSourceSwitch();
    }
    const tabs: Array<{ id: SourceId | "queue"; label: string }> = [
      ...visibleProvs.map((p) => ({ id: p.id, label: p.displayName })),
      { id: "queue", label: `Mixed Queue (${queue.getState().queue.length})` },
    ];
    sourceTabsEl.innerHTML = tabs
      .map(
        (t) =>
          `<button class="btn ${activeSource === t.id ? "active" : ""}" data-src="${t.id}">${t.label}</button>`
      )
      .join("");
    sourceTabsEl.querySelectorAll<HTMLElement>("[data-src]").forEach((btn) => {
      btn.onclick = () => {
        switchActiveSource(btn.dataset.src as SourceId | "queue");
        setBannerNotice(null);
        void refreshActiveSource(false);
      };
    });
  };

  if (mountPersonalSafeguard) {
    mountPersonalSafeguard(safeguardHostEl, () => {
      void refreshActiveSource(false);
    });
  }

  const runAurralPlaylistMatchImport = async (
    playlistName: string,
    inputTracks: PlaylistTrackInput[]
  ) => {
    const localSnap = await localProvider.refresh(false);
    const report = matchTracksToLocalLibrary(
      playlistName,
      inputTracks,
      localSnap.tracks
    );
    if (report.matched.length > 0) {
      await bridge.localSaveImportedPlaylist({
        name: `${playlistName} (Local)`,
        trackIds: report.matched.map((m) => m.local.id),
        matchedCount: report.matched.length,
        missingCount: report.missing.length,
      });
      await localProvider.refresh(false);
    }

    const playOfflineTracks = async (shuffled: boolean) => {
      const snap = await localProvider.refresh(false);
      const idSet = new Set(report.matched.map((m) => m.local.id));
      const matchedRecs = snap.tracks.filter((tr) => idSet.has(tr.id));
      if (!matchedRecs.length) return;
      switchActiveSource("local");
      await refreshActiveSource(false);
      const tracks = matchedRecs.map((tr) => ({
        id: `file:${tr.id}`,
        source: "local" as const,
        title: tr.title,
        artists: tr.artist ? [tr.artist] : ["Unknown Artist"],
        album: tr.album || "Unknown Album",
        durationMs: tr.durationMs,
        playable: tr.playable && !tr.drmProtected,
        playbackRef: { localId: tr.id, streamUrl: tr.streamUrl },
      }));
      await queue.setQueue(tracks, 0);
      if (shuffled) {
        await queue.playRandomTrack();
      }
      widget.flash(`OFFLINE: ${matchedRecs.length} TRACKS`);
    };

    importModalEl.style.display = "flex";
    importModalEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong style="color:#12e0ff;">Aurral-Style Local Import: "${report.playlistName}" — ${report.matched.length}/${report.total} matched</strong>
        <div style="display:flex;gap:6px;">
          ${report.matched.length ? `<button class="btn active" id="imp-play-now">Play Offline Now</button><button class="btn" id="imp-rdm-now">RDM Shuffle Offline</button>` : ""}
          <button class="btn" id="imp-close">Close</button>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:11px;">
        <div>
          <div style="color:#6ad8f0;margin-bottom:4px;">Matched Offline (${report.matched.length})</div>
          <div style="max-height:110px;overflow-y:auto;background:#070b10;padding:4px 6px;border-radius:5px;">
            ${report.matched.length ? report.matched.map((m) => `<div>✓ ${m.local.artist} — ${m.local.title}</div>`).join("") : `<div style="color:#738899;">No local matches found.</div>`}
          </div>
        </div>
        <div>
          <div style="color:#e5a976;margin-bottom:4px;">Missing from Local Library (${report.missing.length})</div>
          <div style="max-height:110px;overflow-y:auto;background:#070b10;padding:4px 6px;border-radius:5px;">
            ${report.missing.length ? report.missing.map((m) => `<div>✗ ${m.source.artists.join(", ") || "Unknown"} — ${m.source.title} <span style="color:#7c93a6;">(${m.reason})</span></div>`).join("") : `<div style="color:#738899;">All tracks matched!</div>`}
          </div>
        </div>
      </div>
    `;
    document.getElementById("imp-close")!.onclick = () => {
      importModalEl.style.display = "none";
    };
    document.getElementById("imp-play-now")?.addEventListener("click", () => {
      void playOfflineTracks(false);
    });
    document.getElementById("imp-rdm-now")?.addEventListener("click", () => {
      void playOfflineTracks(true);
    });
  };

  const openManualMetadataImportModal = () => {
    importModalEl.style.display = "flex";
    importModalEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong style="color:#12e0ff;">Aurral-Style Playlist Import (Spotify URL or CSV / Artist - Title)</strong>
        <button class="btn" id="imp-manual-close">Close</button>
      </div>
      <div style="display:flex;gap:6px;align-items:center;">
        <input class="search" id="imp-manual-name" placeholder="Local playlist name (e.g. Roadtrip Mix)" value="Imported Mix" />
        <button class="btn active" id="imp-manual-run">Match Against Local Library</button>
      </div>
      <textarea class="import-textarea" id="imp-manual-text" placeholder="Paste https://open.spotify.com/playlist/... OR Exportify CSV OR 'Artist - Title' lines..."></textarea>
    `;
    document.getElementById("imp-manual-close")!.onclick = () => {
      importModalEl.style.display = "none";
    };
    document.getElementById("imp-manual-run")!.onclick = async () => {
      const nameInput = (document.getElementById("imp-manual-name") as HTMLInputElement).value.trim() || "Imported Mix";
      const raw = (document.getElementById("imp-manual-text") as HTMLTextAreaElement).value;
      const parsed = parsePlaylistMetadataInput(raw);
      if (parsed.kind === "spotify-playlist-id") {
        const auth = await spotifyPremium.getAuthState();
        if (!auth.connected) {
          setBannerNotice("Sign in to Spotify (Premium) PKCE first to resolve Spotify playlist URL metadata.");
          return;
        }
        widget.flash("FETCHING SPOTIFY METADATA...");
        const meta = await spotifyPremium.getPlaylistMeta(parsed.playlistId).catch(() => ({
          id: parsed.playlistId,
          name: nameInput,
        }));
        const tracks = await spotifyPremium.getAllPlaylistTracks(parsed.playlistId);
        await runAurralPlaylistMatchImport(meta.name || nameInput, tracks);
      } else {
        if (!parsed.tracks.length) {
          setBannerNotice("Paste at least one Spotify URL, CSV row, or 'Artist - Title' line.");
          return;
        }
        await runAurralPlaylistMatchImport(nameInput, parsed.tracks);
      }
    };
  };

  let cachedConnectDevices: Array<{ id: string; name: string; type: string; is_active: boolean }> = [];

  const readSubsonicForm = (): SubsonicFormValues => {
    const value = (id: string): string =>
      (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)
        ?.value ?? "";
    return {
      serverUrl: value("ss-url"),
      localUrl: value("ss-local"),
      authMode: (value("ss-mode") || "password") as SubsonicFormAuthMode,
      username: value("ss-user"),
      password: value("ss-pass"),
      apiKey: value("ss-key"),
      bitrateKbps: value("ss-bitrate"),
    };
  };

  const renderSubsonicPanel = async (isCancelled: () => boolean = () => false) => {
    const config = subsonic.getServerConfig();
    const auth = await subsonic.getAuthState();
    if (isCancelled()) return;
    const mode: SubsonicFormAuthMode =
      config?.authMode === "apiKey" ? "apiKey" : "password";
    const bitrate = config?.bitrateKbps ? String(config.bitrateKbps) : "";
    const statusLabel = escapeHtmlAttr(subsonicStatusLabel(auth));

    sourceActionsEl.innerHTML = `
      <div class="ss-panel">
        <div class="ss-row">
          <input class="search" style="min-width:230px" id="ss-url" placeholder="Server URL (https://music.example.com)" value="${escapeHtmlAttr(config?.serverUrl ?? "")}" />
          <input class="search" style="min-width:200px" id="ss-local" placeholder="Optional LAN URL (http://192.168.1.10:4533)" value="${escapeHtmlAttr(config?.localUrl ?? "")}" />
          <select class="btn" id="ss-bitrate" title="Stream quality">
            <option value="" ${bitrate === "" ? "selected" : ""}>Lossless / Original</option>
            <option value="320" ${bitrate === "320" ? "selected" : ""}>320 kbps MP3</option>
            <option value="192" ${bitrate === "192" ? "selected" : ""}>192 kbps MP3</option>
            <option value="128" ${bitrate === "128" ? "selected" : ""}>128 kbps MP3</option>
          </select>
        </div>
        <div class="ss-row">
          <select class="btn" id="ss-mode" title="Authentication method">
            <option value="password" ${mode === "password" ? "selected" : ""}>Username + Password</option>
            <option value="apiKey" ${mode === "apiKey" ? "selected" : ""}>OpenSubsonic API Key</option>
          </select>
          <input class="search" style="max-width:150px" id="ss-user" placeholder="Username" value="${escapeHtmlAttr(config?.username ?? "")}" />
          <input class="search" style="max-width:170px" type="password" id="ss-pass" placeholder="Password" value="${escapeHtmlAttr(config?.password ?? "")}" />
          <input class="search" style="max-width:220px" id="ss-key" placeholder="API Key" value="${escapeHtmlAttr(config?.apiKey ?? "")}" />
        </div>
        <div class="ss-row">
          <button class="btn active" id="ss-test">Test Connection</button>
          <button class="btn" id="ss-save">Save</button>
          <button class="btn" id="ss-disconnect">Disconnect</button>
          <span class="badge ${auth.connected ? "on" : ""}">${statusLabel}</span>
        </div>
      </div>
    `;

    const modeSelect = document.getElementById("ss-mode") as HTMLSelectElement;
    const syncMode = () => {
      const keyMode = modeSelect.value === "apiKey";
      (document.getElementById("ss-user") as HTMLElement).style.display = keyMode ? "none" : "";
      (document.getElementById("ss-pass") as HTMLElement).style.display = keyMode ? "none" : "";
      (document.getElementById("ss-key") as HTMLElement).style.display = keyMode ? "" : "none";
    };
    modeSelect.onchange = syncMode;
    syncMode();

    document.getElementById("ss-test")!.onclick = async () => {
      try {
        const candidate = buildSubsonicConfigFromForm(readSubsonicForm());
        widget.flash("TESTING SERVER...");
        const result = await subsonic.testConnection(candidate);
        setBannerNotice(result.message);
        widget.flash(result.ok ? "SERVER OK" : "SERVER FAILED", 2600);
      } catch (err) {
        setBannerNotice(err instanceof Error ? err.message : "Invalid server settings");
      }
    };

    document.getElementById("ss-save")!.onclick = async () => {
      try {
        const candidate = buildSubsonicConfigFromForm(readSubsonicForm());
        widget.flash("CONNECTING SERVER...");
        await subsonic.signIn(candidate);
        setBannerNotice(null);
        widget.flash("SERVER CONNECTED");
        await refreshActiveSource(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Server connection failed";
        setBannerNotice(msg);
        widget.flash(msg, 2800);
      }
    };

    document.getElementById("ss-disconnect")!.onclick = async () => {
      await subsonic.signOut();
      playlists = [];
      activePlaylistId = "";
      visibleTracks = [];
      setBannerNotice(null);
      widget.flash("SERVER DISCONNECTED");
      await refreshActiveSource(false);
    };
  };

  const renderSourceActions = async (
    prov: MusicSourceProvider | undefined,
    targetSource: SourceId | "queue" = activeSource,
    isCancelled: () => boolean = () => false
  ) => {
    if (isCancelled()) return;
    if (targetSource === "queue") {
      sourceActionsEl.innerHTML = `<button class="btn" id="act-rdm-jump">Jump Random (RDM)</button><button class="btn" id="act-clear-q">Clear Queue</button>`;
      document.getElementById("act-rdm-jump")!.onclick = () => void triggerRdmAction(false);
      document.getElementById("act-clear-q")!.onclick = () => void queue.setQueue([], 0);
      return;
    }

    if (targetSource === "subsonic") {
      await renderSubsonicPanel(isCancelled);
      return;
    }

    if (targetSource === "local") {
      sourceActionsEl.innerHTML = `
        <button class="btn" id="btn-folder">+ Add Folder</button>
        <button class="btn" id="btn-files">+ Open Files</button>
        <button class="btn" id="btn-itunes">Auto-Detect iTunes</button>
        <button class="btn" id="btn-itunes-xml">Import iTunes XML</button>
        <button class="btn" id="btn-local-csv">Import URL / CSV</button>
        <button class="btn" id="btn-rescan">Rescan</button>
      `;
      document.getElementById("btn-folder")!.onclick = async () => {
        await bridge.localPickFolder();
        await refreshActiveSource(true);
      };
      document.getElementById("btn-files")!.onclick = async () => {
        await bridge.localPickFiles();
        await refreshActiveSource(true);
      };
      document.getElementById("btn-itunes")!.onclick = async () => {
        const res = await localProvider.detectAndImportItunes();
        if (res && (res.importedDirs.length || res.importedXmls.length)) {
          widget.flash(`ITUNES: ${res.importedDirs.length} DIR / ${res.importedXmls.length} XML`);
        } else {
          widget.flash("NO ITUNES FOLDER FOUND");
        }
        await refreshActiveSource(false);
      };
      document.getElementById("btn-itunes-xml")!.onclick = async () => {
        await bridge.localPickItunesXml();
        await refreshActiveSource(true);
      };
      document.getElementById("btn-local-csv")!.onclick = () => openManualMetadataImportModal();
      document.getElementById("btn-rescan")!.onclick = async () => {
        await refreshActiveSource(true);
        widget.flash("RESCANNED");
      };
      return;
    }

    if (!prov) {
      sourceActionsEl.innerHTML = "";
      return;
    }

    const auth = await prov.getAuthState();
    if (isCancelled()) return;
    const statusLabel = auth.connected
      ? `Connected: ${auth.accountName ?? prov.displayName}`
      : auth.note ?? "Not connected";
    const widevineOk = prov.id === "spotify-premium" ? await spotifyAdapter.hasWidevineSupport() : true;
    if (isCancelled()) return;

    sourceActionsEl.innerHTML = `
      <span class="badge ${auth.connected ? "on" : ""}">${statusLabel}</span>
      ${
        prov.id === "spotify-premium"
          ? `<input class="search" style="max-width:205px" id="sp-cid" placeholder="Spotify Client ID (BYOCID)" value="${spotifyPremium.getClientId()}">
             <button class="btn" id="btn-sp-save-cid" title="Save Client ID locally">Save ID</button>
             <span class="badge" title="Add this exact URI in developer.spotify.com/dashboard">${envDefaults.spotifyRedirectUri}</span>
             ${
               auth.connected
                 ? `<span class="badge">${widevineOk ? "Built-in Audio (Widevine)" : "Connect Mode (No Widevine)"}</span>
                    <select class="btn" id="sel-sp-device" title="Target Playback Device">
                      <option value="">${widevineOk ? "Carozerra Built-in (Widevine)" : "Auto Connect Device"}</option>
                      ${cachedConnectDevices
                        .map(
                          (d) =>
                            `<option value="${d.id}" ${spotifyAdapter.getSelectedConnectDeviceId() === d.id ? "selected" : ""}>${d.name} (${d.type})${d.is_active ? " *" : ""}</option>`
                        )
                        .join("")}
                    </select>
                    <button class="btn" id="btn-sp-devices">Refresh Devices</button>
                    <button class="btn" id="btn-sp-import-pl">Import to Local</button>
                    <button class="btn" id="btn-sp-import-url">Import URL / CSV</button>`
                 : ""
             }`
          : prov.id === "apple-music"
            ? `<input class="search" style="max-width:220px" id="am-tok" placeholder="Apple Developer Token" value="${kvStore.get<string>("am:devToken") ?? ""}">`
            : ""
      }
      <button class="btn" id="btn-prov-auth">${auth.connected ? "Reconnect" : "Sign In"}</button>
      ${auth.connected ? `<button class="btn" id="btn-prov-out">Sign Out</button>` : ""}
    `;

    document.getElementById("btn-sp-save-cid")?.addEventListener("click", () => {
      const cid = (document.getElementById("sp-cid") as HTMLInputElement).value.trim();
      spotifyPremium.setClientId(cid);
      widget.flash(cid ? "CLIENT ID SAVED" : "CLIENT ID CLEARED");
      void refreshActiveSource(false);
    });

    document.getElementById("btn-prov-auth")!.onclick = async () => {
      try {
        if (prov.id === "spotify-premium") {
          const cid = (document.getElementById("sp-cid") as HTMLInputElement).value.trim();
          await prov.signIn({ clientId: cid });
          setBannerNotice(null);
        } else if (prov.id === "apple-music") {
          const tok = (document.getElementById("am-tok") as HTMLInputElement).value.trim();
          if (tok) kvStore.set("am:devToken", tok);
          await prov.signIn({ clientId: tok });
        } else {
          await prov.signIn();
        }
        await refreshActiveSource(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "AUTH FAILED";
        setBannerNotice(msg);
        widget.flash(msg, 2500);
      }
    };

    document.getElementById("btn-prov-out")?.addEventListener("click", async () => {
      await prov.signOut();
      cachedConnectDevices = [];
      setBannerNotice(null);
      await refreshActiveSource(false);
    });

    const devSelect = document.getElementById("sel-sp-device") as HTMLSelectElement | null;
    if (devSelect) {
      devSelect.onchange = () => {
        spotifyAdapter.setConnectDeviceId(devSelect.value || null);
        const label = devSelect.selectedOptions[0]?.textContent || "Auto";
        widget.flash(`DEVICE: ${label}`);
      };
    }

    const loadDevices = async (silentOnFound = false) => {
      try {
        const devs = await spotifyPremium.listConnectDevices();
        cachedConnectDevices = devs;
        if (!devs.length && !widevineOk) {
          setBannerNotice("Open Spotify on your PC or phone and play/pause a track to wake a Connect device.");
          widget.flash("WAKE SPOTIFY DEVICE", 2200);
        } else {
          setBannerNotice(null);
          if (!widevineOk && devs[0] && !spotifyAdapter.getSelectedConnectDeviceId()) {
            const active = devs.find((d) => d.is_active) ?? devs[0]!;
            spotifyAdapter.setConnectDeviceId(active.id);
            if (!silentOnFound) widget.flash(`CONNECT: ${active.name}`);
          } else if (!silentOnFound) {
            widget.flash("DEVICE LIST UPDATED");
          }
        }
        const sel = document.getElementById("sel-sp-device") as HTMLSelectElement | null;
        if (sel) {
          sel.innerHTML =
            `<option value="">${widevineOk ? "Carozerra Built-in (Widevine)" : "Auto Connect Device"}</option>` +
            devs
              .map(
                (d) =>
                  `<option value="${d.id}" ${spotifyAdapter.getSelectedConnectDeviceId() === d.id ? "selected" : ""}>${d.name} (${d.type})${d.is_active ? " *" : ""}</option>`
              )
              .join("");
        }
      } catch (err) {
        setBannerNotice(err instanceof Error ? err.message : "Connect device lookup failed");
      }
    };

    document.getElementById("btn-sp-devices")?.addEventListener("click", () => {
      void loadDevices(false);
    });
    if (prov.id === "spotify-premium" && auth.connected && !widevineOk && !cachedConnectDevices.length) {
      void loadDevices(true);
    }

    document.getElementById("btn-sp-import-pl")?.addEventListener("click", async () => {
      if (!activePlaylistId) {
        setBannerNotice("Select a Spotify playlist on the left first.");
        return;
      }
      const selectedPl = playlists.find((p) => p.id === activePlaylistId);
      const plName = selectedPl?.name || "Spotify Playlist";
      widget.flash(`MATCHING: ${plName}`);
      try {
        const tracks = await spotifyPremium.getAllPlaylistTracks(activePlaylistId);
        await runAurralPlaylistMatchImport(plName, tracks);
      } catch (err) {
        setBannerNotice(err instanceof Error ? err.message : "Playlist import failed");
      }
    });

    document.getElementById("btn-sp-import-url")?.addEventListener("click", () => {
      openManualMetadataImportModal();
    });
  };

  const renderDrawerLists = () => {
    if (activeSource === "queue") {
      playlistListEl.innerHTML = `<div class="row sel"><span>Active Mixed Queue</span><span class="row-sub">${visibleTracks.length}</span></div>`;
    } else {
      playlistListEl.innerHTML = playlists.length
        ? playlists
            .map(
              (pl) => `
            <div class="row ${pl.id === activePlaylistId ? "sel" : ""}" data-pl="${pl.id}">
              <span>${pl.name}</span>
              <span class="row-sub">${pl.trackCount}</span>
            </div>`
            )
            .join("")
        : `<div class="empty">No playlists</div>`;
    }

    const currentId = queue.getState().currentTrack?.id;
    trackListEl.innerHTML = visibleTracks.length
      ? visibleTracks
          .map(
            (t, idx) => `
          <div class="row ${t.id === currentId ? "sel" : ""} ${!t.playable ? "drm" : ""}" data-idx="${idx}">
            <div style="min-width:0;flex:1;">
              <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${t.title}${!t.playable ? " [DRM]" : ""}</div>
              <div class="row-sub">${t.artists.join(", ")} · ${t.album || t.source}</div>
            </div>
            <button class="q-btn" data-add-q="${idx}" title="Append to mixed queue">+Q</button>
            <span class="row-sub">${formatTime(t.durationMs)}</span>
          </div>`
          )
          .join("")
      : `<div class="empty">${
          activeSource === "subsonic"
            ? "Search by title, artist, or album to browse this server."
            : "No tracks loaded for this source yet."
        }</div>`;

    playlistListEl.querySelectorAll<HTMLElement>("[data-pl]").forEach((el) => {
      el.onclick = () => {
        activePlaylistId = el.dataset.pl!;
        void loadActivePlaylistTracks(activeSource, activePlaylistId);
      };
    });

    trackListEl.querySelectorAll<HTMLElement>("[data-add-q]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const t = visibleTracks[Number(btn.dataset.addQ)];
        if (!t) return;
        const cur = queue.getState();
        if (!cur.queue.length) {
          void queue.setQueue([t], 0);
        } else {
          void queue.setQueue([...cur.queue, t], Math.max(0, cur.currentIndex));
          widget.flash(`QUEUED: ${t.title}`);
        }
      };
    });

    trackListEl.querySelectorAll<HTMLElement>("[data-idx]").forEach((el) => {
      el.onclick = () => {
        const idx = Number(el.dataset.idx);
        void queue.setQueue(visibleTracks, idx);
      };
    });
  };

  const sourceRefresh = new SourceRefreshController<SourceId | "queue">({
    getActiveSource: () => activeSource,
    getProvider: (source) =>
      source === "queue" ? undefined : registry.get(source),
    getSearchQuery: () => searchInput.value.trim(),
    getQueueTracks: () => queue.getState().queue.slice(),
    getState: (): SourceRefreshState => ({
      playlists,
      activePlaylistId,
      visibleTracks,
    }),
    applyState: (patch) => {
      if (patch.playlists !== undefined) playlists = patch.playlists;
      if (patch.activePlaylistId !== undefined) activePlaylistId = patch.activePlaylistId;
      if (patch.visibleTracks !== undefined) visibleTracks = patch.visibleTracks;
    },
    setBannerNotice: (msg) => setBannerNotice(msg),
    renderSourceTabs: () => renderSourceTabs(),
    renderSourceActions: (prov, targetSource, isCancelled) =>
      renderSourceActions(prov, targetSource, isCancelled),
    renderDrawerLists: () => renderDrawerLists(),
    updateDrawerHeight: (source) => {
      if (drawerOpen && drawerTab === "library") {
        void bridge.setDrawerHeight(source === "subsonic" ? 400 : 320);
      }
    },
    rescanLocal: async () => {
      await localProvider.refresh(true);
    },
  });

  const switchActiveSource = (nextSource: SourceId | "queue") => {
    activeSource = nextSource;
    sourceRefresh.resetForSourceSwitch();
    renderSourceTabs();
  };

  const loadActivePlaylistTracks = (
    targetSource: SourceId | "queue" = activeSource,
    targetPlaylistId: string = activePlaylistId,
    seq?: number
  ) => sourceRefresh.loadActivePlaylistTracks(targetSource, targetPlaylistId, seq);

  const refreshActiveSource = async (rescanLocal = false) => {
    if (activeSource !== "queue" && !isProviderTabVisible(activeSource)) {
      activeSource = "local";
      sourceRefresh.resetForSourceSwitch();
    }
    await sourceRefresh.refreshActiveSource(rescanLocal);
  };

  rdmBadge.onclick = () => {
    const on = queue.toggleShuffle();
    widget.flash(on ? "RDM: ON" : "RDM: OFF");
  };

  let nowPlayingSubsonicId: string | null = null;
  const scrobbledSubsonicIds = new Set<string>();

  queue.subscribe((snap) => {
    const t = snap.currentTrack;

    if (t?.source === "subsonic") {
      if (nowPlayingSubsonicId !== t.id) {
        nowPlayingSubsonicId = t.id;
        void subsonic.scrobble(t, false).catch(() => {});
      } else if (
        !scrobbledSubsonicIds.has(t.id) &&
        snap.durationMs > 0 &&
        snap.positionMs >= snap.durationMs / 2
      ) {
        scrobbledSubsonicIds.add(t.id);
        void subsonic.scrobble(t, true).catch(() => {});
      }
    }

    const ticker = t
      ? `${t.artists.join(", ")} - ${t.title} (${formatTime(snap.positionMs)}/${formatTime(snap.durationMs)})`
      : "";

    widget.setVolume(snap.volume);
    widget.setShuffleActive(snap.shuffle);
    rdmBadge.textContent = snap.shuffle ? "RDM: ON" : "RDM: OFF";
    rdmBadge.classList.toggle("on", snap.shuffle);

    widget.updateHud({
      scrollText: ticker,
      sourceLabel: t ? t.source.replace("-premium", "").replace("-free", "").toUpperCase() : "LOCAL",
      indicators: {
        eqEx: true,
        rdm: snap.shuffle,
        muted: snap.muted,
        paused: snap.status === "paused",
      },
    });
    if (snap.notice) widget.flash(snap.notice, 2200);
    if (snap.error) {
      setBannerNotice(snap.error);
      widget.flash(snap.error, 2500);
    }
    if (activeSource === "queue") {
      visibleTracks = snap.queue.slice();
    }
    renderSourceTabs();
    renderDrawerLists();

    if ("mediaSession" in navigator && t) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artists.join(", "),
        album: t.album,
      });
      navigator.mediaSession.playbackState =
        snap.status === "playing" ? "playing" : "paused";
    }
  });

  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("play", () => void queue.togglePlayPause());
    navigator.mediaSession.setActionHandler("pause", () => void queue.togglePlayPause());
    navigator.mediaSession.setActionHandler("nexttrack", () => void queue.next());
    navigator.mediaSession.setActionHandler("previoustrack", () => void queue.previous());
  }

  searchInput.addEventListener("input", () => {
    if (drawerTab === "gallery") {
      gallery?.setSearchQuery(searchInput.value);
    } else if (drawerTab === "skins") {
      skinsTab?.setSearchQuery(searchInput.value);
    } else {
      void loadActivePlaylistTracks();
    }
  });

  window.addEventListener("keydown", (e) => {
    const activeTag = document.activeElement?.tagName;
    if ((activeTag === "INPUT" || activeTag === "TEXTAREA") && e.key !== "Escape") {
      return;
    }
    if (e.key === "F1") {
      e.preventDefault();
      widget.toggleHelp();
      return;
    }
    if (e.key === "Escape") {
      if (widget.isHelpOpen()) widget.hideHelp();
      else if (setupWizard?.isOpen()) void setupWizard.close(false);
      else if (drawerOpen) void toggleDrawer(false);
      else void bridge.quit();
      return;
    }
    if (e.key === " ") {
      e.preventDefault();
      void queue.togglePlayPause();
    } else if (e.key === "ArrowRight") {
      if (queue.getState().queue.length > 0) void queue.next();
      else void gallery?.cycleClip(1);
    } else if (e.key === "ArrowLeft") {
      if (queue.getState().queue.length > 0) void queue.previous();
      else void gallery?.cycleClip(-1);
    } else if (e.key === "ArrowUp") {
      if (e.shiftKey) {
        widget.adjustFps(2);
        gallery?.syncControlsUi();
      } else {
        void gallery?.cycleClip(-1);
      }
    } else if (e.key === "ArrowDown") {
      if (e.shiftKey) {
        widget.adjustFps(-2);
        gallery?.syncControlsUi();
      } else {
        void gallery?.cycleClip(1);
      }
    } else if (e.key.toLowerCase() === "s") void triggerRdmAction(e.shiftKey);
    else if (e.key.toLowerCase() === "f") {
      widget.toggleGlow();
      gallery?.syncControlsUi();
    } else if (e.key.toLowerCase() === "m") void queue.toggleMute();
    else if (e.key.toLowerCase() === "l") void toggleDrawer(undefined, "library");
    else if (e.key.toLowerCase() === "g") void toggleDrawer(undefined, "gallery");
    else if (e.key >= "1" && e.key <= "6") {
      void gallery?.triggerPreset(Number(e.key) - 1);
    } else if (e.key === "]") {
      void gallery?.cycleClip(1);
    } else if (e.key === "[") {
      void gallery?.cycleClip(-1);
    } else if (e.key === "+" || e.key === "=") {
      widget.adjustFps(2);
      gallery?.syncControlsUi();
    } else if (e.key === "-") {
      widget.adjustFps(-2);
      gallery?.syncControlsUi();
    }
  });

  setupWizard = new SetupWizardController({
    hostEl: setupWizardEl,
    kvStore,
    redirectUri: envDefaults.spotifyRedirectUri,
    getLocalSnapshot: () => bridge.localList(),
    detectItunes: () => localProvider.detectAndImportItunes(),
    pickMusicFolder: () => bridge.localPickFolder(),
    pickItunesXml: () => bridge.localPickItunesXml(),
    pickMusicFiles: () => bridge.localPickFiles(),
    getSpotifyStatus: async () => {
      const auth = await spotifyPremium.getAuthState();
      const widevineOk = await spotifyAdapter.hasWidevineSupport();
      return {
        clientId: spotifyPremium.getClientId(),
        connected: auth.connected,
        accountName: auth.accountName,
        widevineOk,
      };
    },
    saveSpotifyClientId: (cid) => spotifyPremium.setClientId(cid),
    signInSpotify: async (cid) => {
      await spotifyPremium.signIn({ clientId: cid });
    },
    signOutSpotify: () => spotifyPremium.signOut(),
    getServerStatus: () => {
      const cfg = subsonic.getServerConfig();
      return cfg
        ? { configured: true, label: `Self-hosted: ${cfg.serverUrl}` }
        : { configured: false };
    },
    openServerPanel: async () => {
      switchActiveSource("subsonic");
      await setupWizard?.close();
      await applyDrawerLayout(true, "library");
      await refreshActiveSource(false);
    },
    openExternal: (url) => bridge.openExternal(url),
    copyText: (text) => bridge.copyText(text),
    pickCustomSkin: async () => {
      const url = await bridge.skinPickCustom();
      if (url) await refreshSavedSkins();
      return url;
    },
    pickSkinAndClipsFolder: async () => {
      const res = await bridge.pickSkinAndClipsFolder();
      if (!res.folderPath) {
        return { folderPath: null, skinDataUrl: null, clipsCount: 0 };
      }
      const decoded = res.clips
        .map((s) => {
          try {
            return decodeLkd(s.bytes, s.name);
          } catch {
            return null;
          }
        })
        .filter((c): c is NonNullable<typeof c> => c !== null);
      if (decoded.length) {
        gallery?.addCustomClips(decoded, true);
      }
      if (res.skinDataUrl) {
        await refreshSavedSkins();
      }
      return {
        folderPath: res.folderPath,
        skinDataUrl: res.skinDataUrl,
        clipsCount: decoded.length,
      };
    },
    downloadPioneerPack: async () => {
      const res = await bridge.downloadPioneerPack();
      const decoded = res.clips
        .map((s) => {
          try {
            return decodeLkd(s.bytes, s.name);
          } catch {
            return null;
          }
        })
        .filter((c): c is NonNullable<typeof c> => c !== null);
      if (decoded.length) {
        gallery?.addCustomClips(decoded, true);
      }
      if (res.skinDataUrl) {
        await refreshSavedSkins();
      }
      return {
        skinDataUrl: res.skinDataUrl,
        clipsCount: decoded.length,
      };
    },
    applyCustomSkinDataUrl: (dataUrl) => {
      if (dataUrl) {
        const existingMatch = savedCustomSkins.find(
          (item) => item.dataUrl === dataUrl
        );
        if (existingMatch) {
          kvStore.set(DESKTOP_SKIN_KEY, "custom");
          kvStore.set(DESKTOP_CUSTOM_SKIN_ID_KEY, existingMatch.id);
          syncSkinUi();
          widget.setSkinImage(existingMatch.dataUrl);
          return;
        }
        widget.setSkinImage(dataUrl);
        void bridge
          .skinsSaveCustom(dataUrl, "Custom Skin")
          .then(async (saved) => {
            await refreshSavedSkins();
            kvStore.set(DESKTOP_SKIN_KEY, "custom");
            kvStore.set(DESKTOP_CUSTOM_SKIN_ID_KEY, saved.id);
            syncSkinUi();
          })
          .catch(() => {});
      } else {
        resetToDefaultSkinAction();
      }
    },
    getSelectedSkin: () => {
      const resolved = resolveDesktopSkin(
        kvStore,
        flavor,
        defaultPersonalSkinUrl,
        savedCustomSkins
      );
      return { selection: resolved.selection, label: resolved.label };
    },
    selectStockSkin: (id) => {
      selectStockSkinAction(id);
    },
    pickLkdFiles: () => importClipFilesAction(),
    pickLkdFolder: () => importClipFolderAction(),
    importDroppedLkdFiles: (items) => saveAndActivateLkdItems(items),
    getClipSummary: () => ({
      totalClips: gallery?.getSlotCount() ?? clipSlots.length,
      hasCustomSkin: Boolean(
        savedCustomSkins.length > 0 ||
          kvStore.get<string>(DESKTOP_CUSTOM_SKIN_KEY) ||
          defaultPersonalSkinUrl
      ),
    }),
    onOpenChange: async (open) => {
      if (open) {
        reopenDrawerAfterWizard = drawerOpen;
        drawerEl.classList.remove("open");
        await bridge.setDrawerHeight(390);
      } else if (reopenDrawerAfterWizard) {
        reopenDrawerAfterWizard = false;
        drawerEl.classList.add("open");
        await bridge.setDrawerHeight(drawerTab === "library" ? 320 : 375);
      } else {
        await bridge.setDrawerHeight(0);
      }
    },
    onLibraryChanged: async () => {
      await refreshActiveSource(false);
    },
    onFlash: (msg) => widget.flash(msg),
  });

  setupBadge.onclick = () => void setupWizard?.open(1);

  await refreshActiveSource(false);

  const [isSelftest, localSnap] = await Promise.all([
    bridge.isSelftest().catch(() => false),
    bridge.localList().catch(() => ({ folders: [], tracks: [], playlists: [] })),
  ]);
  const autoStep = getAutoOpenWizardStep({
    isSelftest,
    onboardingDone: kvStore.get<boolean>("ui:onboardingDone") === true,
    hasLocalLibrary: localSnap.tracks.length > 0 || localSnap.folders.length > 0,
    hasSpotifyClientId: Boolean(spotifyPremium.getClientId()),
    hasSpotifyToken: Boolean(kvStore.get("sp:token")),
    hasCustomSkin: Boolean(
      savedCustomSkins.length > 0 || kvStore.get<string>(DESKTOP_CUSTOM_SKIN_KEY)
    ),
    flavor,
    storeLookPromptDone: kvStore.get<boolean>("ui:storeLookPromptDone") === true,
  });
  if (autoStep !== null) {
    await setupWizard.open(autoStep);
  }
}

void bootstrap();

import type { ItunesDiscoveryResult, KeyValueStore, LocalLibrarySnapshot } from "@carozerra/core";
import {
  DESKTOP_STOCK_SKINS,
  type DesktopBuiltInSkinId,
  type DesktopSkinSelection,
} from "../shared/stock-skins.js";

export type WizardStep = 1 | 2 | 3;

export interface AutoOpenWizardState {
  isSelftest: boolean;
  onboardingDone: boolean;
  hasLocalLibrary: boolean;
  hasSpotifyClientId: boolean;
  hasSpotifyToken: boolean;
  hasCustomSkin: boolean;
  flavor?: "store" | "personal";
  storeLookPromptDone?: boolean;
}

export function shouldAutoOpenWizard(state: AutoOpenWizardState): boolean {
  if (state.isSelftest || state.onboardingDone) return false;
  if (
    state.hasLocalLibrary ||
    state.hasSpotifyClientId ||
    state.hasSpotifyToken ||
    state.hasCustomSkin
  ) {
    return false;
  }
  return true;
}

export function getAutoOpenWizardStep(state: AutoOpenWizardState): WizardStep | null {
  if (state.isSelftest) return null;
  if (shouldAutoOpenWizard(state)) return 1;
  if (
    state.flavor === "store" &&
    !state.hasCustomSkin &&
    !state.storeLookPromptDone
  ) {
    return 3;
  }
  return null;
}

export function classifyWizardFiles(fileNames: string[]): {
  lkdNames: string[];
  imageNames: string[];
} {
  const lkdNames: string[] = [];
  const imageNames: string[] = [];
  for (const name of fileNames) {
    if (/\.lkd$/i.test(name)) lkdNames.push(name);
    else if (/\.(png|webp|jpe?g)$/i.test(name)) imageNames.push(name);
  }
  return { lkdNames, imageNames };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}

function validateImageDataUrl(dataUrl: string): Promise<boolean> {
  if (typeof Image === "undefined") return Promise.resolve(true);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0);
    img.onerror = () => resolve(false);
    img.src = dataUrl;
  });
}

export interface SetupWizardDeps {
  hostEl: HTMLElement;
  kvStore: KeyValueStore;
  redirectUri: string;
  getLocalSnapshot: () => Promise<LocalLibrarySnapshot>;
  detectItunes: () => Promise<ItunesDiscoveryResult | null>;
  pickMusicFolder: () => Promise<LocalLibrarySnapshot>;
  pickItunesXml: () => Promise<LocalLibrarySnapshot>;
  pickMusicFiles: () => Promise<LocalLibrarySnapshot>;
  getSpotifyStatus: () => Promise<{
    clientId: string;
    connected: boolean;
    accountName?: string;
    widevineOk: boolean;
  }>;
  saveSpotifyClientId: (clientId: string) => void;
  signInSpotify: (clientId: string) => Promise<void>;
  signOutSpotify: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  copyText: (text: string) => Promise<void>;
  pickCustomSkin: () => Promise<string | null>;
  pickSkinAndClipsFolder: () => Promise<{
    folderPath: string | null;
    skinDataUrl: string | null;
    clipsCount: number;
  }>;
  downloadPioneerPack: () => Promise<{
    skinDataUrl: string | null;
    clipsCount: number;
  }>;
  applyCustomSkinDataUrl: (dataUrl: string | null) => void;
  getSelectedSkin?: () => { selection: DesktopSkinSelection; label: string };
  selectStockSkin?: (id: DesktopBuiltInSkinId) => void;
  pickLkdFiles: () => Promise<number>;
  pickLkdFolder: () => Promise<number>;
  importDroppedLkdFiles: (files: Array<{ name: string; bytes: Uint8Array }>) => Promise<number>;
  getClipSummary: () => { totalClips: number; hasCustomSkin: boolean };
  /** Optional (non-blocking) self-hosted OpenSubsonic server status. */
  getServerStatus?: () => { configured: boolean; label?: string };
  /** Optional: close the wizard and open the Library drawer's server panel. */
  openServerPanel?: () => Promise<void>;
  onOpenChange: (open: boolean) => Promise<void>;
  onLibraryChanged: () => Promise<void>;
  onFlash: (msg: string) => void;
}

export class SetupWizardController {
  private opened = false;
  private step: WizardStep = 1;
  private statusNote = "";
  private copiedUri = false;
  private dontShowAgain = true;

  constructor(private readonly deps: SetupWizardDeps) {}

  isOpen(): boolean {
    return this.opened;
  }

  async open(initialStep: WizardStep = 1): Promise<void> {
    this.opened = true;
    this.step = initialStep;
    this.statusNote = "";
    this.copiedUri = false;
    const savedDone =
      this.deps.kvStore.get<boolean>("ui:onboardingDone") === true ||
      (initialStep === 3 &&
        this.deps.kvStore.get<boolean>("ui:storeLookPromptDone") === true);
    this.dontShowAgain = savedDone || !this.deps.kvStore.get<boolean>("ui:onboardingSeen");
    this.deps.kvStore.set("ui:onboardingSeen", true);
    this.deps.hostEl.classList.add("open");
    await this.deps.onOpenChange(true);
    await this.render();
  }

  async close(markDone?: boolean): Promise<void> {
    if (!this.opened) return;
    if (markDone === true) {
      this.deps.kvStore.set("ui:onboardingDone", true);
      this.deps.kvStore.set("ui:storeLookPromptDone", true);
    } else if (markDone === false && this.dontShowAgain) {
      this.deps.kvStore.set("ui:onboardingDone", true);
      this.deps.kvStore.set("ui:storeLookPromptDone", true);
    } else if (markDone === false && !this.dontShowAgain) {
      this.deps.kvStore.set("ui:onboardingDone", false);
      this.deps.kvStore.set("ui:storeLookPromptDone", false);
    }
    this.opened = false;
    this.deps.hostEl.classList.remove("open");
    this.deps.hostEl.innerHTML = "";
    await this.deps.onOpenChange(false);
  }

  private async render(): Promise<void> {
    if (!this.opened) return;

    const [localSnap, sp, look] = await Promise.all([
      this.deps.getLocalSnapshot().catch(() => ({
        folders: [],
        tracks: [],
        playlists: [],
      })),
      this.deps.getSpotifyStatus().catch(() => ({
        clientId: "",
        connected: false,
        accountName: undefined as string | undefined,
        widevineOk: false,
      })),
      Promise.resolve(this.deps.getClipSummary()),
    ]);
    const server = this.deps.getServerStatus?.() ?? { configured: false };

    const stepTitles: Array<{ id: WizardStep; label: string }> = [
      { id: 1, label: "1. Local / iTunes Music" },
      { id: 2, label: "2. Spotify Premium" },
      { id: 3, label: "3. Faceplate & Clips" },
    ];

    let bodyHtml = "";
    if (this.step === 1) {
      bodyHtml = `
        <div style="color:#d6ecf5;font-weight:600;">Add your Local or iTunes Music Library</div>
        <div style="color:#8cb0c4;">Carozerra scans MP3, M4A, FLAC, WAV, AIFF, and iTunes <code>Library.xml</code> playlists directly—no command line needed.</div>
        <div class="wiz-row">
          <button class="btn active" id="wiz-itunes">Auto-Detect iTunes</button>
          <button class="btn" id="wiz-pick-folder">+ Music Folder</button>
          <button class="btn" id="wiz-pick-xml">Import iTunes XML</button>
          <button class="btn" id="wiz-pick-files">+ Audio Files</button>
        </div>
        <div class="wiz-row">
          <span class="badge ${localSnap.tracks.length ? "on" : ""}">
            ${localSnap.tracks.length} tracks · ${localSnap.folders.length} folder(s) · ${localSnap.playlists.length} playlist(s)
          </span>
        </div>
      `;
    } else if (this.step === 2) {
      bodyHtml = `
        <div style="color:#d6ecf5;font-weight:600;">Connect Spotify Premium (PKCE — No Client Secret Needed)</div>
        <ol class="wiz-guide">
          <li>
            Open the <button class="btn" id="wiz-sp-dash">Spotify Developer Dashboard</button> signed into your <strong>Spotify Premium</strong> account, click <strong>Create app</strong>, enter any app name (e.g. <code>Carozerra</code>), and check <strong>Web API</strong> + <strong>Web Playback SDK</strong> if asked.
          </li>
          <li>
            Set <strong>Redirect URIs</strong> to this exact address and click <strong>Add</strong> (Spotify blocks <code>localhost</code>):
            <span class="wiz-code">${escapeHtml(this.deps.redirectUri)}</span>
            <button class="btn ${this.copiedUri ? "active" : ""}" id="wiz-copy-uri">${this.copiedUri ? "Copied!" : "Copy Redirect URI"}</button>
          </li>
          <li>
            Copy your <strong>Client ID</strong> below (leave <strong>Client Secret</strong> blank), click <strong>Save ID</strong>, then click <strong>Sign In</strong>. Your session refreshes automatically.
          </li>
        </ol>
        <div class="wiz-row">
          <input class="search" style="max-width:290px;" id="wiz-sp-cid" placeholder="Paste Spotify Client ID here..." value="${escapeHtml(sp.clientId)}" />
          <button class="btn" id="wiz-sp-save">Save ID</button>
          <button class="btn active" id="wiz-sp-signin">${sp.connected ? "Reconnect" : "Sign In"}</button>
          ${sp.connected ? `<button class="btn" id="wiz-sp-signout">Sign Out</button>` : ""}
        </div>
        <div class="wiz-row">
          <span class="badge ${sp.connected ? "on" : ""}">
            ${sp.connected ? `Connected: ${escapeHtml(sp.accountName || "Spotify Premium")}` : "Not connected yet"}
          </span>
          <span class="badge">
            ${sp.widevineOk ? "Built-in Audio (Widevine) active" : "Spotify Connect ready (keep Spotify open on PC/phone — or match to Local Library)"}
          </span>
        </div>
        <div class="wiz-row">
          <span class="badge ${server.configured ? "on" : ""}">
            ${server.configured ? escapeHtml(server.label || "Self-hosted server connected") : "Self-hosted server not connected (optional)"}
          </span>
          <button class="btn" id="wiz-open-server">Connect Self-Hosted Server (Navidrome / Aurral)</button>
        </div>
      `;
    } else {
      const skinState = this.deps.getSelectedSkin?.() ?? {
        selection: look.hasCustomSkin ? ("custom" as const) : ("silver" as const),
        label: look.hasCustomSkin ? "Custom Imported Skin" : "2000s Silver Chrome",
      };
      bodyHtml = `
        <div style="color:#d6ecf5;font-weight:600;">Choose Your Faceplate Skin &amp; Animated OEL Clips</div>
        <div style="color:#8cb0c4;">Carozerra includes two original, MIT-clean photorealistic skins plus a lightweight vector fallback. You can also import your own skin or .lkd animation pack:</div>
        <div class="wiz-row">
          ${DESKTOP_STOCK_SKINS.map(
            (s) =>
              `<button class="btn ${skinState.selection === s.id ? "active" : ""}" data-wiz-skin="${s.id}">${escapeHtml(s.label)}${s.id === "silver" ? " (Default)" : ""}</button>`
          ).join("")}
          <button class="btn ${skinState.selection === "custom" ? "active" : ""}" id="wiz-pick-skin">Custom Imported Skin...</button>
        </div>
        <div class="wiz-row">
          <button class="btn" id="wiz-download-pack">Download &amp; Apply Pioneer Pack (1-Click)</button>
          <button class="btn" id="wiz-pick-pack">Import Local Folder...</button>
          <button class="btn" id="wiz-open-carozerra">View on GitHub</button>
        </div>
        <div class="wiz-row">
          <button class="btn" id="wiz-reset-skin">Reset Default Skin</button>
          <button class="btn" id="wiz-pick-clips">+ .lkd Clips</button>
          <button class="btn" id="wiz-pick-clip-folder">+ .lkd Folder</button>
        </div>
        <div class="wiz-dropzone" id="wiz-dropzone">
          Or drag &amp; drop a custom faceplate image (<strong>.png / .webp</strong>) or <strong>.lkd</strong> files here
        </div>
        <div style="color:#8cb0c4;font-size:11px;">
          <strong>Switch anytime:</strong> Click <code>OPEN</code> (or <code>G</code>) for the Clip Gallery, press <code>1–6</code> for presets, or <code>NAV ▲ ▼</code> (<code>↑</code>/<code>↓</code>) to cycle animations.
        </div>
        <div class="wiz-row">
          <span class="badge on">Skin: ${escapeHtml(skinState.label)}</span>
          <span class="badge on">${look.totalClips} OEL clip(s) loaded</span>
        </div>
      `;
    }

    this.deps.hostEl.innerHTML = `
      <div class="wiz-head">
        <span class="wiz-title">Carozerra Setup Wizard</span>
        <div class="wiz-steps">
          ${stepTitles
            .map(
              (s) =>
                `<button class="wiz-step-pill ${this.step === s.id ? "active" : ""}" data-wiz-step="${s.id}">${s.label}</button>`
            )
            .join("")}
        </div>
      </div>
      <div class="wiz-body">
        ${bodyHtml}
        <div class="wiz-status" id="wiz-status">${escapeHtml(this.statusNote)}</div>
      </div>
      <div class="wiz-foot">
        <label class="wiz-check">
          <input type="checkbox" id="wiz-dont-show" ${this.dontShowAgain ? "checked" : ""} />
          Don't show again on startup
        </label>
        <div class="wiz-row">
          <button class="btn" id="wiz-skip">Skip for now</button>
          ${this.step > 1 ? `<button class="btn" id="wiz-back">← Back</button>` : ""}
          ${
            this.step < 3
              ? `<button class="btn active" id="wiz-next">Next →</button>`
              : `<button class="btn active" id="wiz-finish">Finish &amp; Start Playing</button>`
          }
        </div>
      </div>
    `;

    this.deps.hostEl.querySelectorAll<HTMLElement>("[data-wiz-step]").forEach((btn) => {
      btn.onclick = () => {
        this.step = Number(btn.dataset.wizStep) as WizardStep;
        this.statusNote = "";
        void this.render();
      };
    });

    const dontShowEl = document.getElementById("wiz-dont-show") as HTMLInputElement | null;
    if (dontShowEl) {
      dontShowEl.onchange = () => {
        this.dontShowAgain = dontShowEl.checked;
      };
    }

    document.getElementById("wiz-skip")!.onclick = () => void this.close(false);
    document.getElementById("wiz-back")?.addEventListener("click", () => {
      if (this.step > 1) {
        this.step = (this.step - 1) as WizardStep;
        this.statusNote = "";
        void this.render();
      }
    });
    document.getElementById("wiz-next")?.addEventListener("click", () => {
      if (this.step < 3) {
        this.step = (this.step + 1) as WizardStep;
        this.statusNote = "";
        void this.render();
      }
    });
    document.getElementById("wiz-finish")?.addEventListener("click", () => {
      this.deps.onFlash("SETUP COMPLETE");
      void this.close(true);
    });

    if (this.step === 1) {
      this.bindStep1Events();
    } else if (this.step === 2) {
      this.bindStep2Events();
    } else {
      this.bindStep3Events();
    }
  }

  private bindStep1Events(): void {
    document.getElementById("wiz-itunes")!.onclick = async () => {
      this.statusNote = "Scanning default iTunes & Music folders...";
      await this.render();
      const res = await this.deps.detectItunes();
      await this.deps.onLibraryChanged();
      if (res && (res.importedDirs.length || res.importedXmls.length)) {
        this.statusNote = `Imported ${res.importedDirs.length} folder(s) and ${res.importedXmls.length} XML library.`;
        this.deps.onFlash("ITUNES IMPORTED");
      } else {
        this.statusNote = "No default iTunes folder found. Use + Music Folder or Import iTunes XML.";
      }
      await this.render();
    };
    document.getElementById("wiz-pick-folder")!.onclick = async () => {
      const snap = await this.deps.pickMusicFolder();
      await this.deps.onLibraryChanged();
      this.statusNote = `Library now has ${snap.tracks.length} track(s).`;
      await this.render();
    };
    document.getElementById("wiz-pick-xml")!.onclick = async () => {
      const snap = await this.deps.pickItunesXml();
      await this.deps.onLibraryChanged();
      this.statusNote = `Library now has ${snap.tracks.length} track(s) across ${snap.playlists.length} playlist(s).`;
      await this.render();
    };
    document.getElementById("wiz-pick-files")!.onclick = async () => {
      const snap = await this.deps.pickMusicFiles();
      await this.deps.onLibraryChanged();
      this.statusNote = `Library now has ${snap.tracks.length} track(s).`;
      await this.render();
    };
  }

  private bindStep2Events(): void {
    document.getElementById("wiz-sp-dash")!.onclick = () => {
      void this.deps.openExternal("https://developer.spotify.com/dashboard");
    };
    document.getElementById("wiz-copy-uri")!.onclick = async () => {
      await this.deps.copyText(this.deps.redirectUri);
      this.copiedUri = true;
      this.statusNote = `Copied ${this.deps.redirectUri} to clipboard.`;
      this.deps.onFlash("REDIRECT URI COPIED");
      await this.render();
    };
    document.getElementById("wiz-sp-save")!.onclick = async () => {
      const cid = (document.getElementById("wiz-sp-cid") as HTMLInputElement).value.trim();
      this.deps.saveSpotifyClientId(cid);
      this.statusNote = cid ? "Spotify Client ID saved." : "Spotify Client ID cleared.";
      this.deps.onFlash(cid ? "CLIENT ID SAVED" : "CLIENT ID CLEARED");
      await this.deps.onLibraryChanged();
      await this.render();
    };
    document.getElementById("wiz-sp-signin")!.onclick = async () => {
      const cid = (document.getElementById("wiz-sp-cid") as HTMLInputElement).value.trim();
      if (!cid) {
        this.statusNote = "Paste your Spotify Client ID first.";
        await this.render();
        return;
      }
      this.deps.saveSpotifyClientId(cid);
      this.statusNote = "Opening browser for Spotify PKCE sign-in...";
      await this.render();
      try {
        await this.deps.signInSpotify(cid);
        await this.deps.onLibraryChanged();
        this.statusNote = "Spotify connected!";
        this.deps.onFlash("SPOTIFY CONNECTED");
      } catch (err) {
        this.statusNote = err instanceof Error ? err.message : "Spotify sign-in failed.";
      }
      await this.render();
    };
    document.getElementById("wiz-sp-signout")?.addEventListener("click", async () => {
      await this.deps.signOutSpotify();
      await this.deps.onLibraryChanged();
      this.statusNote = "Signed out of Spotify.";
      await this.render();
    });
    document.getElementById("wiz-open-server")?.addEventListener("click", () => {
      void this.deps.openServerPanel?.();
    });
  }

  private bindStep3Events(): void {
    this.deps.hostEl.querySelectorAll<HTMLElement>("[data-wiz-skin]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.wizSkin as DesktopBuiltInSkinId;
        this.deps.selectStockSkin?.(id);
        this.deps.kvStore.set("ui:storeLookPromptDone", true);
        const label =
          DESKTOP_STOCK_SKINS.find((s) => s.id === id)?.label ?? "2000s Silver Chrome";
        this.statusNote = `Selected faceplate skin: ${label}.`;
        this.deps.onFlash(label.toUpperCase());
        void this.render();
      };
    });
    document.getElementById("wiz-open-carozerra")!.onclick = () => {
      void this.deps.openExternal("https://github.com/youxufkhan/carozerra");
    };
    document.getElementById("wiz-download-pack")!.onclick = async () => {
      this.statusNote = "Downloading Pioneer faceplate & .lkd animations from GitHub...";
      await this.render();
      try {
        const res = await this.deps.downloadPioneerPack();
        const parts: string[] = [];
        if (res.skinDataUrl && (await validateImageDataUrl(res.skinDataUrl))) {
          this.deps.applyCustomSkinDataUrl(res.skinDataUrl);
          this.deps.kvStore.set("ui:storeLookPromptDone", true);
          parts.push("Pioneer faceplate applied");
        }
        if (res.clipsCount > 0) {
          parts.push(`Loaded ${res.clipsCount} .lkd animation(s)`);
        }
        this.statusNote = parts.length
          ? parts.join(" · ")
          : "Downloaded pack, but no faceplate image or .lkd clips were found.";
        if (parts.length) {
          this.deps.onFlash("PIONEER PACK LOADED");
        }
      } catch (err) {
        this.statusNote =
          err instanceof Error
            ? `Download failed: ${err.message}. Use Import Local Folder instead.`
            : "Download failed. Use Import Local Folder instead.";
      }
      await this.render();
    };
    document.getElementById("wiz-pick-pack")!.onclick = async () => {
      const res = await this.deps.pickSkinAndClipsFolder();
      if (!res.folderPath) return;
      const parts: string[] = [];
      if (res.skinDataUrl) {
        const valid = await validateImageDataUrl(res.skinDataUrl);
        if (valid) {
          this.deps.applyCustomSkinDataUrl(res.skinDataUrl);
          this.deps.kvStore.set("ui:storeLookPromptDone", true);
          parts.push("Custom faceplate skin applied");
        } else {
          parts.push("Found invalid skin image");
        }
      }
      if (res.clipsCount > 0) {
        parts.push(`Imported ${res.clipsCount} .lkd clip(s)`);
      }
      this.statusNote = parts.length
        ? parts.join(" · ")
        : "No PNG/WebP skin or .lkd clips found in that folder.";
      if (res.skinDataUrl || res.clipsCount > 0) {
        this.deps.onFlash("PIONEER LOOK LOADED");
      }
      await this.render();
    };
    document.getElementById("wiz-pick-skin")!.onclick = async () => {
      const url = await this.deps.pickCustomSkin();
      if (!url) return;
      const valid = await validateImageDataUrl(url);
      if (!valid) {
        this.statusNote = "Invalid or corrupt image file — kept current faceplate.";
        await this.render();
        return;
      }
      this.deps.applyCustomSkinDataUrl(url);
      this.deps.kvStore.set("ui:storeLookPromptDone", true);
      this.statusNote = "Custom faceplate skin applied!";
      this.deps.onFlash("CUSTOM SKIN LOADED");
      await this.render();
    };
    document.getElementById("wiz-reset-skin")!.onclick = async () => {
      this.deps.applyCustomSkinDataUrl(null);
      this.statusNote = "Reset to default faceplate skin.";
      this.deps.onFlash("DEFAULT SKIN");
      await this.render();
    };
    document.getElementById("wiz-pick-clips")!.onclick = async () => {
      const count = await this.deps.pickLkdFiles();
      if (count > 0) {
        this.statusNote = `Imported ${count} .lkd clip(s).`;
      }
      await this.render();
    };
    document.getElementById("wiz-pick-clip-folder")!.onclick = async () => {
      const count = await this.deps.pickLkdFolder();
      if (count > 0) {
        this.statusNote = `Imported ${count} .lkd clip(s) from folder.`;
      }
      await this.render();
    };

    const dz = document.getElementById("wiz-dropzone");
    if (dz) {
      dz.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        dz.classList.add("dragover");
      });
      dz.addEventListener("dragleave", () => {
        dz.classList.remove("dragover");
      });
      dz.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        dz.classList.remove("dragover");
        const files = ev.dataTransfer?.files;
        if (!files || !files.length) return;
        const all = Array.from(files);
        const { lkdNames, imageNames } = classifyWizardFiles(all.map((f) => f.name));
        const lkdSet = new Set(lkdNames);
        const imgSet = new Set(imageNames);

        const lkdItems: Array<{ name: string; bytes: Uint8Array }> = [];
        let skinApplied = false;
        let skinInvalid = false;

        for (const file of all) {
          if (lkdSet.has(file.name)) {
            lkdItems.push({
              name: file.name,
              bytes: new Uint8Array(await file.arrayBuffer()),
            });
          } else if (imgSet.has(file.name) && !skinApplied) {
            const dataUrl = await readFileAsDataUrl(file);
            if (dataUrl && (await validateImageDataUrl(dataUrl))) {
              this.deps.applyCustomSkinDataUrl(dataUrl);
              this.deps.kvStore.set("ui:storeLookPromptDone", true);
              skinApplied = true;
            } else {
              skinInvalid = true;
            }
          }
        }

        const importedCount = lkdItems.length
          ? await this.deps.importDroppedLkdFiles(lkdItems)
          : 0;
        const notes: string[] = [];
        if (skinApplied) notes.push("Custom faceplate skin applied");
        if (skinInvalid) notes.push("Ignored corrupt or unreadable image file");
        if (importedCount > 0) notes.push(`Imported ${importedCount} .lkd clip(s)`);
        if (lkdItems.length > 0 && importedCount === 0) {
          notes.push("Rejected invalid .lkd file(s)");
        }
        if (!notes.length) notes.push("Drop a .png/.webp image or .lkd clip file.");
        this.statusNote = notes.join(" · ");
        await this.render();
      });
    }
  }
}

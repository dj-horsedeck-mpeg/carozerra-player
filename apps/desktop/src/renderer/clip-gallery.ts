import type { KeyValueStore } from "@carozerra/core";
import {
  clipCategoryOf,
  decodeLkd,
  drawClipThumbnailFrame,
  prettyClipName,
  type ClipCategory,
  type FaceplateWidget,
  type LkdClip,
} from "@carozerra/faceplate";

export interface GalleryClipSlot {
  name: string;
  title: string;
  category: ClipCategory;
  clip: LkdClip | null;
  loader?: () => Promise<Uint8Array | null>;
}

const DEFAULT_PERSONAL_PRESETS = [
  "movie1.lkd",
  "alt_dragonrider.lkd",
  "color_01_nightcruising.lkd",
  "meter_level01.lkd",
  "still_bgp01.lkd",
  "alt_bgv1.lkd",
];

const DEFAULT_STORE_PRESETS = [
  "cyber-horizon.lkd",
  "oel-pulse-waves.lkd",
  "starfield-cruise.lkd",
  "spectrum-cascade.lkd",
  "phosphor-tunnel.lkd",
  "ocean-cruiser.lkd",
];

export class ClipGalleryController {
  private slots: GalleryClipSlot[] = [];
  private activeCategory: ClipCategory | "All" = "All";
  private searchQuery = "";
  private currentClipName = "";
  private pinnedPresets: string[] = [];
  private readonly loadingPromises = new Map<string, Promise<LkdClip | null>>();
  private readonly stopHoverCleanups: Array<() => void> = [];
  private observer: IntersectionObserver | null = null;

  constructor(
    private readonly widget: FaceplateWidget,
    private readonly kvStore: KeyValueStore,
    private readonly els: {
      categoriesEl: HTMLElement;
      presetsEl: HTMLElement;
      gridEl: HTMLElement;
      fpsInput: HTMLInputElement;
      fpsVal: HTMLElement;
      glowBtn: HTMLButtonElement;
      scanBtn: HTMLButtonElement;
      dispBtn: HTMLButtonElement;
    }
  ) {
    const saved = this.kvStore.get<string[]>("ui:presetPins");
    if (Array.isArray(saved) && saved.length === 6) {
      this.pinnedPresets = [...saved];
    }
  }

  initSlots(slots: GalleryClipSlot[]): void {
    this.slots = [...slots];
    const hasMovies = this.slots.some((s) => s.name === "movie1.lkd");
    if (this.pinnedPresets.length !== 6) {
      const defaults = hasMovies ? DEFAULT_PERSONAL_PRESETS : DEFAULT_STORE_PRESETS;
      this.pinnedPresets = defaults.map(
        (d, i) =>
          this.slots.find((s) => s.name === d)?.name ??
          this.slots[i]?.name ??
          d
      );
    }

    const decoded = this.slots
      .map((s) => s.clip)
      .filter((c): c is LkdClip => c !== null);
    if (decoded.length) {
      this.widget.setClips(decoded, false);
      this.currentClipName = decoded[0]!.name;
    }
    this.syncControlsUi();
    this.render();
  }

  addCustomClips(clips: LkdClip[], selectLast = true): void {
    for (const clip of clips) {
      const cat = clipCategoryOf(clip.name);
      const existing = this.slots.find((s) => s.name === clip.name);
      if (existing) {
        existing.clip = clip;
        existing.category = cat;
      } else {
        this.slots.push({
          name: clip.name,
          title: prettyClipName(clip.name),
          category: cat,
          clip,
        });
      }
      this.widget.addCustomClip(clip, false);
    }
    if (
      !this.kvStore.get<string[]>("ui:presetPins") &&
      this.slots.some((s) => s.name === "movie1.lkd")
    ) {
      this.pinnedPresets = DEFAULT_PERSONAL_PRESETS.map(
        (d, i) =>
          this.slots.find((s) => s.name === d)?.name ??
          this.slots[i]?.name ??
          d
      );
    }
    if (selectLast && clips.length) {
      const last = clips[clips.length - 1]!;
      void this.activateClip(last.name);
    }
    this.render();
  }

  setSearchQuery(q: string): void {
    this.searchQuery = q.trim().toLowerCase();
    this.renderGrid();
  }

  getSlotCount(): number {
    return this.slots.length;
  }

  syncControlsUi(): void {
    const hud = this.widget.getHudState();
    const fps = this.widget.getFps();
    this.els.fpsInput.value = String(fps);
    this.els.fpsVal.textContent = String(fps);
    this.els.glowBtn.classList.toggle("active", hud.glow);
    this.els.scanBtn.classList.toggle("active", hud.scanlines);
    this.els.dispBtn.textContent =
      hud.displayMode === 0
        ? "HUD: Clean"
        : hud.displayMode === 1
          ? "HUD: Clock"
          : "HUD: Full";
  }

  async ensureClipDecoded(slot: GalleryClipSlot): Promise<LkdClip | null> {
    if (slot.clip) return slot.clip;
    const inflight = this.loadingPromises.get(slot.name);
    if (inflight) return inflight;

    const p = (async () => {
      if (!slot.loader) return null;
      const bytes = await slot.loader();
      if (!bytes) return null;
      const decoded = decodeLkd(bytes, slot.name);
      slot.clip = decoded;
      return decoded;
    })()
      .catch(() => null)
      .finally(() => {
        this.loadingPromises.delete(slot.name);
      });

    this.loadingPromises.set(slot.name, p);
    return p;
  }

  async activateClip(name: string, silent = false): Promise<boolean> {
    const slot = this.slots.find((s) => s.name === name);
    if (!slot) return false;
    const decoded = await this.ensureClipDecoded(slot);
    if (!decoded) return false;
    this.currentClipName = decoded.name;
    if (!this.widget.selectClipByName(decoded.name, silent)) {
      this.widget.addCustomClip(decoded, true);
      if (silent) this.widget.flash("", 1);
    }
    this.renderPresets();
    this.updateActiveCards();
    return true;
  }

  async cycleClip(delta: number): Promise<void> {
    if (!this.slots.length) return;
    const curIdx = Math.max(
      0,
      this.slots.findIndex((s) => s.name === this.currentClipName)
    );
    const nextIdx = (curIdx + delta + this.slots.length) % this.slots.length;
    const target = this.slots[nextIdx];
    if (target) await this.activateClip(target.name);
  }

  async triggerPreset(presetIndex: number): Promise<void> {
    const targetName =
      this.pinnedPresets[presetIndex] ?? this.slots[presetIndex]?.name;
    if (!targetName) return;
    const ok = await this.activateClip(targetName);
    if (ok) {
      this.widget.flash(
        `P${presetIndex + 1}: ${prettyClipName(targetName).toUpperCase()}`
      );
    }
  }

  pinToPreset(clipName: string, presetIndex: number): void {
    if (presetIndex < 0 || presetIndex >= 6) return;
    while (this.pinnedPresets.length < 6) {
      this.pinnedPresets.push(this.slots[this.pinnedPresets.length]?.name ?? "");
    }
    this.pinnedPresets[presetIndex] = clipName;
    this.kvStore.set("ui:presetPins", this.pinnedPresets);
    this.widget.flash(`PIN P${presetIndex + 1}: ${prettyClipName(clipName)}`);
    this.renderPresets();
    this.updatePinButtons();
  }

  getAllCategories(): Array<ClipCategory | "All"> {
    const order: ClipCategory[] = [
      "Movies",
      "Backgrounds",
      "Stills",
      "Level Meters",
      "Color",
      "MIT Procedural",
      "Custom",
    ];
    const present = new Set(this.slots.map((s) => s.category));
    return ["All", ...order.filter((c) => present.has(c))];
  }

  render(): void {
    this.renderCategories();
    this.renderPresets();
    this.renderGrid();
  }

  private renderCategories(): void {
    const cats = this.getAllCategories();
    if (!cats.includes(this.activeCategory)) this.activeCategory = "All";
    this.els.categoriesEl.innerHTML = cats
      .map((c) => {
        const count =
          c === "All"
            ? this.slots.length
            : this.slots.filter((s) => s.category === c).length;
        return `<button class="btn ${this.activeCategory === c ? "active" : ""}" data-cat="${c}">${c} (${count})</button>`;
      })
      .join("");
    this.els.categoriesEl
      .querySelectorAll<HTMLElement>("[data-cat]")
      .forEach((btn) => {
        btn.onclick = () => {
          this.activeCategory = btn.dataset.cat as ClipCategory | "All";
          this.renderCategories();
          this.renderGrid();
        };
      });
  }

  private renderPresets(): void {
    this.els.presetsEl.innerHTML =
      `<span>Presets 1–6:</span>` +
      this.pinnedPresets
        .map((name, idx) => {
          const active = name === this.currentClipName;
          return `<button class="preset-pill ${active ? "active" : ""}" data-pidx="${idx}" title="Preset ${idx + 1}: ${name}">${idx + 1}: ${prettyClipName(name)}</button>`;
        })
        .join("");

    this.els.presetsEl
      .querySelectorAll<HTMLElement>("[data-pidx]")
      .forEach((btn) => {
        btn.onclick = () => {
          void this.triggerPreset(Number(btn.dataset.pidx));
        };
      });
  }

  private updateActiveCards(): void {
    this.els.gridEl.querySelectorAll<HTMLElement>(".clip-card").forEach((el) => {
      el.classList.toggle("active", el.dataset.clip === this.currentClipName);
    });
  }

  private updatePinButtons(): void {
    this.els.gridEl.querySelectorAll<HTMLElement>(".clip-card").forEach((card) => {
      const name = card.dataset.clip ?? "";
      card.querySelectorAll<HTMLElement>("[data-pin]").forEach((btn) => {
        const slotIdx = Number(btn.dataset.pin);
        btn.classList.toggle("pinned", this.pinnedPresets[slotIdx] === name);
      });
    });
  }

  renderGrid(): void {
    this.observer?.disconnect();
    for (const stop of this.stopHoverCleanups.splice(0)) stop();

    const filtered = this.slots.filter((s) => {
      if (this.activeCategory !== "All" && s.category !== this.activeCategory) {
        return false;
      }
      if (!this.searchQuery) return true;
      return (
        s.name.toLowerCase().includes(this.searchQuery) ||
        s.title.toLowerCase().includes(this.searchQuery) ||
        s.category.toLowerCase().includes(this.searchQuery)
      );
    });

    if (!filtered.length) {
      this.els.gridEl.innerHTML = `<div class="empty">No animations match "${this.searchQuery}".</div>`;
      return;
    }

    this.els.gridEl.innerHTML = "";
    const frag = document.createDocumentFragment();

    this.observer = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target as HTMLElement;
          obs.unobserve(card);
          const name = card.dataset.clip ?? "";
          const slot = this.slots.find((s) => s.name === name);
          const cv = card.querySelector("canvas");
          if (slot && cv) {
            void this.hydrateCard(card, cv, slot);
          }
        }
      },
      { root: this.els.gridEl, rootMargin: "120px" }
    );

    for (const slot of filtered) {
      const card = document.createElement("div");
      card.className = `clip-card ${slot.name === this.currentClipName ? "active" : ""}`;
      card.dataset.clip = slot.name;
      card.tabIndex = 0;

      const cv = document.createElement("canvas");
      cv.className = "clip-thumb";
      cv.width = 160;
      cv.height = 40;

      const meta = document.createElement("div");
      meta.className = "clip-meta";
      meta.innerHTML = `<span class="clip-name" title="${slot.name}">${slot.title}</span><span class="clip-cat">${slot.category === "Level Meters" ? "Meter" : slot.category}</span>`;

      const pins = document.createElement("div");
      pins.className = "clip-pins";
      for (let i = 0; i < 6; i++) {
        const b = document.createElement("button");
        b.className = `pin-btn ${this.pinnedPresets[i] === slot.name ? "pinned" : ""}`;
        b.dataset.pin = String(i);
        b.title = `Pin ${slot.title} to Preset ${i + 1}`;
        b.textContent = String(i + 1);
        b.onclick = (ev) => {
          ev.stopPropagation();
          this.pinToPreset(slot.name, i);
        };
        pins.appendChild(b);
      }

      card.append(cv, meta, pins);
      card.onclick = () => void this.activateClip(slot.name);
      card.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void this.activateClip(slot.name);
        }
      };

      frag.appendChild(card);
      this.observer.observe(card);
    }

    this.els.gridEl.appendChild(frag);
  }

  private async hydrateCard(
    card: HTMLElement,
    cv: HTMLCanvasElement,
    slot: GalleryClipSlot
  ): Promise<void> {
    const clip = await this.ensureClipDecoded(slot);
    if (!clip || !card.isConnected) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    const posterIdx = Math.min(Math.floor(clip.frameCount / 3), clip.frameCount - 1);
    drawClipThumbnailFrame(ctx, clip, posterIdx);

    if (clip.frameCount <= 1) return;

    let raf = 0;
    let frame = 0;
    let last = 0;

    const stopLoop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      drawClipThumbnailFrame(ctx, clip, posterIdx);
    };

    const startLoop = () => {
      if (raf) return;
      const tick = (now: number) => {
        raf = requestAnimationFrame(tick);
        if (now - last < 80) return;
        last = now;
        drawClipThumbnailFrame(ctx, clip, frame);
        frame = (frame + 1) % clip.frameCount;
      };
      raf = requestAnimationFrame(tick);
    };

    card.onmouseenter = startLoop;
    card.onfocus = startLoop;
    card.onmouseleave = stopLoop;
    card.onblur = stopLoop;
    this.stopHoverCleanups.push(stopLoop);
  }
}

export function createSlotFromClip(clip: LkdClip): GalleryClipSlot {
  return {
    name: clip.name,
    title: prettyClipName(clip.name),
    category: clipCategoryOf(clip.name),
    clip,
  };
}

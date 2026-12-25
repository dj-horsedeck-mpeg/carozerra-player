import { buildFaceplateSvg } from "@carozerra/faceplate";
import {
  DESKTOP_STOCK_SKINS,
  type DesktopBuiltInSkinId,
  type ResolvedDesktopSkin,
  type SavedCustomSkinItem,
} from "../shared/stock-skins.js";

function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface SkinsTabDeps {
  readonly statusEl: HTMLElement;
  readonly gridEl: HTMLElement;
  readonly importBtn: HTMLButtonElement;
  readonly resetBtn: HTMLButtonElement;
  readonly getResolvedSkin: () => ResolvedDesktopSkin;
  readonly getCustomSkins: () => readonly SavedCustomSkinItem[];
  readonly getPersonalSkinUrl: () => string | null;
  readonly onSelectStock: (id: DesktopBuiltInSkinId) => void;
  readonly onSelectPersonal: () => void;
  readonly onSelectCustom: (id: string) => void;
  readonly onImportCustom: () => Promise<void>;
  readonly onRemoveCustom: (id: string) => Promise<void>;
  readonly onResetDefault: () => void;
}

export class SkinsTabController {
  private searchQuery = "";
  private svgPreviewHtml: string | null = null;

  constructor(private readonly deps: SkinsTabDeps) {
    this.deps.importBtn.onclick = () => void this.deps.onImportCustom();
    this.deps.resetBtn.onclick = () => this.deps.onResetDefault();
  }

  setSearchQuery(query: string): void {
    this.searchQuery = String(query ?? "").trim().toLowerCase();
    this.render();
  }

  private getSvgThumb(): string {
    if (!this.svgPreviewHtml) {
      this.svgPreviewHtml = buildFaceplateSvg(75);
    }
    return this.svgPreviewHtml;
  }

  render(): void {
    const resolved = this.deps.getResolvedSkin();
    const customSkins = this.deps.getCustomSkins();
    const personalUrl = this.deps.getPersonalSkinUrl();
    const q = this.searchQuery;

    this.deps.statusEl.textContent = `Active: ${resolved.label}`;

    interface CardDef {
      readonly key: string;
      readonly label: string;
      readonly tag: string;
      readonly active: boolean;
      readonly removableId?: string;
      readonly thumbHtml: string;
      readonly onActivate: () => void;
    }

    const cards: CardDef[] = [];

    for (const spec of DESKTOP_STOCK_SKINS) {
      const active = resolved.selection === spec.id;
      const tag =
        spec.id === "silver"
          ? "Built-in · Default"
          : spec.id === "svg"
            ? "Built-in · Vector"
            : "Built-in";
      const thumbHtml = spec.url
        ? `<img class="skin-thumb" src="${escapeHtml(spec.url)}" alt="${escapeHtml(spec.label)}" />`
        : `<div class="skin-thumb-svg" aria-label="${escapeHtml(spec.label)}">${this.getSvgThumb()}</div>`;
      cards.push({
        key: `stock:${spec.id}`,
        label: spec.label,
        tag,
        active,
        thumbHtml,
        onActivate: () => this.deps.onSelectStock(spec.id),
      });
    }

    if (personalUrl) {
      const active =
        resolved.selection === "personal" ||
        (resolved.selection === "custom" &&
          !resolved.customId &&
          resolved.url === personalUrl);
      cards.push({
        key: "personal",
        label: "Personal Staged Skin",
        tag: "Personal",
        active,
        thumbHtml: `<img class="skin-thumb" src="${escapeHtml(personalUrl)}" alt="Personal Staged Skin" />`,
        onActivate: () => this.deps.onSelectPersonal(),
      });
    }

    for (const item of customSkins) {
      const active =
        resolved.selection === "custom" && resolved.customId === item.id;
      cards.push({
        key: `custom:${item.id}`,
        label: item.label,
        tag: "Custom",
        active,
        removableId: item.id,
        thumbHtml: `<img class="skin-thumb" src="${escapeHtml(item.dataUrl)}" alt="${escapeHtml(item.label)}" />`,
        onActivate: () => this.deps.onSelectCustom(item.id),
      });
    }

    const filtered = q
      ? cards.filter(
          (c) =>
            c.label.toLowerCase().includes(q) || c.tag.toLowerCase().includes(q)
        )
      : cards;

    if (!filtered.length) {
      this.deps.gridEl.innerHTML = `<div class="empty">No skins match "${escapeHtml(this.searchQuery)}".</div>`;
      return;
    }

    this.deps.gridEl.innerHTML = filtered
      .map(
        (card) => `
          <div class="skin-card ${card.active ? "active" : ""}" data-skin-card="${escapeHtml(card.key)}" role="button" tabindex="0" aria-pressed="${card.active ? "true" : "false"}">
            <div class="skin-thumb-wrap">${card.thumbHtml}</div>
            <div class="skin-card-foot">
              <div class="skin-card-info">
                <div class="skin-card-name" title="${escapeHtml(card.label)}">${escapeHtml(card.label)}</div>
                <div class="skin-card-tag">${escapeHtml(card.tag)}${card.active ? " · Active" : ""}</div>
              </div>
              ${
                card.removableId
                  ? `<button class="q-btn skin-remove-btn" data-skin-remove="${escapeHtml(card.removableId)}" title="Remove saved custom skin">Remove</button>`
                  : ""
              }
            </div>
          </div>
        `
      )
      .join("");

    const cardByKey = new Map(filtered.map((c) => [c.key, c]));
    this.deps.gridEl
      .querySelectorAll<HTMLElement>("[data-skin-card]")
      .forEach((el) => {
        const card = cardByKey.get(el.dataset.skinCard ?? "");
        if (!card) return;
        el.onclick = () => card.onActivate();
        el.onkeydown = (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            card.onActivate();
          }
        };
      });

    this.deps.gridEl
      .querySelectorAll<HTMLButtonElement>("[data-skin-remove]")
      .forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const id = btn.dataset.skinRemove;
          if (id) void this.deps.onRemoveCustom(id);
        };
      });
  }
}

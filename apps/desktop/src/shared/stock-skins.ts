import type { KeyValueStore } from "@carozerra/core";

export type DesktopBuiltInSkinId = "silver" | "gunmetal" | "svg";
export type DesktopSkinSelection = DesktopBuiltInSkinId | "custom" | "personal";

export const DESKTOP_SKIN_KEY = "ui:stockSkin";
export const DESKTOP_CUSTOM_SKIN_KEY = "ui:customSkin";
export const DESKTOP_CUSTOM_SKIN_ID_KEY = "ui:customSkinId";
export const DESKTOP_CUSTOM_SKINS_KEY = "ui:customSkins";
export const DEFAULT_DESKTOP_STORE_SKIN: DesktopBuiltInSkinId = "silver";

export type DesktopCustomSkinMime = "image/png" | "image/jpeg" | "image/webp";

export interface SavedCustomSkinMeta {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly mime: DesktopCustomSkinMime;
  readonly createdAt: number;
}

export interface SavedCustomSkinItem extends SavedCustomSkinMeta {
  readonly dataUrl: string;
}

export interface DesktopStockSkinSpec {
  readonly id: DesktopBuiltInSkinId;
  readonly label: string;
  readonly url: string | null;
}

export const DESKTOP_STOCK_SKINS: readonly DesktopStockSkinSpec[] = [
  {
    id: "silver",
    label: "2000s Silver Chrome",
    url: "./skins/carozerra-silver.webp",
  },
  {
    id: "gunmetal",
    label: "Stealth Gunmetal",
    url: "./skins/carozerra-gunmetal.webp",
  },
  {
    id: "svg",
    label: "Minimal Vector (SVG)",
    url: null,
  },
] as const;

export function isDesktopBuiltInSkinId(
  value: unknown
): value is DesktopBuiltInSkinId {
  return value === "silver" || value === "gunmetal" || value === "svg";
}

export function isDesktopSkinSelection(
  value: unknown
): value is DesktopSkinSelection {
  return (
    isDesktopBuiltInSkinId(value) || value === "custom" || value === "personal"
  );
}

export function getDesktopStockSkin(
  id: DesktopBuiltInSkinId
): DesktopStockSkinSpec {
  return DESKTOP_STOCK_SKINS.find((s) => s.id === id) ?? DESKTOP_STOCK_SKINS[0]!;
}

export function getDesktopSkinLabel(selection: DesktopSkinSelection): string {
  if (selection === "custom") return "Custom Imported Skin";
  if (selection === "personal") return "Personal Staged Skin";
  return getDesktopStockSkin(selection).label;
}

export interface ResolvedDesktopSkin {
  readonly selection: DesktopSkinSelection;
  readonly customId?: string | null;
  readonly label: string;
  readonly url: string | null;
}

/**
 * Resolve which faceplate skin should be displayed on desktop startup or switch.
 * - `BUILD_FLAVOR=store` defaults to **2000s Silver Chrome** (`./skins/carozerra-silver.webp`).
 * - `BUILD_FLAVOR=personal` preserves the staged personal default skin when no explicit choice is saved.
 * - Saved custom skins in `userData/skins/` are matched by `ui:customSkinId` (falling back to
 *   legacy `ui:customSkin` data URLs, then to the default stock skin if deleted/missing).
 */
export function resolveDesktopSkin(
  kvStore: Pick<KeyValueStore, "get">,
  flavor: "store" | "personal",
  personalDefaultUrl: string | null = null,
  savedCustomSkins: readonly Pick<SavedCustomSkinItem, "id" | "label" | "dataUrl">[] = []
): ResolvedDesktopSkin {
  const savedChoice = kvStore.get<string>(DESKTOP_SKIN_KEY);
  const savedCustomId = kvStore.get<string>(DESKTOP_CUSTOM_SKIN_ID_KEY);
  const legacyCustomUrl = kvStore.get<string>(DESKTOP_CUSTOM_SKIN_KEY);

  const matchSavedCustom = () => {
    if (!savedCustomSkins.length) return null;
    if (savedCustomId) {
      const exact = savedCustomSkins.find((s) => s.id === savedCustomId);
      if (exact) return exact;
      return null;
    }
    return savedCustomSkins[0] ?? null;
  };

  if (savedChoice === "personal") {
    if (flavor === "personal" && personalDefaultUrl) {
      return {
        selection: "personal",
        label: "Personal Staged Skin",
        url: personalDefaultUrl,
      };
    }
    const fallback = getDesktopStockSkin(DEFAULT_DESKTOP_STORE_SKIN);
    return { selection: fallback.id, label: fallback.label, url: fallback.url };
  }

  if (savedChoice === "custom") {
    const matched = matchSavedCustom();
    if (matched) {
      return {
        selection: "custom",
        customId: matched.id,
        label: matched.label,
        url: matched.dataUrl,
      };
    }
    if (legacyCustomUrl) {
      return {
        selection: "custom",
        label: "Custom Imported Skin",
        url: legacyCustomUrl,
      };
    }
    if (flavor === "personal" && personalDefaultUrl) {
      return {
        selection: "custom",
        label: "Custom Imported Skin",
        url: personalDefaultUrl,
      };
    }
    const fallback = getDesktopStockSkin(DEFAULT_DESKTOP_STORE_SKIN);
    return { selection: fallback.id, label: fallback.label, url: fallback.url };
  }

  if (isDesktopBuiltInSkinId(savedChoice)) {
    const stock = getDesktopStockSkin(savedChoice);
    return { selection: stock.id, label: stock.label, url: stock.url };
  }

  // No explicit built-in choice saved yet: respect saved custom skin or personal default.
  const firstCustom = matchSavedCustom();
  if (firstCustom) {
    return {
      selection: "custom",
      customId: firstCustom.id,
      label: firstCustom.label,
      url: firstCustom.dataUrl,
    };
  }
  if (legacyCustomUrl) {
    return {
      selection: "custom",
      label: "Custom Imported Skin",
      url: legacyCustomUrl,
    };
  }
  if (flavor === "personal" && personalDefaultUrl) {
    return {
      selection: "custom",
      label: "Custom Imported Skin",
      url: personalDefaultUrl,
    };
  }

  const fallback = getDesktopStockSkin(DEFAULT_DESKTOP_STORE_SKIN);
  return { selection: fallback.id, label: fallback.label, url: fallback.url };
}

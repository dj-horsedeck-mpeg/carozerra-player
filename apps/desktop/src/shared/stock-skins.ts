import type { KeyValueStore } from "@carozerra/core";

export type DesktopBuiltInSkinId = "silver" | "gunmetal" | "svg";
export type DesktopSkinSelection = DesktopBuiltInSkinId | "custom";

export const DESKTOP_SKIN_KEY = "ui:stockSkin";
export const DESKTOP_CUSTOM_SKIN_KEY = "ui:customSkin";
export const DEFAULT_DESKTOP_STORE_SKIN: DesktopBuiltInSkinId = "silver";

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
  return isDesktopBuiltInSkinId(value) || value === "custom";
}

export function getDesktopStockSkin(
  id: DesktopBuiltInSkinId
): DesktopStockSkinSpec {
  return DESKTOP_STOCK_SKINS.find((s) => s.id === id) ?? DESKTOP_STOCK_SKINS[0]!;
}

export function getDesktopSkinLabel(selection: DesktopSkinSelection): string {
  if (selection === "custom") return "Custom Imported Skin";
  return getDesktopStockSkin(selection).label;
}

export interface ResolvedDesktopSkin {
  readonly selection: DesktopSkinSelection;
  readonly label: string;
  readonly url: string | null;
}

/**
 * Resolve which faceplate skin should be displayed on desktop startup or reset.
 * - `BUILD_FLAVOR=store` defaults to **2000s Silver Chrome** (`./skins/carozerra-silver.webp`).
 * - `BUILD_FLAVOR=personal` preserves the staged personal default skin when no explicit choice is saved.
 * - If `"custom"` is selected but no custom data URL exists, falls back cleanly to the default skin.
 */
export function resolveDesktopSkin(
  kvStore: Pick<KeyValueStore, "get">,
  flavor: "store" | "personal",
  personalDefaultUrl: string | null = null
): ResolvedDesktopSkin {
  const savedChoice = kvStore.get<string>(DESKTOP_SKIN_KEY);
  const customUrl = kvStore.get<string>(DESKTOP_CUSTOM_SKIN_KEY);

  if (savedChoice === "custom") {
    if (customUrl) {
      return {
        selection: "custom",
        label: "Custom Imported Skin",
        url: customUrl,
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

  // No explicit built-in choice saved yet: respect legacy custom skin or personal default.
  if (customUrl) {
    return {
      selection: "custom",
      label: "Custom Imported Skin",
      url: customUrl,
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

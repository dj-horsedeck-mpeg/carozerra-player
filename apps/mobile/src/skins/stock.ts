export type BuiltInSkinId = "silver" | "gunmetal" | "svg";
export type MobileSkinChoice = BuiltInSkinId | "custom";

export const STOCK_SKIN_STORAGE_KEY = "carozerra.mobile.stockSkin.v1";
export const DEFAULT_BUILT_IN_SKIN: BuiltInSkinId = "silver";

export interface StockSkinDescriptor {
  readonly id: BuiltInSkinId;
  readonly label: string;
  readonly fileName: string | null;
  readonly maxBytes: number | null;
}

export const STOCK_SKINS: readonly StockSkinDescriptor[] = [
  {
    id: "silver",
    label: "2000s Silver Chrome",
    fileName: "carozerra-silver.webp",
    maxBytes: 256 * 1024,
  },
  {
    id: "gunmetal",
    label: "Stealth Gunmetal",
    fileName: "carozerra-gunmetal.webp",
    maxBytes: 256 * 1024,
  },
  {
    id: "svg",
    label: "Minimal Vector (SVG)",
    fileName: null,
    maxBytes: null,
  },
] as const;

export function isBuiltInSkinId(value: unknown): value is BuiltInSkinId {
  return value === "silver" || value === "gunmetal" || value === "svg";
}

export function isMobileSkinChoice(value: unknown): value is MobileSkinChoice {
  return isBuiltInSkinId(value) || value === "custom";
}

export function getStockSkinDescriptor(id: BuiltInSkinId): StockSkinDescriptor {
  return STOCK_SKINS.find((entry) => entry.id === id) ?? STOCK_SKINS[0]!;
}

export function getStockSkinLabel(id: BuiltInSkinId): string {
  return getStockSkinDescriptor(id).label;
}

export function parseStoredSkinChoice(raw: string | null): MobileSkinChoice {
  if (!raw) return DEFAULT_BUILT_IN_SKIN;
  const trimmed = raw.trim();
  if (isMobileSkinChoice(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { version?: unknown; choice?: unknown };
    if (parsed && parsed.version === 1 && isMobileSkinChoice(parsed.choice)) {
      return parsed.choice;
    }
  } catch {
    // Ignore malformed value and fall back to default built-in skin.
  }
  return DEFAULT_BUILT_IN_SKIN;
}

export interface SkinChoiceStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

/**
 * Persist only the non-sensitive skin choice in AsyncStorage (never SecureStore).
 */
export async function loadSkinChoice(
  storage: SkinChoiceStorage
): Promise<MobileSkinChoice> {
  try {
    const raw = await storage.getItem(STOCK_SKIN_STORAGE_KEY);
    return parseStoredSkinChoice(raw);
  } catch {
    return DEFAULT_BUILT_IN_SKIN;
  }
}

export async function saveSkinChoice(
  choice: MobileSkinChoice,
  storage: SkinChoiceStorage
): Promise<void> {
  await storage.setItem(
    STOCK_SKIN_STORAGE_KEY,
    JSON.stringify({ version: 1, choice })
  );
}

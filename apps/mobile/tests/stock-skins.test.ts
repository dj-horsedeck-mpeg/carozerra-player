import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_BUILT_IN_SKIN,
  STOCK_SKINS,
  STOCK_SKIN_STORAGE_KEY,
  getStockSkinDescriptor,
  getStockSkinLabel,
  loadSkinChoice,
  parseStoredSkinChoice,
  saveSkinChoice,
  type SkinChoiceStorage,
} from "../src/skins/stock";

function createMemoryStorage(): SkinChoiceStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
  };
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

describe("built-in stock skins", () => {
  it("defaults to 2000s Silver Chrome and includes gunmetal and SVG fallback", () => {
    expect(DEFAULT_BUILT_IN_SKIN).toBe("silver");
    expect(STOCK_SKINS.map((s) => s.id)).toEqual(["silver", "gunmetal", "svg"]);
    expect(getStockSkinLabel("silver")).toBe("2000s Silver Chrome");
    expect(getStockSkinLabel("gunmetal")).toBe("Stealth Gunmetal");
    expect(getStockSkinLabel("svg")).toBe("Minimal Vector (SVG)");
    expect(getStockSkinDescriptor("svg").fileName).toBeNull();
  });

  it("persists built-in skin choice in AsyncStorage-compatible storage and handles corruption", async () => {
    const storage = createMemoryStorage();
    expect(await loadSkinChoice(storage)).toBe("silver");

    await saveSkinChoice("gunmetal", storage);
    expect(storage.map.has(STOCK_SKIN_STORAGE_KEY)).toBe(true);
    expect(await loadSkinChoice(storage)).toBe("gunmetal");

    await saveSkinChoice("svg", storage);
    expect(await loadSkinChoice(storage)).toBe("svg");

    await saveSkinChoice("custom", storage);
    expect(await loadSkinChoice(storage)).toBe("custom");

    storage.map.set(STOCK_SKIN_STORAGE_KEY, "{not valid json");
    expect(await loadSkinChoice(storage)).toBe("silver");

    storage.map.set(
      STOCK_SKIN_STORAGE_KEY,
      JSON.stringify({ version: 1, choice: "pioneer" })
    );
    expect(await loadSkinChoice(storage)).toBe("silver");
    expect(parseStoredSkinChoice("gunmetal")).toBe("gunmetal");
    expect(parseStoredSkinChoice(null)).toBe("silver");
  });

  it("ships valid, store-safe WebP binaries under 256 KiB in packages/faceplate/assets/skins", () => {
    const dir = path.resolve(__dirname, "../../../packages/faceplate/assets/skins");
    for (const skin of STOCK_SKINS) {
      if (!skin.fileName) continue;
      const file = path.join(dir, skin.fileName);
      expect(fs.existsSync(file)).toBe(true);
      const bytes = new Uint8Array(fs.readFileSync(file));
      expect(bytes.byteLength).toBeGreaterThan(10_000);
      expect(bytes.byteLength).toBeLessThanOrEqual(skin.maxBytes!);
      expect(isWebp(bytes)).toBe(true);
    }
  });
});

import { describe, expect, it } from "vitest";
import type { KeyValueStore } from "@carozerra/core";
import {
  DEFAULT_DESKTOP_STORE_SKIN,
  DESKTOP_CUSTOM_SKIN_KEY,
  DESKTOP_SKIN_KEY,
  DESKTOP_STOCK_SKINS,
  getDesktopSkinLabel,
  resolveDesktopSkin,
} from "../shared/stock-skins.js";

function memoryKv(initial: Record<string, unknown> = {}): KeyValueStore {
  const map = new Map<string, unknown>(Object.entries(initial));
  return {
    get: <T>(k: string) => (map.has(k) ? (map.get(k) as T) : null),
    set: <T>(k: string, v: T) => {
      map.set(k, v);
    },
    del: (k: string) => {
      map.delete(k);
    },
  };
}

describe("desktop stock skin resolution", () => {
  it("defaults store builds to 2000s Silver Chrome", () => {
    expect(DEFAULT_DESKTOP_STORE_SKIN).toBe("silver");
    expect(DESKTOP_STOCK_SKINS.map((s) => s.id)).toEqual([
      "silver",
      "gunmetal",
      "svg",
    ]);
    const resolved = resolveDesktopSkin(memoryKv(), "store", null);
    expect(resolved).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
  });

  it("supports Stealth Gunmetal and Minimal Vector (SVG) fallback", () => {
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "gunmetal" }), "store")
    ).toEqual({
      selection: "gunmetal",
      label: "Stealth Gunmetal",
      url: "./skins/carozerra-gunmetal.webp",
    });
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "svg" }), "store")
    ).toEqual({
      selection: "svg",
      label: "Minimal Vector (SVG)",
      url: null,
    });
    expect(getDesktopSkinLabel("svg")).toBe("Minimal Vector (SVG)");
  });

  it("supports custom skin URLs and falls back cleanly if custom data is absent", () => {
    const dataUrl = "data:image/webp;base64,UklGRg==";
    expect(
      resolveDesktopSkin(
        memoryKv({
          [DESKTOP_SKIN_KEY]: "custom",
          [DESKTOP_CUSTOM_SKIN_KEY]: dataUrl,
        }),
        "store"
      )
    ).toEqual({
      selection: "custom",
      label: "Custom Imported Skin",
      url: dataUrl,
    });

    // Legacy custom skin without explicit choice stays active
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_CUSTOM_SKIN_KEY]: dataUrl }), "store")
        .selection
    ).toBe("custom");

    // Missing custom image falls back to 2000s Silver Chrome in store builds
    expect(
      resolveDesktopSkin(memoryKv({ [DESKTOP_SKIN_KEY]: "custom" }), "store")
    ).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
  });

  it("preserves personal default skin when no explicit choice is saved", () => {
    const personalUrl = "data:image/png;base64,iVBORw0KGgo=";
    expect(resolveDesktopSkin(memoryKv(), "personal", personalUrl)).toEqual({
      selection: "custom",
      label: "Custom Imported Skin",
      url: personalUrl,
    });
    expect(
      resolveDesktopSkin(
        memoryKv({ [DESKTOP_SKIN_KEY]: "silver" }),
        "personal",
        personalUrl
      )
    ).toEqual({
      selection: "silver",
      label: "2000s Silver Chrome",
      url: "./skins/carozerra-silver.webp",
    });
  });
});

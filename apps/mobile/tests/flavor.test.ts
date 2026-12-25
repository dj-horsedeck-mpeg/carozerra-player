import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

import config, {
  buildExpoConfig,
  resolveBuildFlavor,
  type MobileBuildFlavor,
} from "../app.config";

const appDir = path.resolve(__dirname, "..");
const requireApp = createRequire(path.join(appDir, "package.json"));

const ENV_KEYS = ["BUILD_FLAVOR", "EAS_BUILD", "EAS_BUILD_PROFILE"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) {
  for (const key of ENV_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

import { buildExpoConfig as buildNativeConfig } from "../app.config.js";

describe("native network and manifest hygiene", () => {
  it("allows LAN-only HTTP on iOS and drops risky Android permissions", () => {
    const config = buildNativeConfig({});
    expect(config.ios?.infoPlist?.NSAppTransportSecurity).toEqual({
      NSAllowsLocalNetworking: true,
    });
    expect(config.android?.allowBackup).toBe(false);
    expect(config.android?.blockedPermissions).toEqual(
      expect.arrayContaining([
        "android.permission.SYSTEM_ALERT_WINDOW",
        "android.permission.READ_EXTERNAL_STORAGE",
        "android.permission.WRITE_EXTERNAL_STORAGE",
      ])
    );
  });
});

describe("apps/mobile BUILD_FLAVOR gating", () => {
  it("defaults to store and returns a compliant Expo config", () => {
    const resolved = resolveBuildFlavor({} satisfies Record<string, string | undefined>);
    expect(resolved).toBe<MobileBuildFlavor>("store");

    const cfg = buildExpoConfig({});
    expect(cfg.name).toBe("Carozerra");
    expect(cfg.slug).toBe("carozerra-mobile");
    expect(cfg.orientation).toBe("default");
    expect(cfg.ios?.bundleIdentifier).toBe("com.carozerra.player");
    expect(cfg.android?.package).toBe("com.carozerra.player");
    expect(cfg.ios?.infoPlist?.NSLocalNetworkUsageDescription).toMatch(/local Wi-Fi/i);
    expect(cfg.extra?.buildFlavor).toBe("store");
    expect((cfg as unknown as Record<string, unknown>).personal).toBeUndefined();
  });

  it("rejects unknown flavors", () => {
    expect(() => resolveBuildFlavor({ BUILD_FLAVOR: "production" })).toThrow(/BUILD_FLAVOR/);
    expect(() => buildExpoConfig({ BUILD_FLAVOR: " Store " })).toThrow(/BUILD_FLAVOR/);
  });

  it("allows local personal builds and appends .personal identifiers", () => {
    expect(resolveBuildFlavor({ BUILD_FLAVOR: "personal" })).toBe("personal");
    const cfg = buildExpoConfig({ BUILD_FLAVOR: "personal" });
    expect(cfg.ios?.bundleIdentifier).toBe("com.carozerra.player.personal");
    expect(cfg.android?.package).toBe("com.carozerra.player.personal");
    expect(cfg.extra?.buildFlavor).toBe("personal");
  });

  it("rejects personal flavor inside EAS builds", () => {
    expect(() =>
      resolveBuildFlavor({ BUILD_FLAVOR: "personal", EAS_BUILD: "true" })
    ).toThrow(/EAS/);
    expect(() =>
      resolveBuildFlavor({ BUILD_FLAVOR: "personal", EAS_BUILD_PROFILE: "preview" })
    ).toThrow(/EAS/);
    expect(() =>
      resolveBuildFlavor({ BUILD_FLAVOR: "store", EAS_BUILD_PROFILE: "production" })
    ).not.toThrow();
  });

  it("reads process.env from the default exported config function", () => {
    setEnv({ BUILD_FLAVOR: undefined, EAS_BUILD: undefined, EAS_BUILD_PROFILE: undefined });
    expect(config().extra?.buildFlavor).toBe("store");
    setEnv({ BUILD_FLAVOR: "personal" });
    expect(config().extra?.buildFlavor).toBe("personal");
    setEnv({ BUILD_FLAVOR: "bogus" });
    expect(() => config()).toThrow(/BUILD_FLAVOR/);
  });

  it("declares background audio without microphone or recording permissions", () => {
    const cfg = buildExpoConfig({});
    expect(cfg.plugins).toEqual([
      ["expo-dev-client", { addGeneratedScheme: false }],
      "expo-secure-store",
      [
        "expo-audio",
        {
          enableBackgroundPlayback: true,
          enableBackgroundRecording: false,
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
    ]);
    const serialized = JSON.stringify(cfg);
    expect(serialized).not.toMatch(/clientSecret|apiKey|password/i);
  });

  it("defines store-only EAS profiles (development, preview, production)", () => {
    const eas = JSON.parse(
      fs.readFileSync(path.join(appDir, "eas.json"), "utf8")
    ) as {
      build: Record<
        string,
        { developmentClient?: boolean; distribution?: string; env?: { BUILD_FLAVOR?: string }; android?: { buildType?: string } }
      >;
    };
    expect(Object.keys(eas.build).sort()).toEqual([
      "development",
      "preview",
      "production",
    ]);
    expect(eas.build.development?.developmentClient).toBe(true);
    expect(eas.build.development?.env?.BUILD_FLAVOR).toBe("store");
    expect(eas.build.preview?.env?.BUILD_FLAVOR).toBe("store");
    expect(eas.build.preview?.android?.buildType).toBe("apk");
    expect(eas.build.production?.env?.BUILD_FLAVOR).toBe("store");
    expect(eas.build.production?.android?.buildType).toBe("app-bundle");
    for (const profile of Object.values(eas.build)) {
      expect(profile.env?.BUILD_FLAVOR).toBe("store");
    }
  });

  it("resolves mobile skin assets per flavor and rejects forbidden imports", () => {
    const loadMetro = (flavor: MobileBuildFlavor) => {
      setEnv({ BUILD_FLAVOR: flavor, EAS_BUILD: undefined, EAS_BUILD_PROFILE: undefined });
      const configPath = requireApp.resolve(path.join(appDir, "metro.config.js"));
      delete requireApp.cache[configPath];
      return requireApp(configPath) as {
        resolver: {
          assetExts: string[];
          resolveRequest: (
            ctx: { originModulePath: string; resolveRequest: (c: unknown, n: string, p: string) => string },
            name: string,
            platform: string
          ) => string;
        };
      };
    };

    const storeConfig = loadMetro("store");
    expect(storeConfig.resolver.assetExts).toContain("lkd");
    const fakeCtx = {
      originModulePath: path.join(appDir, "App.tsx"),
      resolveRequest: (_c: unknown, name: string) => name,
    };
    expect(storeConfig.resolver.resolveRequest(fakeCtx, "mobile-skin-assets", "ios")).toBe(
      path.join(appDir, "src/skins/empty.ts")
    );
    expect(() =>
      storeConfig.resolver.resolveRequest(fakeCtx, "node:fs", "ios")
    ).toThrow(/Forbidden mobile dependency/);
    expect(() =>
      storeConfig.resolver.resolveRequest(fakeCtx, "@carozerra/core/personal", "android")
    ).toThrow(/Forbidden mobile dependency/);

    const personalConfig = loadMetro("personal");
    expect(
      personalConfig.resolver.resolveRequest(fakeCtx, "mobile-skin-assets", "android")
    ).toBe(path.join(appDir, "local-assets/index.ts"));

    // Store flavor's empty asset list never enumerates local-assets.
    const emptySource = fs.readFileSync(
      path.join(appDir, "src/skins/empty.ts"),
      "utf8"
    );
    expect(emptySource).toContain("readonly number[]");
  });
});

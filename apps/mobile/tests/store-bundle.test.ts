import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

const appDir = path.resolve(__dirname, "..");
const requireFromApp = createRequire(path.join(appDir, "package.json"));

interface ScanError {
  file: string;
  rule: string;
  detail: string;
}

interface ScanResult {
  ok: boolean;
  errors: ScanError[];
  warnings: string[];
  stats: {
    jsFiles: number;
    mapsChecked: number;
    assets: number;
    platforms: string[];
  };
}

interface StoreScanner {
  scanStoreBundle(options?: {
    distDir?: string;
    appDir?: string;
    release?: boolean;
    requireMaps?: boolean;
    forbidMaps?: boolean;
  }): ScanResult;
  formatReport(result: ScanResult): string;
}

const scanner = requireFromApp(
  path.join(appDir, "scripts/check-store.cjs")
) as StoreScanner;

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length) {
    const root = tempRoots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

interface Fixture {
  root: string;
  distDir: string;
  appDir: string;
  androidJs: string;
  androidMap: string;
  iosJs: string;
  iosMap: string;
  iosPlist: string;
  androidManifest: string;
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function writeMap(
  mapFile: string,
  options: {
    sources?: string[];
    contents?: string[];
  } = {}
): void {
  const sources = options.sources ?? [
    "packages/core/src/mobile.ts",
    "packages\\faceplate\\src\\lkd\\decoder.ts",
    "packages/faceplate/src/svg/mobile-bezel.ts",
    "apps/mobile/App.tsx",
    "node_modules/fflate/esm/browser.js",
  ];
  const contents = options.contents ?? [
    "export * from './queue/queue-engine.js';",
    "export function decodeLkd() { return new Uint8Array(); }",
    "export function buildMobileBezelSvg() { return '<svg></svg>'; }",
    "export default function App() { return null; }",
    "export function gunzipSync() { return new Uint8Array(); }",
  ];
  writeFile(
    mapFile,
    JSON.stringify({
      version: 3,
      file: path.basename(mapFile).replace(/\.map$/, ""),
      sources,
      sourcesContent: contents,
      names: [],
      mappings: "",
    })
  );
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-store-scan-"));
  tempRoots.push(root);
  const distDir = path.join(root, "dist");
  const appDir = path.join(root, "app");

  const androidJs = path.join(
    distDir,
    "android/_expo/static/js/android/entry-android.js"
  );
  const iosJs = path.join(distDir, "ios/_expo/static/js/ios/entry-ios.js");
  writeFile(androidJs, "globalThis.__carozerra = 'android bundle';\n");
  writeFile(iosJs, "globalThis.__carozerra = 'ios bundle';\n");
  const androidMap = `${androidJs}.map`;
  const iosMap = `${iosJs}.map`;
  writeMap(androidMap);
  writeMap(iosMap);

  const iosPlist = path.join(appDir, "ios/Carozerra/Info.plist");
  writeFile(
    iosPlist,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>UIBackgroundModes</key>
  <array><string>audio</string></array>
  <key>NSLocalNetworkUsageDescription</key><string>Connect to your music library</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>`
  );

  const androidManifest = path.join(
    appDir,
    "android/app/src/main/AndroidManifest.xml"
  );
  writeFile(
    androidManifest,
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK"/>
  <application android:allowBackup="false">
    <service
      android:name="expo.modules.audio.service.AudioControlsService"
      android:foregroundServiceType="mediaPlayback"
      android:exported="false">
      <intent-filter>
        <action android:name="androidx.media3.session.MediaSessionService"/>
      </intent-filter>
    </service>
  </application>
</manifest>`
  );

  return {
    root,
    distDir,
    appDir,
    androidJs,
    androidMap,
    iosJs,
    iosMap,
    iosPlist,
    androidManifest,
  };
}

function rules(result: ScanResult): string[] {
  return result.errors.map((error) => error.rule);
}

describe("store bundle scanner", () => {
  it("passes a compliant fixture and formats a concise report", () => {
    const fixture = createFixture();
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.stats).toEqual({
      jsFiles: 2,
      mapsChecked: 2,
      assets: 0,
      platforms: ["android", "ios"],
    });
    const report = scanner.formatReport(result);
    expect(report).toContain("[check-store] PASS");
    expect(report).not.toContain("ERROR");
  });

  it("fails when a required audit source map is missing", () => {
    const fixture = createFixture();
    fs.rmSync(fixture.androidMap);
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("source-map-missing");
  });

  it("fails when map sourcesContent is incomplete", () => {
    const fixture = createFixture();
    writeFile(
      fixture.iosMap,
      JSON.stringify({
        version: 3,
        sources: ["apps/mobile/App.tsx"],
        sourcesContent: [null],
        names: [],
        mappings: "",
      })
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("source-map-missing-content");
  });

  it("fails on Node built-in usage in shared sources and bundle JS", () => {
    for (const moduleName of ["node:fs", "node:crypto", "node:sqlite"]) {
      const fixture = createFixture();
      writeMap(fixture.androidMap, {
        sources: ["apps/mobile/src/bad.ts"],
        contents: [`import * as bad from "${moduleName}"; export default bad;`],
      });
      const result = scanner.scanStoreBundle({
        distDir: fixture.distDir,
        appDir: fixture.appDir,
      });
      expect(result.ok).toBe(false);
      expect(rules(result)).toContain("node-builtin-shared");
    }

    const fixture = createFixture();
    writeFile(fixture.iosJs, 'const fs = require("node:fs");\n');
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("node-builtin-bundle");
  });

  it("fails on Node fflate entry and allows the browser entry", () => {
    const fixture = createFixture();
    writeMap(fixture.androidMap, {
      sources: ["node_modules/fflate/esm/index.mjs"],
      contents: ["export const gzipSync = () => new Uint8Array();"],
    });
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("fflate-node-entry");

    const browserFixture = createFixture();
    writeMap(browserFixture.androidMap, {
      sources: ["node_modules/fflate/esm/browser.js"],
      contents: ["export const gzipSync = () => new Uint8Array();"],
    });
    expect(
      scanner.scanStoreBundle({
        distDir: browserFixture.distDir,
        appDir: browserFixture.appDir,
      }).ok
    ).toBe(true);
  });

  it("fails on web widget reachability", () => {
    const fixture = createFixture();
    writeMap(fixture.iosMap, {
      sources: ["packages/faceplate/src/web/faceplate-widget.ts"],
      contents: ["export class FaceplateWidget {}"],
    });
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("web-widget");
  });

  it("fails on personal paths and private assets", () => {
    const fixture = createFixture();
    writeFile(
      fixture.androidJs,
      'const skin = "local-assets/skin.png";\nconst core = "@carozerra/core/personal";\n'
    );
    writeFile(
      path.join(fixture.distDir, "android/assets/clip.lkd"),
      "synthetic fixture"
    );
    writeFile(
      path.join(fixture.distDir, "ios/assets/pioneer.png"),
      "asset"
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result).filter((rule) => rule === "personal-path").length).toBeGreaterThanOrEqual(1);
    expect(rules(result).filter((rule) => rule === "private-asset").length).toBeGreaterThanOrEqual(2);
  });

  it("fails on Pioneer branding, Pathfinder, yt-dlp and ad-pruning strings", () => {
    const fixture = createFixture();
    writeFile(
      fixture.androidJs,
      'const bad = ["Pioneer DEH-P7600MP", "Pathfinder", "yt-dlp", "ad-pruning"];\n'
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    for (const rule of [
      "brand-pioneer",
      "brand-model",
      "pathfinder",
      "yt-dlp",
      "ad-pruning",
    ]) {
      expect(rules(result)).toContain(rule);
    }
  });

  it("fails on missing iOS background audio and microphone usage", () => {
    const fixture = createFixture();
    writeFile(
      fixture.iosPlist,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>UIBackgroundModes</key>
  <array><string>location</string></array>
  <key>NSMicrophoneUsageDescription</key>
  <string>record audio</string>
</dict></plist>`
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("ios-background-audio");
    expect(rules(result)).toContain("ios-microphone");
  });

  it("fails on missing Android media service and forbidden recording/data-sync permissions", () => {
    const fixture = createFixture();
    writeFile(
      fixture.androidManifest,
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC"/>
  <uses-permission android:name="android.permission.RECORD_AUDIO"/>
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE"/>
  <application/>
</manifest>`
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    for (const rule of [
      "android-foreground-media",
      "android-foreground-service",
      "android-media-service",
      "android-data-sync",
      "android-recording",
    ]) {
      expect(rules(result)).toContain(rule);
    }
  });

  it("forbids audit maps in release mode and allows a map-free release export", () => {
    const fixture = createFixture();
    const withMaps = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
      release: true,
    });
    expect(withMaps.ok).toBe(false);
    expect(rules(withMaps)).toContain("audit-map-shipped");

    fs.rmSync(fixture.androidMap);
    fs.rmSync(fixture.iosMap);
    const release = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
      release: true,
    });
    expect(release.errors).toEqual([]);
    expect(release.ok).toBe(true);
    expect(release.stats.mapsChecked).toBe(0);
  });

  it("requires LAN-only ATS and rejects arbitrary loads", () => {
    const fixture = createFixture();
    writeFile(
      fixture.iosPlist,
      `<plist><dict><key>UIBackgroundModes</key><array><string>audio</string></array>
<key>NSAllowsArbitraryLoads</key><true/></dict></plist>`
    );
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(rules(result)).toContain("ios-local-networking");
    expect(rules(result)).toContain("ios-arbitrary-loads");
  });

  it("rejects dangerous Android permissions, backups and stale exports", () => {
    const fixture = createFixture();
    const manifest = fs.readFileSync(fixture.androidManifest, "utf8");
    writeFile(
      fixture.androidManifest,
      manifest
        .replace('android:allowBackup="false"', 'android:allowBackup="true"')
        .replace(
          "<application",
          '<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/><application'
        )
    );
    writeFile(path.join(fixture.distDir, "_expo/static/js/android/old.hbc"), "x");
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(rules(result)).toEqual(
      expect.arrayContaining([
        "android-dangerous-permission",
        "android-allow-backup",
        "stale-export",
      ])
    );
  });

  it("checks every app plist, dev client, aggregate size and release cleartext", () => {
    const f = createFixture();
    writeFile(path.join(f.appDir, "ios/Second/Info.plist"), `<plist><dict><key>NSAllowsLocalNetworking</key><true/></dict></plist>`);
    writeFile(f.androidJs, "expo-dev-client/index.js" + " ".repeat(1_600_000));
    writeFile(f.androidManifest, fs.readFileSync(f.androidManifest, "utf8").replace("<application", '<application android:usesCleartextTraffic="true"'));
    const result = scanner.scanStoreBundle({ distDir: f.distDir, appDir: f.appDir });
    expect(rules(result)).toEqual(expect.arrayContaining([
      "ios-local-networking", "ios-local-description", "ios-background-audio", "android-cleartext", "bundle-size", "dev-client",
    ]));
  });

  it("allows only the two stock Carozerra WebP skins and rejects unauthorized or oversized assets", () => {
    const stockDir = path.resolve(
      __dirname,
      "../../../packages/faceplate/assets/skins"
    );
    const silverBytes = fs.readFileSync(path.join(stockDir, "carozerra-silver.webp"));
    const gunmetalBytes = fs.readFileSync(path.join(stockDir, "carozerra-gunmetal.webp"));

    // Positive: exact filenames + Metro 32-hex hashed assets with metadata.json ext: webp
    const okFixture = createFixture();
    fs.mkdirSync(path.join(okFixture.distDir, "android/assets"), { recursive: true });
    fs.mkdirSync(path.join(okFixture.distDir, "ios/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(okFixture.distDir, "android/assets/carozerra-silver.webp"),
      silverBytes
    );
    fs.writeFileSync(
      path.join(okFixture.distDir, "android/assets/carozerra-gunmetal.webp"),
      gunmetalBytes
    );
    const hashSilver = "0123456789abcdef0123456789abcdef";
    const hashGunmetal = "fedcba9876543210fedcba9876543210";
    fs.writeFileSync(
      path.join(okFixture.distDir, "ios/assets", hashSilver),
      silverBytes
    );
    fs.writeFileSync(
      path.join(okFixture.distDir, "ios/assets", hashGunmetal),
      gunmetalBytes
    );
    writeFile(
      path.join(okFixture.distDir, "ios/metadata.json"),
      JSON.stringify({
        fileMetadata: {
          ios: {
            bundle: "_expo/static/js/ios/entry-ios.js",
            assets: [
              { path: `assets/${hashSilver}`, ext: "webp" },
              { path: `assets/${hashGunmetal}`, ext: "webp" },
            ],
          },
        },
      })
    );
    const okResult = scanner.scanStoreBundle({
      distDir: okFixture.distDir,
      appDir: okFixture.appDir,
    });
    expect(okResult.errors).toEqual([]);
    expect(okResult.ok).toBe(true);
    expect(okResult.stats.assets).toBe(4);

    // Negative 1: fake/unauthorized .webp image
    const fakeFixture = createFixture();
    fs.mkdirSync(path.join(fakeFixture.distDir, "android/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeFixture.distDir, "android/assets/fake-skin.webp"),
      Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 fake")
    );
    expect(
      rules(
        scanner.scanStoreBundle({
          distDir: fakeFixture.distDir,
          appDir: fakeFixture.appDir,
        })
      )
    ).toContain("unauthorized-asset");

    // Negative 2: renamed copy of an allowlisted stock WebP
    const renamedFixture = createFixture();
    fs.mkdirSync(path.join(renamedFixture.distDir, "android/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(renamedFixture.distDir, "android/assets/other-name.webp"),
      silverBytes
    );
    expect(
      rules(
        scanner.scanStoreBundle({
          distDir: renamedFixture.distDir,
          appDir: renamedFixture.appDir,
        })
      )
    ).toContain("unauthorized-asset");

    // Negative 3: oversized asset (> 256 KiB ceiling)
    const bigFixture = createFixture();
    fs.mkdirSync(path.join(bigFixture.distDir, "android/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(bigFixture.distDir, "android/assets/carozerra-silver.webp"),
      Buffer.alloc(256 * 1024 + 1, 0)
    );
    expect(
      rules(
        scanner.scanStoreBundle({
          distDir: bigFixture.distDir,
          appDir: bigFixture.appDir,
        })
      )
    ).toContain("asset-size-limit");

    // Negative 4: .lkd binary and Pioneer filename stay forbidden
    const bannedFixture = createFixture();
    fs.mkdirSync(path.join(bannedFixture.distDir, "android/assets"), { recursive: true });
    fs.writeFileSync(path.join(bannedFixture.distDir, "android/assets/clip.lkd"), "zLKD");
    fs.writeFileSync(path.join(bannedFixture.distDir, "android/assets/pioneer.webp"), silverBytes);
    expect(
      rules(
        scanner.scanStoreBundle({
          distDir: bannedFixture.distDir,
          appDir: bannedFixture.appDir,
        })
      )
    ).toEqual(expect.arrayContaining(["private-asset"]));
  });

  it("fails when a platform export is missing", () => {
    const fixture = createFixture();
    fs.rmSync(path.join(fixture.distDir, "ios"), { recursive: true, force: true });
    const result = scanner.scanStoreBundle({
      distDir: fixture.distDir,
      appDir: fixture.appDir,
    });
    expect(result.ok).toBe(false);
    expect(rules(result)).toContain("platform-export-missing");
  });
});

#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const APP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "../..");
const STOCK_SKIN_DIR = path.join(REPO_ROOT, "packages", "faceplate", "assets", "skins");
const STOCK_SKIN_MAX_BYTES = 256 * 1024;
const STOCK_SKIN_SPECS = [
  { fileName: "carozerra-silver.webp", maxBytes: STOCK_SKIN_MAX_BYTES },
  { fileName: "carozerra-gunmetal.webp", maxBytes: STOCK_SKIN_MAX_BYTES },
];
const METRO_HASH_NAME_RE = /^[a-f0-9]{32}$/i;
const ASSET_EXT_RE = /\.(?:png|jpg|jpeg|webp|gif|svg|ttf|otf|woff|woff2|bmp|ico|heic|heif)$/i;

const NODE_BUILTIN_NAMES = [
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "test",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
];

const NODE_BUILTIN_IMPORT_RE = new RegExp(
  `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s+)["'](?:node:)?(?:${NODE_BUILTIN_NAMES.map(
    (name) => name.replace("/", "\\/")
  ).join("|")})["']`
);
const NODE_SCHEME_RE = /\bnode:[a-z_][a-z0-9_]*/i;
const NODE_HIGH_RISK_RE = /\bnode:(?:fs|crypto|sqlite|path|os|child_process|worker_threads|net|tls|http|https|stream|zlib)\b/i;

const FORBIDDEN_TEXT_RULES = [
  {
    id: "dev-client",
    re: /expo-dev-(?:client|launcher|menu)(?:[\\/@.]|$)|ExpoDevLauncherModule/i,
    message: "Development client code is forbidden in store bundles.",
  },
  {
    id: "brand-pioneer",
    re: /\bpioneer\b/i,
    message: "Pioneer branding is forbidden in the store mobile bundle.",
  },
  {
    id: "brand-model",
    re: /\bDEH-[A-Z0-9][A-Z0-9-]*\b/i,
    message: "Proprietary head-unit model branding is forbidden in the store mobile bundle.",
  },
  {
    id: "pathfinder",
    re: /\bpathfinder\b/i,
    message: "Pathfinder session/scraping code is forbidden in the store mobile bundle.",
  },
  {
    id: "yt-dlp",
    re: /yt[-_ ]?dlp/i,
    message: "yt-dlp extraction code is forbidden in the store mobile bundle.",
  },
  {
    id: "ad-pruning",
    re: /\bad[-_ ]?prun(?:e|ing)\b|\bprune[-_ ]?ads?\b|\badPruning\b/i,
    message: "Ad-pruning logic is forbidden in the store mobile bundle.",
  },
  {
    id: "personal-path",
    re: /\blocal-assets\b|\breferences[\\/]+aura\b|\bpackages[\\/]+core[\\/]+src[\\/]+personal\b|@carozerra[\\/]+core[\\/]+personal/i,
    message: "Personal-only paths/assets are forbidden in the store mobile bundle.",
  },
  {
    id: "web-widget",
    re: /\bfaceplate-widget\b|\bFaceplateWidget\b|packages[\\/]+faceplate[\\/]+src[\\/]+web[\\/]/i,
    message: "The web faceplate widget must stay unreachable from the mobile bundle.",
  },
];

const BANNED_ASSET_EXTENSIONS = new Set([
  ".lkd",
  ".mp3",
  ".m4a",
  ".aac",
  ".flac",
  ".wav",
  ".ogg",
  ".opus",
  ".aif",
  ".aiff",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
]);

const BANNED_ASSET_NAME_RE =
  /pioneer|deh-|smallest[\s_-]*pixel|local-assets|references\/aura/i;

const ALLOWED_FFLATE_BROWSER_RE =
  /node_modules\/fflate\/(?:esm\/browser\.js|lib\/browser\.(?:cjs|js)|esm\/browser\.mjs)$/i;
const ANY_FFLATE_RE = /(?:^|\/)node_modules\/fflate\/[^?#]+$/i;

function normalizePath(value) {
  return String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/^file:\/\/+\/?/i, "")
    .replace(/[?#].*$/, "");
}

function normalizedSourcePath(value) {
  return normalizePath(value).toLowerCase();
}

function isSharedSourcePath(normalized) {
  const stripped = normalized.replace(/^(?:\.\.\/)+/, "");
  return (
    stripped.includes("/packages/core/") ||
    stripped.startsWith("packages/core/") ||
    stripped.includes("/packages/faceplate/") ||
    stripped.startsWith("packages/faceplate/") ||
    stripped.includes("/apps/mobile/") ||
    stripped.startsWith("apps/mobile/")
  );
}

function isBundleFile(file) {
  const lower = file.toLowerCase();
  return lower.endsWith(".js") || lower.endsWith(".hbc") || lower.endsWith(".jsbundle");
}

function walkFiles(rootDir) {
  const files = [];
  if (!fs.existsSync(rootDir)) return files;
  const stack = [rootDir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  files.sort();
  return files;
}

function toPosixRelative(root, file) {
  return path.relative(root, file).replace(/\\/g, "/");
}

function addError(errors, file, rule, detail) {
  errors.push({
    file,
    rule,
    detail,
  });
}

function checkForbiddenText(errors, file, label, text) {
  if (!text) return;
  for (const rule of FORBIDDEN_TEXT_RULES) {
    if (rule.re.test(text)) {
      addError(errors, file, rule.id, `${label}: ${rule.message}`);
    }
  }
}

function checkSourcePath(errors, mapFile, rawSource) {
  const normalized = normalizedSourcePath(rawSource);
  if (!normalized) return;

  for (const rule of FORBIDDEN_TEXT_RULES) {
    if (rule.re.test(normalized)) {
      addError(errors, mapFile, rule.id, `source path "${rawSource}" is forbidden.`);
    }
  }

  if (ANY_FFLATE_RE.test(normalized)) {
    if (!ALLOWED_FFLATE_BROWSER_RE.test(normalized)) {
      addError(
        errors,
        mapFile,
        "fflate-node-entry",
        `source "${rawSource}" resolves a non-browser fflate entry; use the browser export.`
      );
    }
  }

  if (isSharedSourcePath(normalized)) {
    if (NODE_SCHEME_RE.test(normalized)) {
      addError(
        errors,
        mapFile,
        "node-builtin-source",
        `shared source path "${rawSource}" references a Node built-in.`
      );
    }
  }
}

function isAllowlistedStockSkinSourcePath(normalizedSource) {
  return STOCK_SKIN_SPECS.some((spec) =>
    normalizedSource.endsWith(`/packages/faceplate/assets/skins/${spec.fileName.toLowerCase()}`) ||
    normalizedSource === `packages/faceplate/assets/skins/${spec.fileName.toLowerCase()}`
  );
}

function checkSignedMap(errors, jsFile, mapFile) {
  let raw;
  try {
    raw = fs.readFileSync(mapFile, "utf8");
  } catch (err) {
    addError(errors, mapFile, "source-map-unreadable", `Could not read source map: ${err.message}`);
    return false;
  }
  let map;
  try {
    map = JSON.parse(raw);
  } catch (err) {
    addError(errors, mapFile, "source-map-invalid", `Source map is not valid JSON: ${err.message}`);
    return false;
  }
  if (!map || !Array.isArray(map.sources) || !map.sources.length) {
    addError(errors, mapFile, "source-map-invalid", "Source map has no sources array.");
    return false;
  }
  if (!Array.isArray(map.sourcesContent) || map.sourcesContent.length !== map.sources.length) {
    addError(
      errors,
      mapFile,
      "source-map-missing-content",
      "Source map must embed sourcesContent for every source."
    );
    return false;
  }

  for (let index = 0; index < map.sources.length; index++) {
    const source = map.sources[index];
    const content = map.sourcesContent[index];
    const normalized = normalizedSourcePath(source);

    checkSourcePath(errors, mapFile, source);

    if (typeof content !== "string" || content.length === 0) {
      if (isAllowlistedStockSkinSourcePath(normalized)) {
        // Metro omits sourcesContent for binary static image assets.
        continue;
      }
      addError(
        errors,
        mapFile,
        "source-map-missing-content",
        `Missing sourcesContent for "${source}".`
      );
      continue;
    }

    checkForbiddenText(errors, mapFile, `source "${source}"`, content);
    checkForbiddenText(errors, mapFile, `sourcesContent[${index}]`, content);

    if (isSharedSourcePath(normalized)) {
      if (NODE_SCHEME_RE.test(content)) {
        addError(
          errors,
          mapFile,
          "node-builtin-shared",
          `Reachable shared source "${source}" references a Node built-in.`
        );
      } else if (NODE_BUILTIN_IMPORT_RE.test(content)) {
        addError(
          errors,
          mapFile,
          "node-builtin-shared",
          `Reachable shared source "${source}" imports a Node built-in.`
        );
      }
    }

    if (ANY_FFLATE_RE.test(normalized) && !ALLOWED_FFLATE_BROWSER_RE.test(normalized)) {
      // Already reported by checkSourcePath; content scan below catches node API hints.
    }
  }
  return true;
}

function checkBundleJs(errors, distDir, jsFile) {
  let text;
  try {
    text = fs.readFileSync(jsFile, "utf8");
  } catch (err) {
    addError(errors, jsFile, "bundle-unreadable", `Could not read JS bundle: ${err.message}`);
    return;
  }
  const rel = toPosixRelative(distDir, jsFile);
  checkForbiddenText(errors, rel, "bundle string", text);
  if (NODE_HIGH_RISK_RE.test(text)) {
    addError(
      errors,
      rel,
      "node-builtin-bundle",
      "Emitted JS references a Node built-in module."
    );
  } else if (NODE_BUILTIN_IMPORT_RE.test(text)) {
    addError(
      errors,
      rel,
      "node-builtin-bundle",
      "Emitted JS imports/requires a Node built-in module."
    );
  }
  if (ANY_FFLATE_RE.test(text)) {
    // If a relative fflate source path leaks into the bundle, require browser entry.
    const fflateMatches = text.match(/node_modules\/fflate\/[A-Za-z0-9_./-]+/g) || [];
    for (const match of fflateMatches) {
      if (!ALLOWED_FFLATE_BROWSER_RE.test(match)) {
        addError(
          errors,
          rel,
          "fflate-node-bundle",
          `Emitted JS references non-browser fflate entry "${match}".`
        );
      }
    }
  }
}

function loadStockSkinAllowlist() {
  const byHash = new Map();
  const byFileName = new Map();
  for (const spec of STOCK_SKIN_SPECS) {
    const fullPath = path.join(STOCK_SKIN_DIR, spec.fileName);
    if (!fs.existsSync(fullPath)) continue;
    const data = fs.readFileSync(fullPath);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    const entry = {
      fileName: spec.fileName,
      maxBytes: spec.maxBytes,
      bytes: data.length,
      sha256,
    };
    byHash.set(sha256, entry);
    byFileName.set(spec.fileName.toLowerCase(), entry);
  }
  return { byHash, byFileName };
}

function readExpoAssetExtensions(distDir) {
  const extByRel = new Map();
  for (const platform of ["android", "ios"]) {
    const metaPath = path.join(distDir, platform, "metadata.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const assets = meta?.fileMetadata?.[platform]?.assets;
      if (!Array.isArray(assets)) continue;
      for (const item of assets) {
        if (typeof item?.path === "string" && typeof item?.ext === "string") {
          const rel = `${platform}/${normalizePath(item.path).replace(/^\/+/, "")}`.toLowerCase();
          extByRel.set(rel, item.ext.toLowerCase());
        }
      }
    } catch {
      // Malformed metadata.json is ignored here; asset files are still audited directly.
    }
  }
  return extByRel;
}

function checkAssets(errors, distDir, allFiles) {
  const allowlist = loadStockSkinAllowlist();
  const expoExts = readExpoAssetExtensions(distDir);
  let assets = 0;
  for (const file of allFiles) {
    const rel = toPosixRelative(distDir, file);
    const normalizedRel = rel.toLowerCase();
    const ext = path.extname(normalizedRel);
    const baseName = path.basename(rel);
    if (ext === ".map" || ext === ".json" || isBundleFile(file)) continue;
    if (BANNED_ASSET_EXTENSIONS.has(ext)) {
      addError(
        errors,
        rel,
        "private-asset",
        `Bundled store artifact may not include private media/fixture asset (${ext}).`
      );
      continue;
    }
    if (BANNED_ASSET_NAME_RE.test(normalizedRel)) {
      addError(
        errors,
        rel,
        "private-asset",
        "Bundled artifact path contains a forbidden personal/brand asset name."
      );
      continue;
    }
    const isAssetFile =
      normalizedRel.includes("/assets/") ||
      normalizedRel.startsWith("assets/") ||
      ASSET_EXT_RE.test(normalizedRel);
    if (!isAssetFile) continue;

    assets += 1;
    const data = fs.readFileSync(file);
    const size = data.length;
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    const expoExt = expoExts.get(normalizedRel);

    if (size > STOCK_SKIN_MAX_BYTES) {
      addError(
        errors,
        rel,
        "asset-size-limit",
        `Bundled asset exceeds the ${STOCK_SKIN_MAX_BYTES}-byte ceiling (${size} bytes).`
      );
      continue;
    }

    const byHash = allowlist.byHash.get(sha256);
    if (!byHash) {
      addError(
        errors,
        rel,
        "unauthorized-asset",
        `Unexpected asset "${rel}" is not one of the allowlisted Carozerra stock WebP skins.`
      );
      continue;
    }
    if (size > byHash.maxBytes) {
      addError(
        errors,
        rel,
        "asset-size-limit",
        `Allowlisted asset "${byHash.fileName}" exceeds ${byHash.maxBytes} bytes (${size} bytes).`
      );
      continue;
    }
    if (expoExt && expoExt !== "webp") {
      addError(
        errors,
        rel,
        "unauthorized-asset",
        `Allowlisted stock skin "${byHash.fileName}" must be emitted as webp (got "${expoExt}").`
      );
      continue;
    }
    if (!METRO_HASH_NAME_RE.test(baseName) && baseName.toLowerCase() !== byHash.fileName.toLowerCase()) {
      addError(
        errors,
        rel,
        "unauthorized-asset",
        `Allowlisted stock skin content must use filename "${byHash.fileName}" (got "${baseName}").`
      );
    }
  }
  return assets;
}

function expoJson(bin, args) {
  const { execFileSync } = require("node:child_process");
  const output = execFileSync(process.execPath, [require.resolve(`expo/bin/${bin}`), ...args, "--json"], {
    cwd: APP_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, BUILD_FLAVOR: "store", NODE_ENV: "production" },
  });
  return JSON.parse(output);
}

function checkIos(errors, warnings, appDir) {
  const iosDir = path.join(appDir, "ios");
  if (!fs.existsSync(iosDir) && appDir === APP_ROOT) {
    warnings.push("No native iOS project: checking Expo introspection only. Verify the generated plist on macOS/EAS.");
    const config = expoJson("cli", ["config", "--type", "introspect"]);
    checkPlist(errors, warnings, "Expo iOS introspection", config._internal.modResults.ios.infoPlist);
    return;
  }
  const plistFiles = fs.existsSync(iosDir) ? walkFiles(iosDir).filter(
    (file) => /^(?!Pods\/|build\/)[^/]+\/Info\.plist$/i.test(toPosixRelative(iosDir, file))
  ) : [];
  if (!plistFiles.length) {
    addError(
      errors,
      "ios/Info.plist",
      "ios-native-missing",
      "Generated iOS Info.plist was not found."
    );
    return;
  }
  for (const file of plistFiles) {
    try {
      const plist = require("@expo/plist").default.parse(fs.readFileSync(file, "utf8"));
      checkPlist(errors, warnings, toPosixRelative(appDir, file), plist);
    } catch {
      addError(errors, file, "ios-invalid-plist", "Cannot parse the generated Info.plist.");
    }
  }
}

function checkPlist(errors, warnings, file, plist) {
  if (plist.CFBundleURLTypes?.some(t => t.CFBundleURLSchemes?.some(s => s.startsWith("exp+")))) {
    addError(errors, file, "dev-client", "Development URL scheme is forbidden.");
  }
  const modes = plist.UIBackgroundModes;
  if (!Array.isArray(modes) || !modes.includes("audio")) {
    addError(
      errors,
      file,
      "ios-background-audio",
      "Info.plist UIBackgroundModes must include audio."
    );
  }
  if ("NSMicrophoneUsageDescription" in plist) {
    addError(
      errors,
      file,
      "ios-microphone",
      "Microphone usage description is forbidden in the store mobile config."
    );
  }
  if (!plist.NSLocalNetworkUsageDescription?.trim()) {
    addError(errors, file, "ios-local-description", "A Local Network permission explanation is required.");
  }
  const ats = plist.NSAppTransportSecurity ?? {};
  if (ats.NSAllowsLocalNetworking !== true) {
    addError(
      errors,
      file,
      "ios-local-networking",
      "Info.plist must set NSAllowsLocalNetworking for LAN servers."
    );
  }
  if ([ats, plist].some(obj => Object.keys(obj).some(k => k.startsWith("NSAllowsArbitraryLoads") && obj[k] !== false))) {
    addError(
      errors,
      file,
      "ios-arbitrary-loads",
      "NSAllowsArbitraryLoads is forbidden."
    );
  }
  if (Array.isArray(modes) && modes.some(mode => mode !== "audio")) {
    warnings.push("Info.plist includes additional background modes; review them before release.");
  }
}

function checkAndroid(errors, warnings, appDir) {
  const androidDir = path.join(appDir, "android");
  if (!fs.existsSync(androidDir)) return;
  const manifestFiles = walkFiles(androidDir).filter(
    (file) =>
      path.basename(file) === "AndroidManifest.xml" &&
      !toPosixRelative(androidDir, file).toLowerCase().includes("/build/")
  );
  if (!manifestFiles.length) {
    addError(
      errors,
      "android/app/src/main/AndroidManifest.xml",
      "android-native-missing",
      "Generated Android manifest was not found."
    );
    return;
  }
  const main =
    manifestFiles.find((file) =>
      toPosixRelative(androidDir, file).toLowerCase().endsWith("app/src/main/androidmanifest.xml")
    ) || manifestFiles[0];
  const manifest = fs.readFileSync(main, "utf8");
  const rel = toPosixRelative(appDir, main);
  if (/android:scheme\s*=\s*["']exp\+/.test(manifest)) {
    addError(errors, rel, "dev-client", "Development URL scheme is forbidden.");
  }

  if (!/android\.permission\.FOREGROUND_SERVICE_MEDIA_PLAYBACK/.test(manifest)) {
    addError(
      errors,
      rel,
      "android-foreground-media",
      "Android manifest must declare FOREGROUND_SERVICE_MEDIA_PLAYBACK."
    );
  }
  if (!/android\.permission\.FOREGROUND_SERVICE(?![_A-Z0-9])/.test(manifest)) {
    addError(
      errors,
      rel,
      "android-foreground-service",
      "Android manifest must declare FOREGROUND_SERVICE."
    );
  }
  const mediaServiceRe =
    /<service\b[^>]*foregroundServiceType\s*=\s*["'][^"']*mediaPlayback[^"']*["'][^>]*>/i;
  if (!mediaServiceRe.test(manifest)) {
    addError(
      errors,
      rel,
      "android-media-service",
      "Android manifest must declare a mediaPlayback foreground service."
    );
  }
  const forbidden = [
    ["android-data-sync", /FOREGROUND_SERVICE_DATA_SYNC/, "FOREGROUND_SERVICE_DATA_SYNC is forbidden."],
    ["android-recording", /android\.permission\.RECORD_AUDIO|FOREGROUND_SERVICE_MICROPHONE/, "Audio recording permissions/services are forbidden."],
  ];
  for (const [id, re, detail] of forbidden) {
    if (re.test(manifest)) addError(errors, rel, id, detail);
  }
  for (const tag of manifest.match(/<uses-permission\b[^>]*>/g) || []) {
    if (/tools:node\s*=\s*["']remove["']/.test(tag)) continue;
    const found = tag.match(/SYSTEM_ALERT_WINDOW|VIBRATE|(?:READ|WRITE|MANAGE)_EXTERNAL_STORAGE|READ_MEDIA_(?:AUDIO|IMAGES|VIDEO)/);
    if (found) {
      addError(errors, rel, "android-dangerous-permission", `${found[0]} is forbidden.`);
    }
  }
  if (/android:usesCleartextTraffic\s*=\s*["'](?!false["'])/.test(manifest)) {
    addError(errors, rel, "android-cleartext", "Release cleartext traffic must stay disabled.");
  }
  if (!/android:allowBackup\s*=\s*["']false["']/.test(manifest)) {
    addError(errors, rel, "android-allow-backup", "Android allowBackup must be false.");
  }
  if (/android\.permission\.FOREGROUND_SERVICE_LOCATION/.test(manifest)) {
    warnings.push("Android manifest includes FOREGROUND_SERVICE_LOCATION; review before release.");
  }
}

/**
 * Audit an Expo export `dist` directory against store compliance gates.
 *
 * Default audit mode requires source maps (export with `--source-maps`) and
 * inspects their normalized sources/content plus emitted JS/assets. These
 * audit maps are never shipped: run production/store exports without
 * `--source-maps` and use `--release` to forbid `.map` files in the artifact.
 */
function scanStoreBundle(options = {}) {
  const distDir = path.resolve(options.distDir || path.join(APP_ROOT, "dist"));
  const appDir = path.resolve(options.appDir || APP_ROOT);
  const release = options.release === true;
  const requireMaps = options.requireMaps === undefined ? !release : options.requireMaps;
  const forbidMaps = options.forbidMaps === undefined ? release : options.forbidMaps;

  const errors = [];
  const warnings = [];
  const stats = {
    jsFiles: 0,
    mapsChecked: 0,
    assets: 0,
    platforms: [],
  };

  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    addError(errors, distDir, "dist-missing", "Export directory does not exist.");
    return { ok: false, errors, warnings, stats };
  }

  const allFiles = walkFiles(distDir);
  const mapFiles = allFiles.filter((file) => file.toLowerCase().endsWith(".map"));

  if (forbidMaps && mapFiles.length) {
    for (const file of mapFiles) {
      addError(
        errors,
        toPosixRelative(distDir, file),
        "audit-map-shipped",
        "Audit source maps must never be shipped in a release artifact."
      );
    }
  }

  for (const platform of ["android", "ios"]) {
    const platformDir = path.join(distDir, platform);
    if (!fs.existsSync(platformDir)) {
      addError(
        errors,
        platform,
        "platform-export-missing",
        `Missing ${platform} export directory in dist.`
      );
      continue;
    }
    stats.platforms.push(platform);
    const jsFiles = allFiles.filter(
      (file) =>
        isBundleFile(file) &&
        (file.startsWith(platformDir + path.sep) || file.startsWith(platformDir + "/"))
    );
    if (!jsFiles.length) {
      addError(
        errors,
        platform,
        "bundle-missing",
        `No JS bundle found under dist/${platform}.`
      );
      continue;
    }
    const bytes = jsFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    if (bytes > 1_600_000) addError(errors, platform, "bundle-size", `${bytes} bytes exceeds 1.6 MB.`);
    for (const jsFile of jsFiles) {
      stats.jsFiles += 1;
      const rel = toPosixRelative(distDir, jsFile);
      checkBundleJs(errors, distDir, jsFile);
      const mapFile = `${jsFile}.map`;
      if (requireMaps && !fs.existsSync(mapFile)) {
        addError(
          errors,
          `${rel}.map`,
          "source-map-missing",
          "Missing source map for emitted JS bundle (export with --source-maps)."
        );
      } else if (fs.existsSync(mapFile) && !forbidMaps) {
        if (checkSignedMap(errors, jsFile, mapFile)) stats.mapsChecked += 1;
      }
    }
  }

  for (const file of allFiles) {
    const rel = toPosixRelative(distDir, file);
    if (isBundleFile(file) && !/^(?:android|ios)\//.test(rel)) {
      addError(
        errors,
        rel,
        "stale-export",
        "Bundle outside dist/android and dist/ios; delete dist and re-export."
      );
      checkBundleJs(errors, distDir, file);
    }
  }

  if (!release) {
    for (const mapFile of mapFiles) {
      // Standalone maps not adjacent to a bundle are audited as well.
      const jsSibling = mapFile.slice(0, -4);
      if (!fs.existsSync(jsSibling)) {
        checkSignedMap(errors, jsSibling, mapFile);
      }
    }
  }

  stats.assets = checkAssets(errors, distDir, allFiles);
  if (appDir === APP_ROOT) {
    for (const platform of ["apple", "android"]) {
      const { modules } = expoJson("autolinking", ["resolve", "--platform", platform]);
      for (const mod of modules) {
        if (/^expo-dev-(client|launcher|menu)/.test(mod.packageName)) {
          addError(errors, platform, "dev-client", `${mod.packageName} is autolinked.`);
        }
      }
    }
  }
  checkIos(errors, warnings, appDir);
  checkAndroid(errors, warnings, appDir);
  if (!fs.existsSync(path.join(appDir, "ios")) && !fs.existsSync(path.join(appDir, "android"))) {
    warnings.push(
      "Generated native projects are not present yet; run expo prebuild and rerun the scanner to verify native config."
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
  };
}

function formatReport(result) {
  const lines = [];
  const status = result.ok ? "PASS" : "FAIL";
  lines.push(
    `[check-store] ${status}: ${result.stats.jsFiles} JS bundle(s), ${result.stats.mapsChecked} map(s), ${result.stats.assets} asset(s), platforms: ${
      result.stats.platforms.join(", ") || "none"
    }`
  );
  for (const warning of result.warnings) {
    lines.push(`[check-store] WARN ${warning}`);
  }
  for (const error of result.errors) {
    lines.push(`[check-store] ERROR [${error.rule}] ${error.file}: ${error.detail}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = {
    distDir: path.join(APP_ROOT, "dist"),
    appDir: APP_ROOT,
    release: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--release") {
      args.release = true;
    } else if (arg === "--app-dir" && argv[index + 1]) {
      args.appDir = path.resolve(argv[++index]);
    } else if (!arg.startsWith("--") && argv[index - 1] !== "--app-dir") {
      args.distDir = path.resolve(arg);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = scanStoreBundle(args);
  console.log(formatReport(result));
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) {
  main();
}

module.exports = {
  scanStoreBundle,
  formatReport,
  normalizePath,
  normalizedSourcePath,
  isSharedSourcePath,
  FORBIDDEN_TEXT_RULES,
  NODE_BUILTIN_NAMES,
  STOCK_SKIN_SPECS,
  STOCK_SKIN_MAX_BYTES,
  loadStockSkinAllowlist,
};

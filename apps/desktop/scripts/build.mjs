import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");

const flavor =
  process.env.BUILD_FLAVOR?.trim().toLowerCase() === "personal"
    ? "personal"
    : "store";

fs.mkdirSync(distDir, { recursive: true });

const define = {
  __BUILD_FLAVOR__: JSON.stringify(flavor),
};

const stripPersonalPlugin = {
  name: "strip-personal-in-store",
  setup(build) {
    if (flavor !== "store") return;
    build.onResolve({ filter: /[/\\]personal[/\\]|@carozerra\/core\/personal/ }, (args) => ({
      path: args.path,
      namespace: "store-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "store-stub" }, () => ({
      contents: "export function registerPersonalIpc() {} export function hasPersonalStagedSkin() { return false; } export function registerPersonalProvidersAndAdapters() {}",
      loader: "js",
    }));
  },
};

await Promise.all([
  esbuild.build({
    entryPoints: [path.join(root, "src/main/main.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    outfile: path.join(distDir, "main.cjs"),
    define,
    minifySyntax: true,
    plugins: [stripPersonalPlugin],
    sourcemap: true,
  }),
  esbuild.build({
    entryPoints: [path.join(root, "src/preload/preload.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    outfile: path.join(distDir, "preload.cjs"),
    define,
    minifySyntax: true,
    plugins: [stripPersonalPlugin],
    sourcemap: true,
  }),
  esbuild.build({
    entryPoints: [path.join(root, "src/renderer/renderer.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome130",
    outfile: path.join(distDir, "renderer.js"),
    define,
    minifySyntax: true,
    plugins: [stripPersonalPlugin],
    sourcemap: true,
  }),
]);

fs.copyFileSync(
  path.join(root, "src/renderer/index.html"),
  path.join(distDir, "index.html")
);

const repoRoot = path.resolve(root, "../..");
const sharedStockSkinsDir = path.join(
  repoRoot,
  "packages",
  "faceplate",
  "assets",
  "skins"
);
const distSkinsDir = path.join(distDir, "skins");
fs.mkdirSync(distSkinsDir, { recursive: true });
for (const fileName of ["carozerra-silver.webp", "carozerra-gunmetal.webp"]) {
  const srcSkin = path.join(sharedStockSkinsDir, fileName);
  if (!fs.existsSync(srcSkin)) {
    throw new Error(`Missing stock skin asset: ${srcSkin}`);
  }
  const size = fs.statSync(srcSkin).size;
  if (size > 256 * 1024) {
    throw new Error(`Stock skin asset ${fileName} exceeds 256 KiB (${size} bytes)`);
  }
  fs.copyFileSync(srcSkin, path.join(distSkinsDir, fileName));
}
const localAssetsDir = path.join(root, "local-assets");
const localClipsDir = path.join(localAssetsDir, "clips");

if (flavor === "personal") {
  const refRoot = path.join(repoRoot, "references", "carozerra");
  const refSkinWebp = path.join(refRoot, "web", "pioneer.webp");
  const refSkinPng = path.join(refRoot, "assets", "pioneer.png");
  const refClipsDir = path.join(refRoot, "assets", "clips");

  if (fs.existsSync(refRoot)) {
    fs.mkdirSync(localClipsDir, { recursive: true });
    if (fs.existsSync(refSkinWebp)) {
      fs.copyFileSync(refSkinWebp, path.join(localAssetsDir, "pioneer.webp"));
    } else if (fs.existsSync(refSkinPng)) {
      fs.copyFileSync(refSkinPng, path.join(localAssetsDir, "pioneer.png"));
    }
    if (fs.existsSync(refClipsDir)) {
      const refClips = new Set(
        fs.readdirSync(refClipsDir).filter((f) => /\.lkd$/i.test(f))
      );
      for (const existing of fs.readdirSync(localClipsDir)) {
        if (!refClips.has(existing)) {
          fs.rmSync(path.join(localClipsDir, existing), { force: true });
        }
      }
      for (const file of refClips) {
        fs.copyFileSync(
          path.join(refClipsDir, file),
          path.join(localClipsDir, file)
        );
      }
      console.log(
        `staged personal assets: ${refClips.size} .lkd clips -> apps/desktop/local-assets/`
      );
    }
  }
} else {
  fs.rmSync(localAssetsDir, { recursive: true, force: true });
}

if (flavor === "store") {
  const mainOut = fs.readFileSync(path.join(distDir, "main.cjs"), "utf8");
  const preloadOut = fs.readFileSync(path.join(distDir, "preload.cjs"), "utf8");
  const rendererOut = fs.readFileSync(path.join(distDir, "renderer.js"), "utf8");
  const combined = `${mainOut}\n${preloadOut}\n${rendererOut}`;
  const forbidden = [
    "api-partner.spotify.com",
    "pathfinder/v2",
    "youtubei/v1",
    "personal:spw",
    "personal:ytm",
    "personal:assets",
    "local-assets",
    "pioneer.webp",
    "pioneer.png",
    "SpotifyFreeProvider",
    "YouTubeMusicProvider",
    "yt-dlp",
  ];
  for (const token of forbidden) {
    if (combined.includes(token)) {
      throw new Error(`Store build violation: found "${token}" in bundle`);
    }
  }
}

console.log(`[desktop build] Built BUILD_FLAVOR=${flavor} -> ${distDir}`);

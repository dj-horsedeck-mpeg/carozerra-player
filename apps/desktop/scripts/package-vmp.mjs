import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const desktopPkg = JSON.parse(
  fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8")
);

function loadRepoDotEnv() {
  const envPath = path.join(repoRoot, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (process.env[key]) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadRepoDotEnv();
const flavor =
  process.env.BUILD_FLAVOR?.trim().toLowerCase() === "store"
    ? "store"
    : "personal";

console.log(`[package:vmp] Building @carozerra/desktop (BUILD_FLAVOR=${flavor})...`);
const build = spawnSync(process.execPath, [path.join(__dirname, "build.mjs")], {
  cwd: desktopRoot,
  env: { ...process.env, BUILD_FLAVOR: flavor },
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const electronExe = require("electron");
if (typeof electronExe !== "string" || !fs.existsSync(electronExe)) {
  throw new Error(`Could not locate Castlabs electron binary (${String(electronExe)})`);
}
const electronDist = path.dirname(electronExe);
const outDir = path.join(desktopRoot, "release", "Carozerra");

console.log(`[package:vmp] Staging standalone Electron runtime -> ${outDir}`);
fs.rmSync(outDir, { recursive: true, force: true });
fs.cpSync(electronDist, outDir, { recursive: true });
fs.rmSync(path.join(outDir, "resources", "default_app.asar"), { force: true });

const appDir = path.join(outDir, "resources", "app");
fs.mkdirSync(path.join(appDir, "assets"), { recursive: true });
for (const file of fs.readdirSync(path.join(desktopRoot, "dist"))) {
  if (file.endsWith(".png")) continue;
  fs.cpSync(
    path.join(desktopRoot, "dist", file),
    path.join(appDir, file),
    { recursive: true }
  );
}
const icoSrc = path.join(desktopRoot, "assets", "carozerra.ico");
if (fs.existsSync(icoSrc)) {
  fs.copyFileSync(icoSrc, path.join(appDir, "assets", "carozerra.ico"));
}
if (flavor === "personal") {
  const localAssetsSrc = path.join(desktopRoot, "local-assets");
  if (fs.existsSync(localAssetsSrc)) {
    fs.cpSync(localAssetsSrc, path.join(appDir, "local-assets"), {
      recursive: true,
    });
  }
}
fs.writeFileSync(
  path.join(appDir, "package.json"),
  JSON.stringify(
    {
      name: "carozerra-player",
      productName: "Carozerra",
      version: desktopPkg.version,
      main: "main.cjs",
    },
    null,
    2
  )
);

const pythonCmd = process.env.PYTHON || "python";
const vmpArgs = ["-m", "castlabs_evs.vmp"];
if (process.env.EVS_ACCOUNT_NAME && process.env.EVS_PASSWD) {
  vmpArgs.push("-n");
}
vmpArgs.push("sign-pkg", outDir);

console.log(`[package:vmp] Signing with castlabs_evs.vmp...`);
const sign = spawnSync(pythonCmd, vmpArgs, {
  cwd: repoRoot,
  env: process.env,
  stdio: "inherit",
});
if (sign.status !== 0) {
  console.error("\n[package:vmp] VMP signing did not complete.");
  console.error(
    "If you haven't created/authorized a free castLabs EVS account yet, run:\n" +
      "  python -m castlabs_evs.account signup\n" +
      "  (or set EVS_ACCOUNT_NAME & EVS_PASSWD in your gitignored .env)\n" +
      "Then re-run: pnpm --filter @carozerra/desktop package:vmp"
  );
  process.exit(sign.status ?? 1);
}

fs.writeFileSync(path.join(outDir, ".vmp-signed"), new Date().toISOString());
console.log("[package:vmp] Refreshing Desktop shortcut to VMP-signed build...");
const sc = spawnSync(process.execPath, [path.join(__dirname, "create-shortcut.mjs")], {
  cwd: desktopRoot,
  stdio: "inherit",
});
process.exit(sc.status ?? 0);

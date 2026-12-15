import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8")
);

const extraArgs = process.argv.slice(2);
const personalIdx = extraArgs.indexOf("--personal");
const isPersonal = personalIdx >= 0;
if (personalIdx >= 0) extraArgs.splice(personalIdx, 1);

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

const flavor = isPersonal ? "personal" : "store";
const env = { ...process.env, BUILD_FLAVOR: flavor };
if (isPersonal) {
  loadRepoDotEnv();
  if (process.env.EVS_ACCOUNT_NAME) env.EVS_ACCOUNT_NAME = process.env.EVS_ACCOUNT_NAME;
  if (process.env.EVS_PASSWD) env.EVS_PASSWD = process.env.EVS_PASSWD;
}

const icoPath = path.join(desktopRoot, "assets", "carozerra.ico");
if (!fs.existsSync(icoPath)) {
  const ico = spawnSync(process.execPath, [path.join(__dirname, "make-ico.mjs")], {
    cwd: desktopRoot,
    env,
    stdio: "inherit",
  });
  if (ico.status !== 0) process.exit(ico.status ?? 1);
}

console.log(`[dist:win] Building @carozerra/desktop (BUILD_FLAVOR=${flavor})...`);
const build = spawnSync(process.execPath, [path.join(__dirname, "build.mjs")], {
  cwd: desktopRoot,
  env,
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const electronExe = require("electron");
if (typeof electronExe !== "string" || !fs.existsSync(electronExe)) {
  throw new Error(`Could not locate Electron binary (${String(electronExe)})`);
}
const electronDist = path.dirname(electronExe);
const electronPkg = JSON.parse(
  fs.readFileSync(path.join(path.dirname(electronDist), "package.json"), "utf8")
);
const baseElectronVersion = String(electronPkg.version).replace(/\+.*$/, "");

const releaseDir = isPersonal
  ? path.join(desktopRoot, "release-personal")
  : path.join(desktopRoot, "release");
const setupName = isPersonal
  ? `Carozerra-Personal-Setup-${pkg.version}-x64.exe`
  : `Carozerra-Setup-${pkg.version}-x64.exe`;
const portableName = `Carozerra-Portable-${pkg.version}-x64.exe`;

let configPath = path.join(desktopRoot, "electron-builder.yml");
let tempPersonalConfig = null;

if (isPersonal) {
  const extraResources = [{ from: "assets/carozerra.ico", to: "assets/carozerra.ico" }];
  if (fs.existsSync(path.join(desktopRoot, "local-assets"))) {
    extraResources.push({ from: "local-assets", to: "local-assets" });
  }
  tempPersonalConfig = path.join(os.tmpdir(), `carozerra-eb-personal-${process.pid}.json`);
  fs.writeFileSync(
    tempPersonalConfig,
    JSON.stringify(
      {
        extends: path.join(desktopRoot, "electron-builder.yml"),
        directories: { output: "release-personal", buildResources: "assets" },
        extraResources,
        nsis: {
          oneClick: true,
          perMachine: false,
          allowToChangeInstallationDirectory: false,
          createDesktopShortcut: true,
          createStartMenuShortcut: true,
          shortcutName: "Carozerra",
          artifactName: setupName,
          installerIcon: "assets/carozerra.ico",
          uninstallerIcon: "assets/carozerra.ico",
        },
        afterPack: path.join(__dirname, "after-pack.cjs"),
      },
      null,
      2
    ),
    "utf8"
  );
  configPath = tempPersonalConfig;
}

const builderBin = require.resolve("electron-builder/cli.js");
const builderArgs = [
  builderBin,
  "--config",
  configPath,
  "--win",
  "--x64",
  `-c.electronDist=${electronDist}`,
  `-c.electronVersion=${baseElectronVersion}`,
  ...extraArgs,
];

console.log(
  `[dist:win] Packaging Windows NSIS installer (${flavor}) via electron-builder (Electron ${electronPkg.version})...`
);
const pack = spawnSync(process.execPath, builderArgs, {
  cwd: desktopRoot,
  env,
  stdio: "inherit",
});
if (tempPersonalConfig) {
  fs.rmSync(tempPersonalConfig, { force: true });
}
if (pack.status !== 0) process.exit(pack.status ?? 1);

const artifacts = [setupName, portableName].filter((name) =>
  fs.existsSync(path.join(releaseDir, name))
);

if (!artifacts.length) {
  throw new Error(`Expected installer artifact ${setupName} not found in ${releaseDir}`);
}

const checksumLines = [];
for (const name of artifacts) {
  const filePath = path.join(releaseDir, name);
  const hash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
  checksumLines.push(`${hash}  ${name}`);
  const sizeMb = (fs.statSync(filePath).size / (1024 * 1024)).toFixed(2);
  console.log(`[dist:win] Artifact: ${filePath} (${sizeMb} MB)`);
}

const checksumPath = path.join(releaseDir, "SHA256SUMS.txt");
fs.writeFileSync(checksumPath, checksumLines.join("\n") + "\n", "utf8");
console.log(`[dist:win] Checksums written -> ${checksumPath}`);

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");

if (process.platform !== "win32") {
  console.error("[desktop:shortcut] Windows (.lnk) shortcut creation is only supported on Windows.");
  process.exit(1);
}

const mainCjs = path.join(desktopRoot, "dist", "main.cjs");
if (!fs.existsSync(mainCjs)) {
  console.log("[desktop:shortcut] dist/main.cjs not found, building desktop app first...");
  const build = spawnSync(process.execPath, [path.join(__dirname, "build.mjs")], {
    cwd: desktopRoot,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const icoPath = path.join(desktopRoot, "assets", "carozerra.ico");
if (!fs.existsSync(icoPath)) {
  console.log("[desktop:shortcut] carozerra.ico not found, generating icon...");
  const ico = spawnSync(process.execPath, [path.join(__dirname, "make-ico.mjs")], {
    cwd: desktopRoot,
    stdio: "inherit",
  });
  if (ico.status !== 0) process.exit(ico.status ?? 1);
}

const vmpPkgExe = path.join(desktopRoot, "release", "Carozerra", "electron.exe");
const vmpMarker = path.join(desktopRoot, "release", "Carozerra", ".vmp-signed");
const useVmpPkg = fs.existsSync(vmpPkgExe) && fs.existsSync(vmpMarker);

const electronExe = useVmpPkg ? vmpPkgExe : require("electron");
if (typeof electronExe !== "string" || !fs.existsSync(electronExe)) {
  throw new Error(`Could not locate electron.exe (${String(electronExe)})`);
}

// Resolve current user's Desktop dynamically at runtime without hardcoding personal paths
const psCommand = `
$ErrorActionPreference = 'Stop'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'Carozerra Player.lnk'
$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnkPath)
$sc.TargetPath = $env:CAROZERRA_TARGET
$sc.Arguments = $env:CAROZERRA_ARGS
$sc.WorkingDirectory = $env:CAROZERRA_CWD
$sc.IconLocation = "$($env:CAROZERRA_ICO),0"
$sc.Description = 'Carozerra — Pioneer OEL Music Player'
$sc.Save()
Write-Output $lnkPath
`;

const res = spawnSync(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-Command", psCommand],
  {
    encoding: "utf8",
    env: {
      ...process.env,
      CAROZERRA_TARGET: electronExe,
      CAROZERRA_ARGS: useVmpPkg ? "" : `"${mainCjs}"`,
      CAROZERRA_CWD: repoRoot,
      CAROZERRA_ICO: icoPath,
    },
  }
);

if (res.status !== 0) {
  console.error(res.stderr || res.stdout);
  process.exit(res.status ?? 1);
}

console.log(`[desktop:shortcut] Created shortcut -> ${res.stdout.trim()}`);

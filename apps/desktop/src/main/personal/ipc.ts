import fs from "node:fs";
import path from "node:path";
import { ipcMain } from "electron";
import { ALL_KNOWN_CLIP_FILES } from "@carozerra/faceplate";
import { handleSpwCall } from "./spw-bridge.js";
import { handleYtmCall } from "./ytm-bridge.js";

function resolveLocalAssetsDir(): string {
  for (const candidate of [
    path.resolve(__dirname, "local-assets"),
    path.resolve(__dirname, "../local-assets"),
    path.join(process.resourcesPath, "local-assets"),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(__dirname, "../local-assets");
}

function getStagedClipList(): string[] {
  const clipsDir = path.join(resolveLocalAssetsDir(), "clips");
  if (!fs.existsSync(clipsDir)) return [];
  const onDisk = new Set(
    fs.readdirSync(clipsDir).filter((f) => /\.lkd$/i.test(f))
  );
  const ordered: string[] = [];
  for (const known of ALL_KNOWN_CLIP_FILES) {
    if (onDisk.delete(known)) ordered.push(known);
  }
  const rest = Array.from(onDisk).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...rest];
}

export function hasPersonalStagedSkin(): boolean {
  const assetsDir = resolveLocalAssetsDir();
  return (
    fs.existsSync(path.join(assetsDir, "pioneer.webp")) ||
    fs.existsSync(path.join(assetsDir, "pioneer.png"))
  );
}

export function registerPersonalIpc(): void {
  ipcMain.handle("personal:spw", (_ev, fn: string, args: unknown[]) =>
    handleSpwCall(fn, args)
  );
  ipcMain.handle("personal:ytm", (_ev, fn: string, args: unknown[]) =>
    handleYtmCall(fn, args)
  );

  ipcMain.handle("personal:assets-info", () => {
    const assetsDir = resolveLocalAssetsDir();
    const webp = path.join(assetsDir, "pioneer.webp");
    const png = path.join(assetsDir, "pioneer.png");
    let skinDataUrl: string | null = null;
    if (fs.existsSync(webp)) {
      skinDataUrl = `data:image/webp;base64,${fs.readFileSync(webp).toString("base64")}`;
    } else if (fs.existsSync(png)) {
      skinDataUrl = `data:image/png;base64,${fs.readFileSync(png).toString("base64")}`;
    }
    return {
      skinDataUrl,
      clipFiles: getStagedClipList(),
    };
  });

  ipcMain.handle("personal:read-clip", (_ev, filename: string) => {
    const base = path.basename(String(filename || ""));
    if (!base || !/\.lkd$/i.test(base)) return null;
    const full = path.join(resolveLocalAssetsDir(), "clips", base);
    if (!fs.existsSync(full)) return null;
    return new Uint8Array(fs.readFileSync(full));
  });
}

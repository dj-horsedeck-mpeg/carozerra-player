import { ipcRenderer } from "electron";
import type { CarozerraDesktopBridge } from "../preload.js";

export function attachPersonalPreload(bridge: CarozerraDesktopBridge): void {
  bridge.spwCall = (fn, args = []) => ipcRenderer.invoke("personal:spw", fn, args);
  bridge.ytmCall = (fn, args = []) => ipcRenderer.invoke("personal:ytm", fn, args);
  bridge.personalAssetsInfo = () => ipcRenderer.invoke("personal:assets-info");
  bridge.personalReadClip = (filename) =>
    ipcRenderer.invoke("personal:read-clip", filename);
}

import type { CarozerraDesktopBridge } from "../../../preload/preload.js";

export interface PersonalStagedAssets {
  skinDataUrl: string | null;
  clipFiles: string[];
  readClipBytes: (filename: string) => Promise<Uint8Array | null>;
}

export async function loadPersonalStagedAssets(
  bridge: CarozerraDesktopBridge
): Promise<PersonalStagedAssets | null> {
  if (!bridge.personalAssetsInfo || !bridge.personalReadClip) {
    return null;
  }
  const info = await bridge.personalAssetsInfo().catch(() => null);
  if (!info) return null;
  return {
    skinDataUrl: info.skinDataUrl,
    clipFiles: info.clipFiles,
    readClipBytes: (name) => bridge.personalReadClip!(name),
  };
}

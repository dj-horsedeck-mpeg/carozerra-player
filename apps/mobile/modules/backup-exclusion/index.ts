import { Platform } from "react-native";
import {
  requireOptionalNativeModule,
  type NativeModule,
} from "expo-modules-core";

interface BackupExclusionNativeModule extends NativeModule {
  setExcluded(uri: string): Promise<boolean>;
  isExcluded(uri: string): Promise<boolean>;
}

/**
 * Apple-only local Expo module. Loaded through `requireOptionalNativeModule`
 * on iOS only; Android/web always treat it as unavailable and saved downloads
 * remain disabled there unless an adapter explicitly opts in.
 */
export function getBackupExclusionModule(): BackupExclusionNativeModule | null {
  if (Platform.OS !== "ios") return null;
  try {
    return (
      requireOptionalNativeModule<BackupExclusionNativeModule>(
        "BackupExclusion"
      ) ?? null
    );
  } catch {
    return null;
  }
}

export function isBackupExclusionAvailable(): boolean {
  const native = getBackupExclusionModule();
  return Boolean(native?.setExcluded && native?.isExcluded);
}

/**
 * Mark an app-owned directory as excluded from iCloud backup, then read the
 * flag back. Fails closed if the native module is unavailable or readback
 * does not confirm exclusion.
 */
export async function excludeDirectoryFromBackup(uri: string): Promise<void> {
  const native = getBackupExclusionModule();
  if (!native?.setExcluded || !native?.isExcluded) {
    throw new Error(
      "Backup exclusion module is unavailable; saved downloads are disabled."
    );
  }
  const applied = await native.setExcluded(uri);
  const confirmed = await native.isExcluded(uri);
  if (!applied || !confirmed) {
    throw new Error(
      "Could not confirm iCloud backup exclusion for the saved-library directory."
    );
  }
}

export default {
  isBackupExclusionAvailable,
  excludeDirectoryFromBackup,
};

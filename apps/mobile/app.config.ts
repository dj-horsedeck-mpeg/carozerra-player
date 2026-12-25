import type { ExpoConfig } from "expo/config";

export type MobileBuildFlavor = "store" | "personal";

const BUNDLE_BASE = "com.carozerra.player";

/**
 * Resolve the mobile build flavor. Defaults to `store`, rejects unknown values,
 * and refuses `personal` inside EAS cloud builds (personal assets are local-only).
 */
export function resolveBuildFlavor(
  env: Record<string, string | undefined> = process.env
): MobileBuildFlavor {
  const raw = (env.BUILD_FLAVOR ?? "store").trim();
  if (raw !== "store" && raw !== "personal") {
    throw new Error(
      `Unsupported BUILD_FLAVOR "${raw}" for apps/mobile (expected "store" or "personal").`
    );
  }
  if (raw === "personal" && (env.EAS_BUILD || env.EAS_BUILD_PROFILE)) {
    throw new Error(
      "BUILD_FLAVOR=personal is local-only and cannot be used with EAS builds."
    );
  }
  return raw;
}

export function buildExpoConfig(
  env: Record<string, string | undefined> = process.env
): ExpoConfig {
  const buildFlavor = resolveBuildFlavor(env);
  const bundleId =
    buildFlavor === "personal" ? `${BUNDLE_BASE}.personal` : BUNDLE_BASE;

  return {
    name: "Carozerra",
    slug: "carozerra-mobile",
    version: "0.2.0",
    orientation: "default",
    userInterfaceStyle: "dark",
    scheme: "carozerra",
    ios: {
      bundleIdentifier: bundleId,
      supportsTablet: true,
      infoPlist: {
        NSLocalNetworkUsageDescription:
          "Carozerra connects to your self-hosted music server on the local Wi-Fi network.",
        // Plain HTTP to LAN addresses only; never NSAllowsArbitraryLoads.
        NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      },
    },
    android: {
      package: bundleId,
      allowBackup: false,
      blockedPermissions: [
        "android.permission.SYSTEM_ALERT_WINDOW",
        "android.permission.READ_EXTERNAL_STORAGE",
        "android.permission.WRITE_EXTERNAL_STORAGE",
        "android.permission.VIBRATE",
      ],
    },
    plugins: [
      ["expo-dev-client", { addGeneratedScheme: env.EAS_BUILD_PROFILE === "development" }],
      "expo-secure-store",
      [
        "expo-audio",
        {
          enableBackgroundPlayback: true,
          enableBackgroundRecording: false,
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
    ],
    extra: {
      buildFlavor,
    },
  };
}

export default function config(): ExpoConfig {
  return buildExpoConfig(process.env);
}

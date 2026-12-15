import { describe, expect, it } from "vitest";
import {
  classifyWizardFiles,
  getAutoOpenWizardStep,
  shouldAutoOpenWizard,
} from "../renderer/setup-wizard.js";

describe("First-Run Setup Wizard helpers", () => {
  it("opens automatically only for brand-new unconfigured installs", () => {
    expect(
      shouldAutoOpenWizard({
        isSelftest: false,
        onboardingDone: false,
        hasLocalLibrary: false,
        hasSpotifyClientId: false,
        hasSpotifyToken: false,
        hasCustomSkin: false,
      })
    ).toBe(true);
  });

  it("auto-skips during selftest or when onboarding is already completed", () => {
    expect(
      shouldAutoOpenWizard({
        isSelftest: true,
        onboardingDone: false,
        hasLocalLibrary: false,
        hasSpotifyClientId: false,
        hasSpotifyToken: false,
        hasCustomSkin: false,
      })
    ).toBe(false);

    expect(
      shouldAutoOpenWizard({
        isSelftest: false,
        onboardingDone: true,
        hasLocalLibrary: false,
        hasSpotifyClientId: false,
        hasSpotifyToken: false,
        hasCustomSkin: false,
      })
    ).toBe(false);
  });

  it("auto-skips for existing configured users (library, Spotify, or custom skin)", () => {
    expect(
      shouldAutoOpenWizard({
        isSelftest: false,
        onboardingDone: false,
        hasLocalLibrary: true,
        hasSpotifyClientId: false,
        hasSpotifyToken: false,
        hasCustomSkin: false,
      })
    ).toBe(false);

    expect(
      shouldAutoOpenWizard({
        isSelftest: false,
        onboardingDone: false,
        hasLocalLibrary: false,
        hasSpotifyClientId: true,
        hasSpotifyToken: false,
        hasCustomSkin: false,
      })
    ).toBe(false);

    expect(
      shouldAutoOpenWizard({
        isSelftest: false,
        onboardingDone: false,
        hasLocalLibrary: false,
        hasSpotifyClientId: false,
        hasSpotifyToken: false,
        hasCustomSkin: true,
      })
    ).toBe(false);
  });

  it("classifies dropped .lkd clips and custom skin images", () => {
    const res = classifyWizardFiles([
      "movie1.lkd",
      "CUSTOM.LKD",
      "pioneer.webp",
      "faceplate.PNG",
      "readme.txt",
    ]);
    expect(res.lkdNames).toEqual(["movie1.lkd", "CUSTOM.LKD"]);
    expect(res.imageNames).toEqual(["pioneer.webp", "faceplate.PNG"]);
  });

  it("opens Step 3 post-install Pioneer Look prompt on first store launch without custom skin", () => {
    expect(
      getAutoOpenWizardStep({
        isSelftest: false,
        onboardingDone: true,
        hasLocalLibrary: true,
        hasSpotifyClientId: true,
        hasSpotifyToken: true,
        hasCustomSkin: false,
        flavor: "store",
        storeLookPromptDone: false,
      })
    ).toBe(3);

    expect(
      getAutoOpenWizardStep({
        isSelftest: false,
        onboardingDone: true,
        hasLocalLibrary: true,
        hasSpotifyClientId: true,
        hasSpotifyToken: true,
        hasCustomSkin: false,
        flavor: "store",
        storeLookPromptDone: true,
      })
    ).toBeNull();

    expect(
      getAutoOpenWizardStep({
        isSelftest: false,
        onboardingDone: true,
        hasLocalLibrary: true,
        hasSpotifyClientId: true,
        hasSpotifyToken: true,
        hasCustomSkin: true,
        flavor: "store",
        storeLookPromptDone: false,
      })
    ).toBeNull();
  });
});

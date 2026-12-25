/**
 * Mobile-safe entry point for `@carozerra/faceplate/mobile`.
 *
 * Keeps the DOM canvas renderer, web widget, clip catalog and Node adapters
 * unreachable from React Native Metro bundles.
 */
export * from "./lkd/decoder.js";
export * from "./oel/pixel-font.js";
export * from "./svg/mobile-bezel.js";
export * from "./zip/safe-unzip.js";

/**
 * Runtime-agnostic mobile entry point for `@carozerra/core/mobile`.
 *
 * Exposes only the pure TypeScript domain modules needed by `apps/mobile`
 * (OpenSubsonic, local files, queue engine and faceplate geometry). Keep this
 * graph free of Node built-ins, Electron, DOM globals and personal-only code.
 */
export * from "./providers/types.js";
export * from "./providers/local-music-provider.js";
export * from "./providers/subsonic-provider.js";
export * from "./queue/queue-engine.js";
export * from "./faceplate/geometry.js";

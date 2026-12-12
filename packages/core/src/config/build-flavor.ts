import type { BuildCompliance } from "../providers/types.js";

export type BuildFlavor = "store" | "personal";

/** Normalize build flavor string, defaulting safely to store-compliant mode. */
export function parseBuildFlavor(raw?: string | null): BuildFlavor {
  return raw?.trim().toLowerCase() === "personal" ? "personal" : "store";
}

/** Check whether a provider's compliance level is permitted under the active flavor. */
export function isComplianceAllowed(
  compliance: BuildCompliance,
  flavor: BuildFlavor
): boolean {
  if (flavor === "personal") return true;
  return compliance === "store-safe";
}

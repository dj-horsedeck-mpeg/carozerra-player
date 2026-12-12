export type ClipCategory =
  | "Movies"
  | "Backgrounds"
  | "Stills"
  | "Level Meters"
  | "Color"
  | "MIT Procedural"
  | "Custom";

/**
 * Known upstream carozerra `.lkd` clip filenames grouped by category.
 * Used for categorising runtime-staged `.lkd` clips in BUILD_FLAVOR=personal
 * without embedding any binary payloads in the repository.
 */
export const BUILTIN_CLIP_CATALOG: Readonly<
  Record<"Movies" | "Backgrounds" | "Stills" | "Level Meters" | "Color", readonly string[]>
> = {
  Movies: [
    "movie1.lkd",
    "movie2.lkd",
    "movie3.lkd",
    "movie4.lkd",
    "movie5.lkd",
    "movie6.lkd",
    "movie7.lkd",
    "movie8_f.lkd",
    "movie9_f.lkd",
    "movie10_f.lkd",
    "alt_airship.lkd",
    "alt_diverdolphins.lkd",
    "alt_dragonrider.lkd",
    "alt_metropolis.lkd",
    "alt_waterboard.lkd",
    "alt_wildlife.lkd",
    "alt_wrc.lkd",
  ],
  Backgrounds: [
    "alt_bgv1.lkd",
    "alt_bgv2.lkd",
    "alt_bgv3.lkd",
    "alt_bgv4.lkd",
  ],
  Stills: [
    "still_bgp01.lkd",
    "still_bgp02.lkd",
    "still_bgp03.lkd",
    "still_bgp04.lkd",
    "still_bgp05.lkd",
    "still_bgp06.lkd",
    "still_bgp07.lkd",
    "still_bgp08.lkd",
    "still_bgp09.lkd",
    "still_bgp_f_10.lkd",
    "still_bgp_f_11.lkd",
    "still_bgp_f_12.lkd",
    "still_bgp_f_13.lkd",
    "still_bgp_f_14.lkd",
    "still_bgp_f_15.lkd",
    "still_bgp_f_16.lkd",
    "still_bgp_f_17.lkd",
    "still_bgp_f_18.lkd",
    "alt_still_bgp_e1.lkd",
    "alt_still_bgp_e2.lkd",
    "alt_still_bgp_e3.lkd",
    "alt_still_bgp_e4.lkd",
    "alt_still_bgp_e5.lkd",
  ],
  "Level Meters": [
    "meter_level01.lkd",
    "meter_level02.lkd",
    "meter_level03.lkd",
    "meter_level04.lkd",
    "meter_level05.lkd",
    "meter_level06_f.lkd",
    "meter_level07_f.lkd",
    "alt_meter_li01.lkd",
    "alt_meter_li02.lkd",
    "alt_meter_li03.lkd",
    "alt_meter_li04.lkd",
    "alt_meter_li05.lkd",
    "alt_meter_li06.lkd",
    "alt_meter_li07.lkd",
    "alt_meter_li08.lkd",
  ],
  Color: [
    "color_01_nightcruising.lkd",
    "color_02_greatbarrierreef.lkd",
    "color_03_redplanet.lkd",
    "color_04_island.lkd",
    "color_05_firedragon.lkd",
    "color_06_racingcart.lkd",
    "color_07_motogp.lkd",
    "color_still_bgp01.lkd",
    "color_still_bgp02.lkd",
    "color_still_bgp03.lkd",
    "color_still_bgp04.lkd",
    "color_still_bgp05.lkd",
    "color_still_bgp06.lkd",
    "color_still_bgp07.lkd",
    "color_still_bgp08.lkd",
    "color_still_bgp09.lkd",
    "color_still_bgp10.lkd",
    "color_bgv01.lkd",
    "color_bgv02.lkd",
    "color_bgv03.lkd",
    "color_bgv04.lkd",
    "color_bgv05.lkd",
    "color_bgv06.lkd",
    "color_bgv07.lkd",
  ],
};

export const ALL_KNOWN_CLIP_FILES: readonly string[] = Object.values(
  BUILTIN_CLIP_CATALOG
).flat();

const MIT_PROCEDURAL_FILES = new Set([
  "cyber-horizon.lkd",
  "oel-pulse-waves.lkd",
  "starfield-cruise.lkd",
  "spectrum-cascade.lkd",
  "phosphor-tunnel.lkd",
  "ocean-cruiser.lkd",
]);

export function clipCategoryOf(filename: string): ClipCategory {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  for (const [cat, list] of Object.entries(BUILTIN_CLIP_CATALOG)) {
    if (list.includes(base)) {
      return cat as ClipCategory;
    }
  }
  if (MIT_PROCEDURAL_FILES.has(base)) return "MIT Procedural";
  return "Custom";
}

export function prettyClipName(filename: string): string {
  const base = (filename.split(/[/\\]/).pop() ?? filename).replace(/\.lkd$/i, "");
  return base
    .replace(/^alt_/, "")
    .replace(/^color_\d*_?/, "")
    .replace(/^still_bgp_?[ef]?_?/, "Still ")
    .replace(/^meter_level/, "Meter ")
    .replace(/^meter_li/, "Level ")
    .replace(/_f$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function isColorClipFilename(filename: string): boolean {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  return base.startsWith("color_");
}

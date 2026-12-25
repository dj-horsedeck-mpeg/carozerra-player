import gunmetalSkin from "../../../../packages/faceplate/assets/skins/carozerra-gunmetal.webp";
import silverSkin from "../../../../packages/faceplate/assets/skins/carozerra-silver.webp";
import type { BuiltInSkinId } from "./stock";

export const STOCK_SKIN_ASSETS: Record<Exclude<BuiltInSkinId, "svg">, number> = {
  silver: silverSkin,
  gunmetal: gunmetalSkin,
};

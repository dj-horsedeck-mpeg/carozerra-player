declare module "mobile-skin-assets" {
  /** Static Metro asset IDs from the ignored personal asset bundle (opt-in). */
  const assets: readonly number[];
  export default assets;
}

declare module "*.webp" {
  const asset: number;
  export default asset;
}

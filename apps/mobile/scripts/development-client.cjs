// EAS runs this hook in its disposable checkout, before native autolinking.
if (process.env.EAS_BUILD === "true" && process.env.EAS_BUILD_PROFILE === "development") {
  const fs = require("node:fs");
  const file = require.resolve("../package.json");
  const manifest = require(file);
  manifest.expo.autolinking.exclude = manifest.expo.autolinking.exclude.filter(
    (name) => !name.startsWith("expo-dev-")
  );
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

// Expo SDK 55 omits -output-source-map on a normal map-free export, which
// leaves debug data embedded in Hermes bytecode. Compile the production JS
// explicitly with the React Native project's pinned compiler and -g0 instead.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const app = path.resolve(__dirname, "..");
const out = path.join(app, ".expo/store-release");
const rn = path.dirname(require.resolve("react-native/package.json"));
const compiler = path.dirname(require.resolve("hermes-compiler/package.json", { paths: [rn] }));
const executable = { win32: "win64-bin/hermesc.exe", darwin: "osx-bin/hermesc", linux: "linux64-bin/hermesc" }[process.platform];
const hermesc = path.join(compiler, "hermesc", executable);
const options = {
  cwd: app, stdio: "inherit",
  env: { ...process.env, BUILD_FLAVOR: "store", NODE_ENV: "production" },
};
fs.rmSync(out, { recursive: true, force: true });
for (const platform of ["android", "ios"]) {
  const dir = path.join(out, platform);
  execFileSync(process.execPath, [require.resolve("expo/bin/cli"), "export", "--platform", platform,
    "--no-bytecode", "--output-dir", dir], options);
  const filename = path.join(dir, "metadata.json");
  const metadata = JSON.parse(fs.readFileSync(filename, "utf8"));
  const entry = metadata.fileMetadata[platform];
  if (!entry.bundle.endsWith(".js")) throw new Error(`Unexpected bundle: ${entry.bundle}`);
  const js = path.join(dir, entry.bundle);
  entry.bundle = entry.bundle.replace(/\.js$/, ".hbc");
  const binary = path.join(dir, entry.bundle);
  // Avoid printing entire minified modules for RN-provided globals.
  execFileSync(hermesc, ["-emit-binary", "-O", "-g0", "-w", "-out", binary, js], options);
  fs.unlinkSync(js);
  fs.writeFileSync(filename, JSON.stringify(metadata));
  console.log(`[release] ${platform}: ${fs.statSync(binary).size} bytes`);
}
execFileSync(process.execPath, [path.join(__dirname, "check-store.cjs"), out, "--release"], options);

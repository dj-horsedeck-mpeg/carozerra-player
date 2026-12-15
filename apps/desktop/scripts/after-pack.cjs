const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const FORBIDDEN_DIRS = ["local-assets", "references"];
const FORBIDDEN_FILES = [".env", ".env.local", ".env.production"];

/**
 * electron-builder afterPack hook:
 * 1. Prunes Chromium locales to en-US.pak only (~47 MB uncompressed savings).
 * 2. Verifies zero local-assets, references, or .env files leaked into resources/.
 * 3. Runs optional castLabs VMP signing ONLY when EVS_ACCOUNT_NAME + EVS_PASSWD are set.
 */
module.exports = async function afterPack(context) {
  const appOutDir = context.appOutDir;
  const localesDir = path.join(appOutDir, "locales");

  if (fs.existsSync(localesDir)) {
    let removed = 0;
    for (const entry of fs.readdirSync(localesDir)) {
      if (entry.toLowerCase() === "en-us.pak") continue;
      fs.rmSync(path.join(localesDir, entry), { recursive: true, force: true });
      removed++;
    }
    console.log(`[afterPack] Pruned ${removed} Chromium locale file(s); kept en-US.pak only.`);
  }

  const isPersonal = process.env.BUILD_FLAVOR?.trim().toLowerCase() === "personal";
  const resourcesDir = path.join(appOutDir, "resources");
  if (fs.existsSync(resourcesDir)) {
    for (const dirName of FORBIDDEN_DIRS) {
      if (isPersonal && dirName === "local-assets") continue;
      const target = path.join(resourcesDir, dirName);
      if (fs.existsSync(target)) {
        throw new Error(`Package violation: found forbidden directory ${target}`);
      }
    }
    for (const fileName of FORBIDDEN_FILES) {
      const target = path.join(resourcesDir, fileName);
      if (fs.existsSync(target)) {
        throw new Error(`Package violation: found forbidden file ${target}`);
      }
    }
  }

  const evsUser = process.env.EVS_ACCOUNT_NAME?.trim();
  const evsPass = process.env.EVS_PASSWD?.trim();
  if (evsUser && evsPass && process.env.SKIP_VMP_SIGN !== "1") {
    const pythonCmd = process.env.PYTHON || "python";
    console.log("[afterPack] EVS secrets present — running castlabs_evs.vmp sign-pkg...");
    const sign = spawnSync(
      pythonCmd,
      ["-m", "castlabs_evs.vmp", "-n", "sign-pkg", appOutDir],
      {
        stdio: "inherit",
        env: process.env,
      }
    );
    if (sign.status !== 0) {
      throw new Error(`castlabs_evs.vmp sign-pkg failed with exit code ${sign.status}`);
    }
    fs.writeFileSync(path.join(appOutDir, ".vmp-signed"), new Date().toISOString());
  } else {
    console.log(
      "[afterPack] EVS_ACCOUNT_NAME/EVS_PASSWD not set — skipping optional VMP signing."
    );
  }
};

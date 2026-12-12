import fs from "node:fs";
import path from "node:path";

/**
 * Lightweight zero-dependency `.env` loader for the desktop main process.
 * Reads `<repoRoot>/.env` if present without overriding existing process.env keys
 * and without writing secrets back to any workspace file.
 */
export function loadLocalDotEnv(searchRoots: string[]): void {
  for (const dir of searchRoots) {
    const envPath = path.join(dir, ".env");
    if (!fs.existsSync(envPath)) continue;
    try {
      const raw = fs.readFileSync(envPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        if (process.env[key] !== undefined && process.env[key] !== "") continue;
        let val = trimmed.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        process.env[key] = val;
      }
      return;
    } catch {
      // ignore unreadable .env
    }
  }
}

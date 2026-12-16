import os from "node:os";
import { loadConfig } from "./config.js";
import { queryGet } from "./db.js";
import { startCompanionServer } from "./server.js";

function lanAddresses(): string[] {
  const out: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (!config.musicDirs.length) {
    console.warn(
      "[companion] COMPANION_MUSIC_DIRS is empty — the library will be empty until you set it."
    );
  }
  const server = await startCompanionServer({ config });
  const trackCount =
    queryGet<{ count: number }>(server.app.db, "SELECT COUNT(*) AS count FROM tracks")?.count ?? 0;
  const playlistCount =
    queryGet<{ count: number }>(server.app.db, "SELECT COUNT(*) AS count FROM playlists")?.count ?? 0;
  console.log(`[companion] Carozerra Companion listening on http://${config.host}:${server.port}`);
  console.log(`[companion] OpenSubsonic ${config.apiKey ? "apiKey + " : ""}token/password auth enabled`);
  console.log(`[companion] Library: ${trackCount} tracks, ${playlistCount} playlists (${config.dbPath})`);
  for (const ip of lanAddresses()) {
    console.log(`[companion] LAN URL (phone / CarPlay / Aura): http://${ip}:${server.port}`);
  }

  const shutdown = (): void => {
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`[companion] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

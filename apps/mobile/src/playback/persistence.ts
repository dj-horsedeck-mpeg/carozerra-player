import type { AsyncStoragePort } from "../server/persistence";
import type {
  PersistedPlaybackPosition,
  PersistedPlaybackState,
  PersistedTrackRecord,
  PlaybackPersistencePort,
} from "./controller";

/** Queue order and track records; rewritten only when the queue changes. */
export const PLAYBACK_STORAGE_KEY = "carozerra.mobile.playback.v1";
/** Small cursor/position record written during playback. */
export const PLAYBACK_POSITION_KEY = "carozerra.mobile.playback.position.v1";

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parsePosition(record: Record<string, unknown>): PersistedPlaybackPosition {
  const cursor = Number(record.cursor);
  const positionSeconds = Number(record.positionSeconds);
  return {
    currentId:
      typeof record.currentId === "string" && record.currentId ? record.currentId : null,
    shuffle: record.shuffle === true,
    cursor: Number.isFinite(cursor) && cursor >= 0 ? Math.floor(cursor) : 0,
    positionSeconds:
      Number.isFinite(positionSeconds) && positionSeconds >= 0 ? positionSeconds : 0,
  };
}

function parseTracks(raw: unknown): PersistedTrackRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: PersistedTrackRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = String(record.id ?? "");
    const subsonicId = String(record.subsonicId ?? "");
    if (!id || !subsonicId) continue;
    out.push({
      id,
      title: String(record.title ?? ""),
      artists: Array.isArray(record.artists) ? record.artists.map(String) : [],
      album: String(record.album ?? ""),
      durationMs: Math.max(0, Number(record.durationMs) || 0),
      subsonicId,
      ...(typeof record.suffix === "string" ? { suffix: record.suffix } : {}),
    });
  }
  return out;
}

export function parsePersistedPlayback(raw: string | null): PersistedPlaybackState | null {
  const record = parseObject(raw);
  if (!record || record.version !== 1) return null;
  if (!Array.isArray(record.occurrenceIds) || !Array.isArray(record.trackIds)) {
    return null;
  }
  if (record.occurrenceIds.length !== record.trackIds.length) return null;
  const occurrenceIds = record.occurrenceIds.map((id) => String(id ?? ""));
  const trackIds = record.trackIds.map((id) => String(id ?? ""));
  if (occurrenceIds.some((id) => !id) || trackIds.some((id) => !id)) return null;
  return {
    version: 1,
    occurrenceIds,
    trackIds,
    ...parsePosition(record),
    tracks: parseTracks(record.tracks),
  };
}

export function createAsyncPlaybackPersistence(
  storage: AsyncStoragePort
): PlaybackPersistencePort {
  return {
    async load() {
      const state = parsePersistedPlayback(
        await storage.getItem(PLAYBACK_STORAGE_KEY).catch(() => null)
      );
      if (!state) return null;
      const position = parseObject(
        await storage.getItem(PLAYBACK_POSITION_KEY).catch(() => null)
      );
      if (!position) return state;
      const parsed = parsePosition(position);
      // Occurrence IDs are unique per queue, so a stale record cannot match.
      return parsed.currentId && state.occurrenceIds.includes(parsed.currentId)
        ? { ...state, ...parsed }
        : state;
    },
    async save(state) {
      await storage.removeItem(PLAYBACK_POSITION_KEY);
      await storage.setItem(PLAYBACK_STORAGE_KEY, JSON.stringify(state));
    },
    async savePosition(position) {
      await storage.setItem(PLAYBACK_POSITION_KEY, JSON.stringify(position));
    },
    async clear() {
      await storage.removeItem(PLAYBACK_POSITION_KEY);
      await storage.removeItem(PLAYBACK_STORAGE_KEY);
    },
  };
}

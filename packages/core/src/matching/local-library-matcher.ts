import { cleanTrackTitle, primaryArtist } from "./track-matcher.js";

export interface PlaylistTrackInput {
  id?: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs: number;
  isrc?: string | null;
}

export interface LocalTrackMatchCandidate {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  playable: boolean;
}

export interface MatchedPlaylistEntry {
  source: PlaylistTrackInput;
  local: LocalTrackMatchCandidate;
  score: number;
  durationDiffMs: number;
}

export interface MissingPlaylistEntry {
  source: PlaylistTrackInput;
  reason: string;
}

export interface LocalPlaylistMatchReport {
  playlistName: string;
  total: number;
  matched: MatchedPlaylistEntry[];
  missing: MissingPlaylistEntry[];
}

export type ParsedPlaylistImport =
  | { kind: "spotify-playlist-id"; playlistId: string }
  | { kind: "tracks"; tracks: PlaylistTrackInput[] };

const VARIANT_PATTERNS: Record<string, RegExp> = {
  live: /\blive\b/,
  acoustic: /\bacoustic\b/,
  remix: /\bremix(ed)?\b|\bclub mix\b|\bdub mix\b/,
  instrumental: /\binstrumental\b/,
  karaoke: /\bkaraoke\b/,
  demo: /\bdemo\b/,
  sped: /\bslowed\b|\bsp(ee|e)d up\b|\bnightcore\b|\breverb\b/,
};

const DEFAULT_MAX_DURATION_DIFF_MS = 10_000;

function foldText(s: string): string {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function stripTrailingFeats(s: string): string {
  return s
    .replace(/\s*[([](feat|ft|with)\.?\s[^)\]]*[)\]]/gi, "")
    .replace(/\s+(feat|ft)\.?\s+.+$/i, "")
    .replace(
      /\s*[-–—]\s*(\d{4}\s+)?(remaster(ed)?(\s*\d{4})?|radio edit|single version|album version|explicit|clean|mono|stereo)\b.*$/i,
      ""
    )
    .replace(
      /\s*[([ ](\d{4}\s+)?(remaster(ed)?(\s*\d{4})?|deluxe(\s+edition)?|explicit|clean|radio edit)[^)\]]*[)\]]/gi,
      ""
    )
    .trim();
}

export function normalizeLocalTitle(title: string): string {
  return foldText(stripTrailingFeats(cleanTrackTitle(title)))
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizeLocalArtist(artist: string): string {
  return foldText(artist)
    .replace(/\s+(feat|ft|with)\.?\s+.+$/i, "")
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

function toTokens(s: string): string[] {
  if (!s) return [];
  return s.split(/\s+/).filter(Boolean);
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }
  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      matches++;
    }
  }
  return (2 * matches) / (a.length + b.length - 2);
}

function tokenJaccard(aTokens: string[], bTokens: string[]): number {
  if (!aTokens.length || !bTokens.length) return 0;
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  let hits = 0;
  for (const tok of a) {
    if (b.has(tok)) hits++;
  }
  return Math.max(hits / a.size, (hits / b.size) * 0.92);
}

function textMatchScore(aRaw: string, bRaw: string): number {
  if (!aRaw || !bRaw) return 0;
  if (aRaw === bRaw) return 1;
  const tokScore = tokenJaccard(toTokens(aRaw), toTokens(bRaw));
  const charScore = diceSimilarity(aRaw.replace(/\s+/g, ""), bRaw.replace(/\s+/g, ""));
  return Math.max(tokScore, tokScore * 0.55 + charScore * 0.45);
}

function extractVariants(text: string): Set<string> {
  const folded = foldText(text);
  const out = new Set<string>();
  for (const [k, re] of Object.entries(VARIANT_PATTERNS)) {
    if (re.test(folded)) out.add(k);
  }
  return out;
}

function candidateArtistScore(sourceArtists: string[], localArtistRaw: string): number {
  const localNorm = normalizeLocalArtist(localArtistRaw);
  const localPrimary = normalizeLocalArtist(primaryArtist(localArtistRaw));
  if (!localNorm) return 0;

  let best = 0;
  const joined = normalizeLocalArtist(sourceArtists.join(" "));
  if (joined) {
    best = Math.max(best, textMatchScore(joined, localNorm));
  }
  for (const raw of sourceArtists) {
    const aNorm = normalizeLocalArtist(raw);
    const aPrim = normalizeLocalArtist(primaryArtist(raw));
    if (aNorm) best = Math.max(best, textMatchScore(aNorm, localNorm));
    if (aPrim && localPrimary) {
      best = Math.max(best, textMatchScore(aPrim, localPrimary));
    }
  }
  return best;
}

/**
 * Aurral-style metadata matcher: matches Spotify / external playlist metadata against
 * already-scanned local audio tracks without ripping or downloading from Spotify.
 */
export function matchTracksToLocalLibrary(
  playlistName: string,
  sourceTracks: PlaylistTrackInput[],
  localLibrary: LocalTrackMatchCandidate[],
  options: { maxDurationDiffMs?: number } = {}
): LocalPlaylistMatchReport {
  const maxDurationDiffMs = options.maxDurationDiffMs ?? DEFAULT_MAX_DURATION_DIFF_MS;
  const playableLocal = localLibrary.filter((t) => t.playable);

  const preppedLocal = playableLocal.map((local) => ({
    local,
    normTitle: normalizeLocalTitle(local.title),
    normAlbum: normalizeLocalTitle(local.album),
    variants: extractVariants(`${local.title} ${local.album}`),
  }));

  const matched: MatchedPlaylistEntry[] = [];
  const missing: MissingPlaylistEntry[] = [];

  for (const source of sourceTracks) {
    const srcTitleNorm = normalizeLocalTitle(source.title);
    const srcAlbumNorm = normalizeLocalTitle(source.album ?? "");
    const srcVariants = extractVariants(`${source.title} ${source.album ?? ""}`);

    let bestMatch: MatchedPlaylistEntry | null = null;
    let rejectionHint = "";

    for (const item of preppedLocal) {
      const titleScore = textMatchScore(srcTitleNorm, item.normTitle);
      if (titleScore < 0.65) continue;

      const artistScore = candidateArtistScore(source.artists, item.local.artist);
      if (source.artists.length > 0 && artistScore < 0.45) continue;

      // Version mismatch guard (Live vs Studio, Remix vs Original)
      let variantMismatch = false;
      for (const v of srcVariants) if (!item.variants.has(v)) variantMismatch = true;
      for (const v of item.variants) if (!srcVariants.has(v)) variantMismatch = true;
      if (variantMismatch) {
        if (!rejectionHint) rejectionHint = "Version mismatch (live/remix/acoustic)";
        continue;
      }

      const durationDiffMs =
        source.durationMs > 0 && item.local.durationMs > 0
          ? Math.abs(source.durationMs - item.local.durationMs)
          : 0;
      if (
        source.durationMs > 0 &&
        item.local.durationMs > 0 &&
        durationDiffMs > maxDurationDiffMs
      ) {
        rejectionHint = `Duration mismatch (off by ${Math.round(durationDiffMs / 1000)}s)`;
        continue;
      }

      const durScore =
        source.durationMs > 0 && item.local.durationMs > 0
          ? Math.max(0, 1 - durationDiffMs / maxDurationDiffMs)
          : 0.75;
      const albumBonus =
        srcAlbumNorm && item.normAlbum && textMatchScore(srcAlbumNorm, item.normAlbum) >= 0.85
          ? 0.05
          : 0;

      const score = Math.min(
        1,
        titleScore * 0.48 + artistScore * 0.37 + durScore * 0.15 + albumBonus
      );
      if (score >= 0.72 && (!bestMatch || score > bestMatch.score)) {
        bestMatch = {
          source,
          local: item.local,
          score,
          durationDiffMs,
        };
      }
    }

    if (bestMatch) {
      matched.push(bestMatch);
    } else {
      missing.push({
        source,
        reason: rejectionHint || "Not found in local library",
      });
    }
  }

  return {
    playlistName,
    total: sourceTracks.length,
    matched,
    missing,
  };
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

/**
 * Parse manual import input: either a Spotify playlist URL/URI (resolved via official
 * PKCE Web API metadata), Exportify-style CSV, or plain `Artist - Title` text lines.
 */
export function parsePlaylistMetadataInput(rawInput: string): ParsedPlaylistImport {
  const trimmed = String(rawInput || "").trim();
  const urlMatch =
    trimmed.match(/(?:open\.spotify\.com\/playlist\/|spotify:playlist:)([A-Za-z0-9]{10,})/) ??
    trimmed.match(/^([A-Za-z0-9]{22})$/);
  if (urlMatch?.[1] && !trimmed.includes("\n")) {
    return { kind: "spotify-playlist-id", playlistId: urlMatch[1] };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return { kind: "tracks", tracks: [] };

  const firstFields = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const isCsvHeader =
    firstFields.some((f) => f.includes("track name") || f === "title") &&
    firstFields.some((f) => f.includes("artist"));

  if (isCsvHeader) {
    const titleCol = firstFields.findIndex((f) => f.includes("track name") || f === "title");
    const artistCol = firstFields.findIndex((f) => f.includes("artist"));
    const albumCol = firstFields.findIndex((f) => f.includes("album"));
    const durCol = firstFields.findIndex((f) => f.includes("duration"));
    const isrcCol = firstFields.findIndex((f) => f === "isrc");

    const tracks: PlaylistTrackInput[] = [];
    for (let i = 1; i < lines.length; i++) {
      const row = splitCsvLine(lines[i]!);
      const title = row[titleCol]?.trim();
      const artistRaw = artistCol >= 0 ? row[artistCol]?.trim() ?? "" : "";
      if (!title) continue;
      const durVal = durCol >= 0 ? Number(row[durCol]) : 0;
      const durationMs =
        Number.isFinite(durVal) && durVal > 0
          ? durVal < 1000
            ? Math.round(durVal * 1000)
            : Math.round(durVal)
          : 0;
      tracks.push({
        title,
        artists: artistRaw
          ? artistRaw.split(/[,;]/).map((a) => a.trim()).filter(Boolean)
          : [],
        album: albumCol >= 0 ? row[albumCol] : undefined,
        durationMs,
        isrc: isrcCol >= 0 ? row[isrcCol] || null : null,
      });
    }
    return { kind: "tracks", tracks };
  }

  const tracks: PlaylistTrackInput[] = [];
  for (const line of lines) {
    const sep = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (sep) {
      tracks.push({
        artists: [sep[1]!.trim()],
        title: sep[2]!.trim(),
        durationMs: 0,
      });
    } else {
      const cols = splitCsvLine(line);
      if (cols.length >= 2 && cols[0] && cols[1]) {
        tracks.push({
          title: cols[0],
          artists: [cols[1]],
          album: cols[2],
          durationMs: 0,
        });
      } else {
        tracks.push({ title: line, artists: [], durationMs: 0 });
      }
    }
  }
  return { kind: "tracks", tracks };
}

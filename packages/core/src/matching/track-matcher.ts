/**
 * Soranix-inspired cross-service track matching engine (title/artist/duration/version tags).
 */

export interface MatchWant {
  title: string;
  artist: string;
  album?: string;
  durationMs: number;
}

export interface MatchCandidate {
  videoId: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs: number;
  type?: string; // e.g., MUSIC_VIDEO_TYPE_ATV, OMV, UGC
  artworkUrl?: string;
}

export interface MatchResult {
  best: (MatchCandidate & { score: number }) | null;
  score: number;
  candidates: Array<MatchCandidate & { score: number }>;
}

const VERSION_PATTERNS: Record<string, RegExp> = {
  live: /\blive\b/,
  acoustic: /\bacoustic\b/,
  remix: /\bremix(ed)?\b|\bmix\)/,
  instrumental: /\binstrumental\b/,
  karaoke: /\bkaraoke\b/,
  speed: /\bslowed\b|\bsp(ee|e)d up\b|\bnightcore\b|\breverb\b|\b8d\b/,
  cover: /\bcover\b|\btribute\b/,
  extended: /\bextended\b/,
  demo: /\bdemo\b/,
};

export const MATCH_CONFIDENCE_THRESHOLD = 0.6;

function normalizeText(s: string): string {
  return String(s || "").normalize("NFKC").toLowerCase();
}

function tokenize(s: string): Set<string> {
  const matches = normalizeText(s).match(/[\p{L}\p{N}]+/gu);
  return new Set(matches ?? []);
}

function tokenOverlap(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0;
  let hits = 0;
  for (const tok of a) {
    if (b.has(tok)) hits++;
  }
  return hits / a.size;
}

function extractVersions(s: string): Set<string> {
  const t = normalizeText(s);
  return new Set(
    Object.keys(VERSION_PATTERNS).filter((k) => VERSION_PATTERNS[k]!.test(t))
  );
}

export function cleanTrackTitle(title: string): string {
  return String(title || "")
    .replace(/\s*[([](feat|ft|with)\.?\s[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+(\d{4}\s+)?(remaster(ed)?|radio edit|single version|mono|stereo)\b.*$/i, "")
    .replace(/\s*[([ ](\d{4}\s+)?remaster(ed)?[^)\]]*[)\]]/gi, "")
    .trim();
}

export function primaryArtist(artist: string): string {
  return String(artist || "")
    .split(/\s*(?:,|;|&| x | feat\.? | ft\.? )\s*/i)[0]!
    .trim();
}

/** Score a YouTube Music candidate against a source track (0..1). */
export function scoreTrackMatch(want: MatchWant, cand: MatchCandidate): number {
  const wt = tokenize(cleanTrackTitle(want.title));
  const ct = tokenize(cand.title);
  const titleScore = Math.max(tokenOverlap(wt, ct), tokenOverlap(ct, wt) * 0.9);

  const ownArtists = tokenize((cand.artists || []).join(" "));
  const wa1 = tokenize(primaryArtist(want.artist));
  const waAll = tokenize(want.artist);
  const artOwn = Math.max(tokenOverlap(wa1, ownArtists), tokenOverlap(waAll, ownArtists));
  const inTitle = Math.max(tokenOverlap(wa1, ct), tokenOverlap(waAll, ct));
  const artistScore = want.artist
    ? Math.max(artOwn, inTitle * (/\s[-–—]\s/.test(cand.title) ? 0.9 : 0.4))
    : 0.6;

  let durScore = 0.6;
  if (want.durationMs > 0 && cand.durationMs > 0) {
    const diffSec = Math.abs(want.durationMs - cand.durationMs) / 1000;
    durScore =
      diffSec <= 3
        ? 1
        : diffSec <= 8
          ? 0.85
          : diffSec <= 15
            ? 0.6
            : diffSec <= 30
              ? 0.3
              : 0;
  }

  let score = titleScore * 0.4 + artistScore * 0.3 + durScore * 0.3;

  const wv = extractVersions(`${want.title} ${want.album ?? ""}`);
  const cv = extractVersions(`${cand.title} ${cand.album ?? ""}`);
  for (const v of cv) if (!wv.has(v)) score -= 0.35;
  for (const v of wv) if (!cv.has(v)) score -= 0.2;

  if (!cand.type || /ATV/.test(cand.type)) {
    score += 0.05;
    if (want.artist && ownArtists.size && !artOwn) score -= 0.3;
  } else if (/UGC/.test(cand.type) && !artOwn) {
    score -= 0.1;
  }

  return Math.max(0, Math.min(1, score));
}

export function pickBestMatch(
  want: MatchWant,
  candidates: MatchCandidate[]
): MatchResult {
  const scored = candidates
    .map((c) => ({ ...c, score: scoreTrackMatch(want, c) }))
    .sort((a, b) => b.score - a.score);
  const top = scored[0];
  return {
    best: top && top.score >= MATCH_CONFIDENCE_THRESHOLD ? top : null,
    score: top?.score ?? 0,
    candidates: scored.slice(0, 8),
  };
}

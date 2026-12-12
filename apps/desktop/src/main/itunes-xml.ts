/**
 * Zero-dependency parser for Apple iTunes Music Library.xml / Library.xml (plist XML).
 * Extracts track metadata/locations and user playlists without duplicating audio files.
 */

export interface ItunesXmlTrack {
  trackId: string;
  name: string;
  artist: string;
  album: string;
  durationMs: number;
  location: string;
  filePath: string;
  drmProtected: boolean;
}

export interface ItunesXmlPlaylist {
  name: string;
  trackIds: string[];
}

export interface ItunesXmlLibrary {
  tracks: Map<string, ItunesXmlTrack>;
  playlists: ItunesXmlPlaylist[];
}

function unescapeXml(str: string): string {
  return str
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) =>
      String.fromCharCode(Number.parseInt(h, 16))
    );
}

/** Convert an iTunes `file://localhost/...` URL into a native Windows or POSIX path. */
export function decodeItunesFileLocation(rawLocation: string): string {
  const decoded = decodeURIComponent(unescapeXml(rawLocation.trim()));
  if (!/^file:\/\//i.test(decoded)) return decoded;
  let stripped = decoded.replace(/^file:\/\/localhost/i, "").replace(/^file:\/\//i, "");
  if (/^\/[A-Za-z]:\//.test(stripped)) {
    stripped = stripped.slice(1).replaceAll("/", "\\");
  }
  return stripped;
}

const SYSTEM_PLAYLIST_KEYS = new Set([
  "Master",
  "Music",
  "Movies",
  "TV Shows",
  "Podcasts",
  "Audiobooks",
  "Downloaded",
  "Library",
]);

/** Extract balanced inner content of `<tag>...</tag>` starting from `startIdx`. */
function extractBalancedTag(
  xml: string,
  tag: "dict" | "array",
  fromIdx: number
): { inner: string; endIdx: number } | null {
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "i");
  const openMatch = openRe.exec(xml.slice(fromIdx));
  if (!openMatch) return null;

  const contentStart = fromIdx + openMatch.index + openMatch[0].length;
  const tokenRe = new RegExp(`<(\\/?)${tag}(?:\\s[^>]*)?>`, "gi");
  tokenRe.lastIndex = contentStart;

  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(xml)) !== null) {
    if (m[1] === "/") {
      depth--;
      if (depth === 0) {
        return {
          inner: xml.slice(contentStart, m.index),
          endIdx: m.index + m[0].length,
        };
      }
    } else {
      depth++;
    }
  }
  return null;
}

function extractDictFields(dictXml: string): Record<string, string | boolean | number> {
  const out: Record<string, string | boolean | number> = {};
  const tagRe =
    /<key>([\s\S]*?)<\/key>\s*(?:<(string|integer|date)>([\s\S]*?)<\/\2>|<(true|false)\s*\/>)/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(dictXml)) !== null) {
    const key = unescapeXml(m[1]!.trim());
    if (m[4]) {
      out[key] = m[4] === "true";
    } else if (m[2] === "integer") {
      out[key] = Number.parseInt(m[3]!.trim(), 10) || 0;
    } else {
      out[key] = unescapeXml(m[3] ?? "");
    }
  }
  return out;
}

export function parseItunesLibraryXml(xml: string): ItunesXmlLibrary {
  const tracks = new Map<string, ItunesXmlTrack>();
  const playlists: ItunesXmlPlaylist[] = [];

  // 1. Locate <key>Tracks</key><dict>...</dict>
  const tracksKey = /<key>Tracks<\/key>/i.exec(xml);
  if (tracksKey) {
    const tracksBlock = extractBalancedTag(xml, "dict", tracksKey.index + tracksKey[0].length);
    if (tracksBlock) {
      const body = tracksBlock.inner;
      const entryRe = /<key>(\d+)<\/key>/g;
      let m: RegExpExecArray | null;
      while ((m = entryRe.exec(body)) !== null) {
        const trackId = m[1]!;
        const dict = extractBalancedTag(body, "dict", m.index + m[0].length);
        if (!dict) continue;
        entryRe.lastIndex = dict.endIdx;
        const fields = extractDictFields(dict.inner);
        const location = String(fields.Location ?? "");
        if (!location) continue;
        const filePath = decodeItunesFileLocation(location);
        const kind = String(fields.Kind ?? "");
        const drmProtected =
          Boolean(fields.Protected) ||
          /\.m4p$/i.test(filePath) ||
          /protected/i.test(kind);

        tracks.set(trackId, {
          trackId,
          name: String(fields.Name ?? "Unknown Track"),
          artist: String(fields.Artist ?? ""),
          album: String(fields.Album ?? ""),
          durationMs: Number(fields["Total Time"] ?? 0),
          location,
          filePath,
          drmProtected,
        });
      }
    }
  }

  // 2. Locate <key>Playlists</key><array>...</array>
  const plKey = /<key>Playlists<\/key>/i.exec(xml);
  if (plKey) {
    const plArray = extractBalancedTag(xml, "array", plKey.index + plKey[0].length);
    if (plArray) {
      let cursor = 0;
      while (cursor < plArray.inner.length) {
        const plDict = extractBalancedTag(plArray.inner, "dict", cursor);
        if (!plDict) break;
        cursor = plDict.endIdx;

        const block = plDict.inner;
        const nameMatch = /<key>Name<\/key>\s*<string>([\s\S]*?)<\/string>/i.exec(block);
        if (!nameMatch) continue;
        const name = unescapeXml(nameMatch[1]!.trim());
        if (
          /<key>Master<\/key>\s*<true\s*\/>/i.test(block) ||
          /<key>Distinguished Kind<\/key>/i.test(block) ||
          SYSTEM_PLAYLIST_KEYS.has(name)
        ) {
          continue;
        }

        const ids: string[] = [];
        const itemRe = /<key>Track ID<\/key>\s*<integer>(\d+)<\/integer>/g;
        let im: RegExpExecArray | null;
        while ((im = itemRe.exec(block)) !== null) {
          ids.push(im[1]!);
        }
        if (ids.length) {
          playlists.push({ name, trackIds: ids });
        }
      }
    }
  }

  return { tracks, playlists };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Minimal silent PCM WAV (16-bit mono) for deterministic offline fixtures. */
export function makeWavBytes(durationSeconds = 1, sampleRate = 8000): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const sampleCount = Math.max(1, Math.round(durationSeconds * sampleRate));
  const dataSize = sampleCount * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

// 1x1 transparent PNG
export const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

export interface FixtureLibrary {
  root: string;
  wavTracks: string[];
  cleanup: () => void;
}

export function createFixtureLibrary(): FixtureLibrary {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-companion-"));
  const albumOne = path.join(root, "Artist One", "Album A");
  const albumTwo = path.join(root, "Artist Two", "Album B");
  fs.mkdirSync(albumOne, { recursive: true });
  fs.mkdirSync(albumTwo, { recursive: true });

  const wav = makeWavBytes();
  const first = path.join(albumOne, "Artist One - First.wav");
  const second = path.join(albumOne, "Artist One - Second.wav");
  const only = path.join(albumTwo, "Artist Two - Only.wav");
  fs.writeFileSync(first, wav);
  fs.writeFileSync(second, wav);
  fs.writeFileSync(only, wav);
  // DRM file must be skipped by the scanner.
  fs.writeFileSync(path.join(albumOne, "Protected Song.m4p"), Buffer.from("DRM"));
  // Folder cover for getCoverArt.
  fs.writeFileSync(path.join(albumOne, "cover.png"), TINY_PNG);
  // Sidecar synced lyrics.
  fs.writeFileSync(
    path.join(albumOne, "Artist One - First.lrc"),
    "[00:01.00]Hello from the companion\n[00:03.50]Second lyric line\n"
  );

  const xmlLocation = (filePath: string): string => {
    const normalized = filePath.replaceAll("\\", "/");
    return normalized.startsWith("/")
      ? `file://localhost${normalized}`
      : `file://localhost/${normalized}`;
  };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Tracks</key><dict>
    <key>101</key><dict>
      <key>Track ID</key><integer>101</integer>
      <key>Name</key><string>First</string>
      <key>Artist</key><string>Artist One</string>
      <key>Album</key><string>Album A</string>
      <key>Total Time</key><integer>250</integer>
      <key>Location</key><string>${xmlLocation(first)}</string>
      <key>Kind</key><string>MPEG audio file</string>
    </dict>
    <key>102</key><dict>
      <key>Track ID</key><integer>102</integer>
      <key>Name</key><string>Second</string>
      <key>Artist</key><string>Artist One</string>
      <key>Location</key><string>${xmlLocation(second)}</string>
    </dict>
  </dict>
  <key>Playlists</key><array>
    <dict>
      <key>Name</key><string>Road Trip</string>
      <key>Playlist Items</key><array>
        <dict><key>Track ID</key><integer>101</integer></dict>
        <dict><key>Track ID</key><integer>102</integer></dict>
      </array>
    </dict>
  </array>
</dict></plist>`;
  fs.writeFileSync(path.join(root, "Library.xml"), xml);

  return {
    root,
    wavTracks: [first, second, only],
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

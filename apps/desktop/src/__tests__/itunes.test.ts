import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalMusicProvider, ProviderRegistry, QueueEngine } from "@carozerra/core";
import { decodeItunesFileLocation, parseItunesLibraryXml } from "../main/itunes-xml.js";
import { LocalLibraryService, getCandidateItunesPaths } from "../main/local-library.js";
import { readAudioTags } from "../main/local-tags.js";

function mp4Atom(name: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(name, 4, "latin1");
  payload.copy(out, 8);
  return out;
}

function ilstTextAtom(name: string, text: string): Buffer {
  const txt = Buffer.from(text, "utf8");
  const dataPayload = Buffer.alloc(8 + txt.length);
  dataPayload.writeUInt32BE(1, 0); // UTF-8 type indicator
  txt.copy(dataPayload, 8);
  return mp4Atom(name, mp4Atom("data", dataPayload));
}

/** Build a synthetic minimal valid MP4/M4A file with mvhd + meta/ilst tags (no DRM). */
function createTestM4a(title: string, artist: string, album: string, durationSec = 10): Buffer {
  const mvhdPayload = Buffer.alloc(24);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale
  mvhdPayload.writeUInt32BE(durationSec * 1000, 16); // duration
  const mvhd = mp4Atom("mvhd", mvhdPayload);

  const ilst = mp4Atom(
    "ilst",
    Buffer.concat([
      ilstTextAtom("\xa9nam", title),
      ilstTextAtom("\xa9ART", artist),
      ilstTextAtom("\xa9alb", album),
    ])
  );
  // meta box has 4-byte version/flags prefix before child atoms
  const meta = mp4Atom("meta", Buffer.concat([Buffer.alloc(4), ilst]));
  const udta = mp4Atom("udta", meta);
  const moov = mp4Atom("moov", Buffer.concat([mvhd, udta]));
  const ftyp = mp4Atom("ftyp", Buffer.from("M4A \x00\x00\x00\x00M4A mp42", "latin1"));
  return Buffer.concat([ftyp, moov]);
}

describe("iTunes Media scanning, .m4a tags, XML playlists & .m4p DRM skipping", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
  });

  it("computes Windows and macOS standard iTunes / Apple Music paths", () => {
    const win = getCandidateItunesPaths("C:\\Users\\Demo", "win32");
    expect(win.musicDirs[0]).toContain(path.join("Music", "iTunes", "iTunes Media", "Music"));
    expect(win.musicDirs[1]).toContain(path.join("Music", "Apple Music", "Media", "Music"));

    const mac = getCandidateItunesPaths("/Users/demo", "darwin");
    expect(mac.musicDirs[0]).toBe("/Users/demo/Music/iTunes/iTunes Media/Music");
    expect(mac.musicDirs[1]).toBe("/Users/demo/Music/Music/Media.localized/Music");
  });

  it("reads .m4a atom tags and flags .m4p FairPlay DRM files as unplayable", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-m4a-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const m4aPath = path.join(tmp, "track.m4a");
    fs.writeFileSync(m4aPath, createTestM4a("Pacific Coast", "Kavinsky", "OutRun", 180));
    const m4aTags = readAudioTags(m4aPath, false);
    expect(m4aTags.playable).toBe(true);
    expect(m4aTags.drmProtected).toBe(false);
    expect(m4aTags.title).toBe("Pacific Coast");
    expect(m4aTags.artist).toBe("Kavinsky");
    expect(m4aTags.album).toBe("OutRun");
    expect(m4aTags.dur).toBe(180_000);

    const m4pPath = path.join(tmp, "Legacy Purchase.m4p");
    fs.writeFileSync(m4pPath, createTestM4a("Old Purchase", "Artist", "2005", 200));
    const m4pTags = readAudioTags(m4pPath, false);
    expect(m4pTags.playable).toBe(false);
    expect(m4pTags.drmProtected).toBe(true);
    expect(m4pTags.drmReason).toMatch(/FairPlay DRM/i);
  });

  it("auto-detects iTunes folder + Library.xml, imports playlists without duplication, and skips .m4p on play", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "carozerra-itunes-"));
    cleanups.push(async () => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const itunesRoot = path.join(tmp, "Music", "iTunes");
    const mediaMusic = path.join(itunesRoot, "iTunes Media", "Music", "SynthArtist", "NightAlbum");
    fs.mkdirSync(mediaMusic, { recursive: true });

    const cleanTrack = path.join(mediaMusic, "01 Clean Track.m4a");
    const drmTrack = path.join(mediaMusic, "02 Protected.m4p");
    fs.writeFileSync(cleanTrack, createTestM4a("Clean Track", "SynthArtist", "NightAlbum", 120));
    fs.writeFileSync(drmTrack, createTestM4a("Protected", "SynthArtist", "NightAlbum", 150));

    const toFileUrl = (p: string) => {
      const norm = p.replaceAll("\\", "/");
      return norm.startsWith("/") ? `file://localhost${norm}` : `file://localhost/${norm}`;
    };

    const xmlPath = path.join(itunesRoot, "iTunes Music Library.xml");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Tracks</key>
  <dict>
    <key>101</key>
    <dict>
      <key>Track ID</key><integer>101</integer>
      <key>Name</key><string>Clean Track</string>
      <key>Artist</key><string>SynthArtist</string>
      <key>Album</key><string>NightAlbum</string>
      <key>Total Time</key><integer>120000</integer>
      <key>Location</key><string>${toFileUrl(cleanTrack)}</string>
    </dict>
    <key>102</key>
    <dict>
      <key>Track ID</key><integer>102</integer>
      <key>Name</key><string>Protected</string>
      <key>Artist</key><string>SynthArtist</string>
      <key>Kind</key><string>Protected AAC audio file</string>
      <key>Protected</key><true/>
      <key>Location</key><string>${toFileUrl(drmTrack)}</string>
    </dict>
  </dict>
  <key>Playlists</key>
  <array>
    <dict>
      <key>Name</key><string>Library</string>
      <key>Master</key><true/>
      <key>Playlist Items</key>
      <array>
        <dict><key>Track ID</key><integer>101</integer></dict>
      </array>
    </dict>
    <dict>
      <key>Name</key><string>Night Drive Mix</string>
      <key>Playlist Items</key>
      <array>
        <dict><key>Track ID</key><integer>102</integer></dict>
        <dict><key>Track ID</key><integer>101</integer></dict>
      </array>
    </dict>
  </array>
</dict>
</plist>`;
    fs.writeFileSync(xmlPath, xml, "utf8");

    expect(decodeItunesFileLocation("file://localhost/C:/Users/Test/Song%20One.m4a")).toBe(
      "C:\\Users\\Test\\Song One.m4a"
    );
    const parsedXml = parseItunesLibraryXml(xml);
    expect(parsedXml.playlists.map((p) => p.name)).toEqual(["Night Drive Mix"]);

    const svc = new LocalLibraryService(path.join(tmp, "store.json"));
    cleanups.push(() => svc.stopHttpServer());

    const discovery = await svc.detectAndImportItunes(tmp, "win32");
    expect(discovery.importedDirs).toContain(path.join(itunesRoot, "iTunes Media", "Music"));
    expect(discovery.importedXmls).toContain(xmlPath);

    const reg = new ProviderRegistry("store");
    const provider = new LocalMusicProvider({
      getLibrary: async () => svc.getSnapshot(),
      rescan: async () => svc.rescan(),
      detectItunes: async () => svc.detectAndImportItunes(tmp, "win32"),
    });
    reg.register(provider);

    const pls = await provider.listPlaylists();
    const mixPl = pls.items.find((p) => p.name === "Night Drive Mix");
    expect(mixPl).toBeDefined();
    const mixTracks = (await provider.getPlaylistTracks(mixPl!.id)).items;
    expect(mixTracks).toHaveLength(2);
    expect(mixTracks[0]?.playable).toBe(false);
    expect(mixTracks[1]?.playable).toBe(true);

    // QueueEngine gracefully skips the .m4p DRM track at index 0 and plays index 1
    let playedTitle = "";
    const queue = new QueueEngine(reg);
    queue.registerAdapter({
      id: "mock",
      supports: () => true,
      play: async (_r, t) => {
        playedTitle = t.title;
      },
      pause: async () => {},
      resume: async () => {},
      stop: async () => {},
      seek: async () => {},
      setVolume: async () => {},
    });

    await queue.setQueue(mixTracks, 0);
    expect(playedTitle).toBe("Clean Track");
    expect(queue.getState().error).toBeUndefined();
  });
});

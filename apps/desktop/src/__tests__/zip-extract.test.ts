import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractZipEntries } from "../main/zip-extract.js";

function buildMinimalZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.deflate ? 8 : 0;
    const comp = entry.deflate ? zlib.deflateRawSync(entry.data) : entry.data;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, comp);
    cdParts.push(cd);
    offset += local.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe("extractZipEntries", () => {
  it("extracts stored and deflated entries from a ZIP archive", () => {
    const zip = buildMinimalZip([
      { name: "repo-main/web/skin.webp", data: Buffer.from("WEBP_DATA"), deflate: false },
      { name: "repo-main/assets/clips/movie1.lkd", data: Buffer.from("zLKD_CLIP"), deflate: true },
    ]);

    const extracted = extractZipEntries(zip);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]!.name).toBe("repo-main/web/skin.webp");
    expect(Buffer.from(extracted[0]!.bytes).toString("utf8")).toBe("WEBP_DATA");
    expect(extracted[1]!.name).toBe("repo-main/assets/clips/movie1.lkd");
    expect(Buffer.from(extracted[1]!.bytes).toString("utf8")).toBe("zLKD_CLIP");
  });

  it("rejects invalid ZIP buffers cleanly", () => {
    expect(() => extractZipEntries(new Uint8Array([1, 2, 3, 4]))).toThrow();
    expect(() => extractZipEntries(new Uint8Array(40))).toThrow(/EOCD/i);
  });
});

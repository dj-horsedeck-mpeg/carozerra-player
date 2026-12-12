import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const outIcoPath = path.join(desktopRoot, "assets", "carozerra.ico");

// Import buildFaceplateSvg directly via esbuild bundle-in-memory or transpiled core/faceplate
import esbuild from "esbuild";

const svgBundle = await esbuild.build({
  stdin: {
    contents: `
      export { buildFaceplateSvg } from "@carozerra/faceplate";
      export { SCREEN_RECT, BASE_W, BASE_H } from "@carozerra/core";
    `,
    resolveDir: desktopRoot,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
});

const code = svgBundle.outputFiles[0].text;
const dataModUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
const { buildFaceplateSvg, SCREEN_RECT, BASE_W, BASE_H } = await import(dataModUrl);

const svgMarkup = buildFaceplateSvg(75);
const sizes = [256, 128, 64, 48, 32, 16];

// Render the SVG faceplate + glowing cyan OEL preview onto transparent square canvases using Electron
const tmpDir = fs.mkdtempSync(path.join(repoRoot, ".ico-tmp-"));
const helperScript = path.join(tmpDir, "render-ico.cjs");
const outJson = path.join(tmpDir, "pngs.json");

const helperCode = `
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");

const SVG = ${JSON.stringify(svgMarkup)};
const SIZES = ${JSON.stringify(sizes)};
const SCREEN = ${JSON.stringify(SCREEN_RECT)};
const BASE_W = ${BASE_W};
const BASE_H = ${BASE_H};
const OUT = ${JSON.stringify(outJson)};

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 320,
    height: 320,
    show: false,
    webPreferences: { offscreen: true }
  });
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent("<!doctype html><html><body></body></html>"));
  const results = await win.webContents.executeJavaScript(\`
    (async () => {
      const svg = \${JSON.stringify(SVG)};
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });

      const out = [];
      for (const sz of \${JSON.stringify(SIZES)}) {
        const c = document.createElement("canvas");
        c.width = sz;
        c.height = sz;
        const ctx = c.getContext("2d");
        ctx.clearRect(0, 0, sz, sz);

        // Letterbox 1559x503 faceplate cleanly with slight padding onto square icon
        const pad = sz * 0.04;
        const availW = sz - pad * 2;
        const scale = availW / \${BASE_W};
        const drawW = \${BASE_W} * scale;
        const drawH = \${BASE_H} * scale;
        const dx = (sz - drawW) / 2;
        const dy = (sz - drawH) / 2;

        // Subtle dark backdrop pill for contrast on light & dark desktops
        ctx.save();
        ctx.shadowColor = "rgba(18, 224, 255, 0.35)";
        ctx.shadowBlur = Math.max(1, sz * 0.06);
        ctx.drawImage(img, dx, dy, drawW, drawH);
        ctx.restore();

        // Paint a vibrant cyan OEL wave preview inside the screen rect
        const sx = dx + \${SCREEN.x} * drawW;
        const sy = dy + \${SCREEN.y} * drawH;
        const sw = \${SCREEN.w} * drawW;
        const sh = \${SCREEN.h} * drawH;
        const grad = ctx.createLinearGradient(sx, sy, sx, sy + sh);
        grad.addColorStop(0, "#051923");
        grad.addColorStop(0.55, "#0b3d4f");
        grad.addColorStop(1, "#041118");
        ctx.fillStyle = grad;
        ctx.fillRect(sx, sy, sw, sh);

        ctx.strokeStyle = "#12e0ff";
        ctx.lineWidth = Math.max(1, sz * 0.014);
        ctx.beginPath();
        for (let i = 0; i <= 16; i++) {
          const px = sx + (i / 16) * sw;
          const py = sy + sh * (0.52 - 0.25 * Math.sin(i * 0.65));
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();

        const dataUrl = c.toDataURL("image/png");
        out.push({ size: sz, b64: dataUrl.split(",")[1] });
      }
      URL.revokeObjectURL(url);
      return out;
    })()
  \`);
  fs.writeFileSync(OUT, JSON.stringify(results), "utf8");
  app.exit(0);
});
`;

try {
  fs.writeFileSync(helperScript, helperCode, "utf8");
  const electronExe = require("electron");
  const res = spawnSync(electronExe, [helperScript], { stdio: "inherit" });
  if (res.status !== 0 || !fs.existsSync(outJson)) {
    throw new Error(`Electron icon renderer failed (exit ${res.status})`);
  }

  const pngEntries = JSON.parse(fs.readFileSync(outJson, "utf8"));
  const buffers = pngEntries.map((e) => ({
    size: e.size,
    data: Buffer.from(e.b64, "base64"),
  }));

  // Pack standard Windows .ico container (6-byte header + 16-byte directory entries + PNG payloads)
  const count = buffers.length;
  const headerSize = 6 + count * 16;
  const totalSize =
    headerSize + buffers.reduce((sum, b) => sum + b.data.length, 0);
  const ico = Buffer.alloc(totalSize);

  ico.writeUInt16LE(0, 0); // reserved
  ico.writeUInt16LE(1, 2); // type: 1 = ICO
  ico.writeUInt16LE(count, 4);

  let dataOffset = headerSize;
  for (let i = 0; i < count; i++) {
    const { size, data } = buffers[i];
    const dirOff = 6 + i * 16;
    ico[dirOff] = size >= 256 ? 0 : size; // width (0 means 256)
    ico[dirOff + 1] = size >= 256 ? 0 : size; // height
    ico[dirOff + 2] = 0; // color palette count
    ico[dirOff + 3] = 0; // reserved
    ico.writeUInt16LE(1, dirOff + 4); // color planes
    ico.writeUInt16LE(32, dirOff + 6); // bits per pixel
    ico.writeUInt32LE(data.length, dirOff + 8);
    ico.writeUInt32LE(dataOffset, dirOff + 12);

    data.copy(ico, dataOffset);
    dataOffset += data.length;
  }

  fs.mkdirSync(path.dirname(outIcoPath), { recursive: true });
  fs.writeFileSync(outIcoPath, ico);
  console.log(
    `[make-ico] Generated ${outIcoPath} (${ico.length} bytes, sizes: ${sizes.join(", ")})`
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

import {
  BASE_H,
  BASE_W,
  CONTROL_BOXES,
  LKNOB,
  PRESETS_X,
  PRESETS_Y,
  PRESET_HH,
  PRESET_HW,
  RKNOB,
  SCREEN_RECT,
  type ControlId,
} from "@carozerra/core";

const LABELS: Record<Exclude<ControlId, "VOLUME" | "NAV" | "NAV_CENTER" | "PRESET">, string> = {
  TA: "TA",
  SOURCE: "SRC",
  TEXT: "TEXT",
  DISPLAY: "DISP",
  EQ: "EQ",
  AUDIO: "AUDIO",
  FUNCTION: "FUNC",
  OPEN: "OPEN",
  BAND: "BAND",
  ENT: "ENT",
  EQEX: "EQ-EX",
  RDM: "RDM",
};

/**
 * Generate an original MIT-licensed vector/SVG Pioneer-inspired head-unit faceplate
 * aligned pixel-for-pixel to the normalized 1559x503 hitboxes in @carozerra/core.
 */
export function buildFaceplateSvg(volumePercent = 75): string {
  const sx = (SCREEN_RECT.x * BASE_W).toFixed(1);
  const sy = (SCREEN_RECT.y * BASE_H).toFixed(1);
  const sw = (SCREEN_RECT.w * BASE_W).toFixed(1);
  const sh = (SCREEN_RECT.h * BASE_H).toFixed(1);

  const lkx = (LKNOB.cx * BASE_W).toFixed(1);
  const lky = (LKNOB.cy * BASE_H).toFixed(1);
  const lkr = (LKNOB.discRx * BASE_W).toFixed(1);
  const knobAngle = (-140 + (Math.max(0, Math.min(100, volumePercent)) / 100) * 280).toFixed(1);

  const rkx = (RKNOB.cx * BASE_W).toFixed(1);
  const rky = (RKNOB.cy * BASE_H).toFixed(1);
  const rkr = (RKNOB.hitRadius * BASE_W).toFixed(1);
  const rkcr = (RKNOB.centerHitRadius * BASE_W).toFixed(1);

  const buttons = CONTROL_BOXES.map(([id, b]) => {
    const w = b.hw * 2 * BASE_W;
    const h = b.hh * 2 * BASE_H;
    const x = b.cx * BASE_W - w / 2;
    const y = b.cy * BASE_H - h / 2;
    const label = LABELS[id as keyof typeof LABELS] ?? id;
    const isBand = id === "BAND";
    const isRdm = id === "RDM";
    return `
      <g ${isRdm ? 'id="fp-rdm-btn" ' : ""}data-control="${id}" class="fp-btn" style="cursor:pointer;">
        <rect class="fp-btn-bg" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"
              rx="8" fill="url(#btnGrad)" stroke="${isBand ? "#3ce7ff" : "#5e6a77"}" stroke-width="1.8"/>
        <text class="fp-btn-lbl" x="${(b.cx * BASE_W).toFixed(1)}" y="${(b.cy * BASE_H + 5).toFixed(1)}"
              text-anchor="middle" fill="#b8f4ff" font-family="system-ui, sans-serif"
              font-size="14" font-weight="700" letter-spacing="0.8">${label}</text>
      </g>`;
  }).join("");

  const presets = PRESETS_X.map((px, i) => {
    const w = PRESET_HW * 2 * BASE_W;
    const h = PRESET_HH * 2 * BASE_H;
    const x = px * BASE_W - w / 2;
    const y = PRESETS_Y * BASE_H - h / 2;
    return `
      <g data-control="PRESET" data-preset="${i}" class="fp-btn">
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"
              rx="7" fill="url(#btnGrad)" stroke="#5b6774" stroke-width="1.6"/>
        <text x="${(px * BASE_W).toFixed(1)}" y="${(PRESETS_Y * BASE_H + 6).toFixed(1)}"
              text-anchor="middle" fill="#12e0ff" font-family="system-ui, sans-serif"
              font-size="18" font-weight="700">${i + 1}</text>
      </g>`;
  }).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BASE_W} ${BASE_H}" width="100%" height="100%" aria-label="Carozerra Vector Faceplate">
  <style>
    .fp-btn:hover .fp-btn-bg { stroke: #12e0ff; }
    .fp-btn:active { opacity: 0.82; }
    #fp-rdm-btn.active .fp-btn-bg { stroke: #12e0ff; stroke-width: 2.4; fill: #0e2d3b; }
    #fp-rdm-btn.active .fp-btn-lbl { fill: #12e0ff; }
  </style>
  <defs>
    <linearGradient id="chassisGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#384049"/>
      <stop offset="16%" stop-color="#222830"/>
      <stop offset="84%" stop-color="#171b21"/>
      <stop offset="100%" stop-color="#0d1014"/>
    </linearGradient>
    <linearGradient id="trimGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#6f7a86"/>
      <stop offset="50%" stop-color="#9aa5b1"/>
      <stop offset="100%" stop-color="#6a7582"/>
    </linearGradient>
    <linearGradient id="acrylicGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#151c24"/>
      <stop offset="100%" stop-color="#090d12"/>
    </linearGradient>
    <linearGradient id="btnGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#303842"/>
      <stop offset="100%" stop-color="#1b2027"/>
    </linearGradient>
    <radialGradient id="knobGrad" cx="42%" cy="38%" r="65%">
      <stop offset="0%" stop-color="#8b96a3"/>
      <stop offset="55%" stop-color="#414954"/>
      <stop offset="100%" stop-color="#1c2128"/>
    </radialGradient>
    <radialGradient id="ringGrad" cx="50%" cy="50%" r="50%">
      <stop offset="55%" stop-color="#1e242c"/>
      <stop offset="88%" stop-color="#46505c"/>
      <stop offset="100%" stop-color="#20262e"/>
    </radialGradient>
  </defs>

  <!-- Outer DIN chassis -->
  <rect x="6" y="6" width="${BASE_W - 12}" height="${BASE_H - 12}" rx="28"
        fill="url(#chassisGrad)" stroke="url(#trimGrad)" stroke-width="5"/>
  <!-- Inner silver accent strip -->
  <rect x="26" y="24" width="${BASE_W - 52}" height="${BASE_H - 48}" rx="20"
        fill="none" stroke="#4d5764" stroke-width="1.8"/>

  <!-- Glossy center acrylic panel -->
  <rect x="330" y="74" width="760" height="302" rx="18"
        fill="url(#acrylicGrad)" stroke="#3f4a56" stroke-width="2.2"/>

  <!-- Upper CD slot & branding bar -->
  <rect x="460" y="42" width="500" height="12" rx="6" fill="#07090c" stroke="#4a535e" stroke-width="1.2"/>
  <text x="710" y="108" text-anchor="middle" fill="#89a8ba" font-family="system-ui, sans-serif"
        font-size="16" font-weight="700" letter-spacing="4">CAROZERRA  OEL-7600</text>

  <!-- OEL Display Bezel (actual dynamic canvas overlays this rect) -->
  <rect x="${Number(sx) - 10}" y="${Number(sy) - 10}" width="${Number(sw) + 20}" height="${Number(sh) + 20}"
        rx="10" fill="#03060a" stroke="#12e0ff" stroke-opacity="0.45" stroke-width="2"/>
  <rect data-oel-slot="true" x="${sx}" y="${sy}" width="${sw}" height="${sh}" rx="4" fill="#020508"/>

  <!-- Left Volume Rotary Knob -->
  <circle cx="${lkx}" cy="${lky}" r="${Number(lkr) + 12}" fill="#0c1015" stroke="#12e0ff" stroke-opacity="0.45" stroke-width="2.5"/>
  <g id="fp-volume-knob" transform="translate(${lkx}, ${lky}) rotate(${knobAngle})">
    <circle cx="0" cy="0" r="${lkr}" fill="url(#knobGrad)" stroke="#9da8b5" stroke-width="2"/>
    <circle cx="0" cy="0" r="${(Number(lkr) * 0.72).toFixed(1)}" fill="none" stroke="#252c34" stroke-width="2"/>
    <rect x="-3" y="${(-Number(lkr) + 8).toFixed(1)}" width="6" height="16" rx="3" fill="#12e0ff"/>
  </g>
  <text x="${lkx}" y="${(Number(lky) + Number(lkr) + 28).toFixed(1)}" text-anchor="middle"
        fill="#7f93a3" font-family="system-ui, sans-serif" font-size="12" font-weight="700" letter-spacing="1.5">VOLUME</text>

  <!-- Right 4-Way Navigation Ring + Center Play/Pause Disc -->
  <circle cx="${rkx}" cy="${rky}" r="${rkr}" fill="url(#ringGrad)" stroke="#6c7785" stroke-width="2.2"/>
  <circle cx="${rkx}" cy="${rky}" r="${rkcr}" fill="url(#btnGrad)" stroke="#12e0ff" stroke-opacity="0.55" stroke-width="1.8"/>
  <text x="${rkx}" y="${(Number(rky) - Number(rkr) + 24).toFixed(1)}" text-anchor="middle" fill="#12e0ff" font-size="14" font-family="system-ui, sans-serif">&#9650;</text>
  <text x="${rkx}" y="${(Number(rky) + Number(rkr) - 12).toFixed(1)}" text-anchor="middle" fill="#12e0ff" font-size="14" font-family="system-ui, sans-serif">&#9660;</text>
  <text x="${(Number(rkx) - Number(rkr) + 18).toFixed(1)}" y="${(Number(rky) + 5).toFixed(1)}" text-anchor="middle" fill="#12e0ff" font-size="14" font-family="system-ui, sans-serif">&#9664;</text>
  <text x="${(Number(rkx) + Number(rkr) - 18).toFixed(1)}" y="${(Number(rky) + 5).toFixed(1)}" text-anchor="middle" fill="#12e0ff" font-size="14" font-family="system-ui, sans-serif">&#9654;</text>
  <text x="${rkx}" y="${(Number(rky) + 5).toFixed(1)}" text-anchor="middle" fill="#d9f9ff" font-size="12" font-weight="700" font-family="system-ui, sans-serif">&#9654;&#10073;&#10073;</text>

  <!-- Preset 1-6 Row & Edge Buttons -->
  ${presets}
  ${buttons}
</svg>`;
}

/**
 * The Mandate Review's weight chart as a PNG, drawn without any dependency (a small raster
 * canvas, a 5x7 pixel font, and a PNG encoder on node:zlib), so it can be sent to Telegram.
 *
 *   x axis  the mandate metrics
 *   y axis  % of the 100-point mandate
 *   bar     blue  = the part of the weight that stays
 *           green = the part added this week (on top)
 *           red   = the part taken off this week (on top, up to the current weight)
 * So the blue + green parts of all bars add up to the suggested 100%, and blue + red to today's.
 *
 * `weightChartBars` is the pure geometry (also mirrored by the dashboard's SVG chart).
 */
import { deflateSync } from "node:zlib";
import { shortMetricName } from "./review-summary.js";

/** Bars from an adjustments block: { id, name, currentPct, suggestedPct, keptPct, addedPct, removedPct }. */
export function weightChartBars(adjustments) {
  return (adjustments?.rows ?? []).filter((row) => Number.isFinite(row.currentBps)).map((row) => {
    const currentPct = row.currentBps / 100;
    const suggestedPct = (row.suggestedBps ?? row.currentBps) / 100;
    return {
      id: row.metricId,
      name: shortMetricName(row.metricId, row.label),
      currentPct,
      suggestedPct,
      keptPct: Math.min(currentPct, suggestedPct),
      addedPct: Math.max(0, suggestedPct - currentPct),
      removedPct: Math.max(0, currentPct - suggestedPct),
    };
  });
}

// ── 5x7 font (uppercase, digits, a few symbols) ──
const GLYPHS = {
  A: "01110100011000111111100011000110001", B: "11110100011000111110100011000111110", C: "01110100011000010000100001000101110",
  D: "11110100011000110001100011000111110", E: "11111100001000011110100001000011111", F: "11111100001000011110100001000010000",
  G: "01110100011000010111100011000101111", H: "10001100011000111111100011000110001", I: "01110001000010000100001000010001110",
  J: "00111000100001000010000101001001100", K: "10001100101010011000101001001010001", L: "10000100001000010000100001000011111",
  M: "10001110111010110101100011000110001", N: "10001110011010110011100011000110001", O: "01110100011000110001100011000101110",
  P: "11110100011000111110100001000010000", Q: "01110100011000110001101011001001101", R: "11110100011000111110101001001010001",
  S: "01111100001000001110000010000111110", T: "11111001000010000100001000010000100", U: "10001100011000110001100011000101110",
  V: "10001100011000110001100010101000100", W: "10001100011000110101101011010101010", X: "10001100010101000100010101000110001",
  Y: "10001100010101000100001000010000100", Z: "11111000010001000100010001000011111",
  0: "01110100011001110101110011000101110", 1: "00100011000010000100001000010001110", 2: "01110100010000100010001000100011111",
  3: "11111000100010000010000011000101110", 4: "00010001100101010010111110001000010", 5: "11111100001111000001000011000101110",
  6: "00110010001000011110100011000101110", 7: "11111000010001000100010000100001000", 8: "01110100011000101110100011000101110",
  9: "01110100011000101111000010001001100",
  " ": "00000000000000000000000000000000000", ".": "00000000000000000000000000110001100", "%": "11000110010001000100010001001100011",
  "+": "00000001000010011111001000010000000", "-": "00000000000000011111000000000000000", "/": "00000000010001000100010001000000000",
  "(": "00010001000100001000010000010000010", ")": "01000001000001000010000100010001000", ":": "00000011000110000000011000110000000",
  ",": "00000000000000000000001100010001000", "=": "00000000001111100000111110000000000",
};

const COLORS = {
  background: [255, 255, 255], ink: [33, 37, 41], muted: [120, 126, 134], grid: [226, 230, 234],
  kept: [52, 110, 220], added: [40, 167, 69], removed: [220, 53, 69],
};

function canvas(width, height) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) COLORS.background.forEach((v, c) => { pixels[i * 3 + c] = v; });
  const rect = (x0, y0, w, h, color) => {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(height, Math.round(y0 + h)); y += 1) {
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(width, Math.round(x0 + w)); x += 1) {
        const i = (y * width + x) * 3;
        pixels[i] = color[0]; pixels[i + 1] = color[1]; pixels[i + 2] = color[2];
      }
    }
  };
  const textWidth = (text, scale = 2) => String(text).length * 6 * scale - scale;
  const text = (value, x, y, color = COLORS.ink, scale = 2) => {
    [...String(value).toUpperCase()].forEach((ch, n) => {
      const glyph = GLYPHS[ch] ?? GLYPHS[" "];
      for (let row = 0; row < 7; row += 1) for (let col = 0; col < 5; col += 1) {
        if (glyph[row * 5 + col] === "1") rect(x + (n * 6 + col) * scale, y + row * scale, scale, scale, color);
      }
    });
  };
  return { width, height, pixels, rect, text, textWidth };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
const crc32 = (buffer) => { let crc = 0xffffffff; for (const b of buffer) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
export function encodePng({ width, height, pixels }) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) pixels.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const CHART_NAMES = Object.freeze({
  revBeat: ["REV", "BEAT"], revGrowth: ["REV", "GROWTH"], epsTrajectory: ["EPS", "GROWTH"], estimateRevisions: ["EST", "REVS"],
  marginTrend: ["GROSS", "MARGIN"], peerValuation: ["FWD", "P/E"], balanceSheet: ["BALANCE", "SHEET"], instOwnershipDir: ["INST", "OWNERS"], thirteenF: ["13F", "BUYING"],
  momentum1m: ["1-MONTH", "MOMENT."], momentum3m: ["3-MONTH", "MOMENT."], atrBelow20dHigh: ["BELOW", "20D HI"], priceVs200dma: ["VS 200", "DAY AVG"],
  rsi14: ["RSI", "14D"], relativeVolume: ["VOLUME", "VS AVG"], operatingMargin: ["OPER", "MARGIN"], fcfYield: ["FCF", "YIELD"], daysToEarnings: ["DAYS TO", "EARNINGS"],
});

/**
 * @param {object} adjustments  review.adjustments
 * @param {{ title?: string }} [options]
 * @returns {Buffer|null} PNG bytes, or null when there is nothing to draw
 */
export function renderWeightChartPng(adjustments, { title = "MANDATE WEIGHTS: PROPOSED CHANGES (% OF 100)" } = {}) {
  const bars = weightChartBars(adjustments);
  if (!bars.length) return null;
  // Wide enough for two-line labels under every bar (18 metrics with the tracked category).
  const width = Math.max(1000, 110 + bars.length * 100);
  const height = 560;
  const c = canvas(width, height);
  const left = 70; const right = 20; const top = 80; const bottom = 110;
  const plotW = width - left - right; const plotH = height - top - bottom;
  const maxPct = Math.max(5, Math.ceil(Math.max(...bars.map((b) => Math.max(b.currentPct, b.suggestedPct))) / 5) * 5);
  const y = (pct) => top + plotH - (pct / maxPct) * plotH;

  c.text(title, left, 22, COLORS.ink, 2);
  // Legend
  let lx = left;
  for (const [label, color] of [["KEPT", COLORS.kept], ["ADDED", COLORS.added], ["REMOVED", COLORS.removed]]) {
    c.rect(lx, 50, 16, 16, color); c.text(label, lx + 22, 51, COLORS.ink, 2); lx += 22 + c.textWidth(label) + 30;
  }
  // Grid + y labels
  for (let pct = 0; pct <= maxPct; pct += 5) {
    c.rect(left, y(pct), plotW, 1, COLORS.grid);
    const label = `${pct}%`;
    c.text(label, left - 10 - c.textWidth(label), y(pct) - 7, COLORS.muted, 2);
  }
  c.rect(left, top + plotH, plotW, 2, COLORS.ink);
  // Bars
  const slot = plotW / bars.length;
  const barW = Math.min(60, slot * 0.6);
  bars.forEach((bar, i) => {
    const x = left + slot * i + (slot - barW) / 2;
    c.rect(x, y(bar.keptPct), barW, (bar.keptPct / maxPct) * plotH, COLORS.kept);
    if (bar.addedPct > 0) c.rect(x, y(bar.suggestedPct), barW, (bar.addedPct / maxPct) * plotH, COLORS.added);
    if (bar.removedPct > 0) c.rect(x, y(bar.currentPct), barW, (bar.removedPct / maxPct) * plotH, COLORS.removed);
    const delta = bar.suggestedPct - bar.currentPct;
    const value = `${Number(bar.suggestedPct.toFixed(2))}%`;
    c.text(value, x + barW / 2 - c.textWidth(value) / 2, y(Math.max(bar.currentPct, bar.suggestedPct)) - (delta ? 36 : 20), COLORS.ink, 2);
    if (delta) {
      const change = `${delta > 0 ? "+" : ""}${Number(delta.toFixed(2))}`;
      c.text(change, x + barW / 2 - c.textWidth(change) / 2, y(Math.max(bar.currentPct, bar.suggestedPct)) - 18, delta > 0 ? COLORS.added : COLORS.removed, 2);
    }
    (CHART_NAMES[bar.id] ?? [bar.name.slice(0, 8)]).forEach((part, line) => {
      c.text(part, left + slot * i + slot / 2 - c.textWidth(part) / 2, top + plotH + 14 + line * 20, COLORS.ink, 2);
    });
  });
  c.text("BLUE + GREEN = PROPOSED 100%.  BLUE + RED = TODAY.", left, height - 30, COLORS.muted, 2);
  return encodePng(c);
}

// Headless export: renders every example to a print proof and placement
// manifest, then reopens each manifest and asserts the recomputed analysis
// matches. Reuses the software rasteriser from the test suite so the output
// can be produced without a browser.
//
// Usage: node tools/export-examples.mjs [outputDir]

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { EXAMPLES } from '../src/examples.js';
import { createProfile } from '../src/profile.js';
import { createLabel, placeLabel } from '../src/label.js';
import { createCamera, fitView } from '../src/camera.js';
import { buildBottleScene } from '../src/bottlePreview.js';
import { manifest, loadManifest, flatProof, proofToSVG, compareAnalysis } from '../src/print.js';
import { SoftwareCanvas, SoftwareCanvasRenderer } from '../tests/softwareCanvas.js';

const outputDir = resolve(process.argv[2] ?? 'exports');
mkdirSync(outputDir, { recursive: true });

const VIEW_WIDTH = 700;
const VIEW_HEIGHT = 760;

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const tag = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])));
  return Buffer.concat([length, tag, data, crc]);
}

/** Minimal RGBA8 PNG encoder (no per-row filters). */
function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A test artwork with a transparent edge and an asymmetric arrow, so a
 *  mirrored or black-edged mapping would be visible in the export. */
function defaultArtwork(width = 300, height = 110) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const margin = x < width * 0.2 || x > width * 0.8;
      if (margin) {
        data[offset + 3] = 0;
        continue;
      }
      data[offset] = 232;
      data[offset + 1] = 120;
      data[offset + 2] = 52;
      data[offset + 3] = 255;
      if (y > height * 0.4 && y < height * 0.62 && x > width * 0.32 && x < width * 0.56) {
        data[offset] = 255;
        data[offset + 1] = 255;
        data[offset + 2] = 255;
      }
    }
  }
  return { image: { width, height, data }, width, height };
}

function renderPreview({ profile, analysis, azimuth }) {
  const camera = createCamera({ azimuth, elevation: 0.18 });
  const view = fitView({
    width: VIEW_WIDTH,
    height: VIEW_HEIGHT,
    profile,
    bandBottom: analysis.band.bottom,
    bandHeight: analysis.label.height,
    camera,
  });
  const canvas = new SoftwareCanvas(VIEW_WIDTH, VIEW_HEIGHT);
  new SoftwareCanvasRenderer(canvas).render(buildBottleScene({
    profile,
    analysis,
    view,
    artwork: defaultArtwork(),
    columns: 220,
  }));
  const rgba = Buffer.alloc(VIEW_WIDTH * VIEW_HEIGHT * 4);
  for (let index = 0; index < rgba.length; index += 4) {
    rgba[index] = Math.round(canvas.data[index] * 255);
    rgba[index + 1] = Math.round(canvas.data[index + 1] * 255);
    rgba[index + 2] = Math.round(canvas.data[index + 2] * 255);
    rgba[index + 3] = Math.round(canvas.data[index + 3] * 255);
  }
  return encodePng(VIEW_WIDTH, VIEW_HEIGHT, rgba);
}

const results = [];
for (const example of EXAMPLES) {
  const profile = createProfile({ height: example.bodyHeight, samples: example.samples });
  const label = createLabel({ ...example.label, artwork: null });
  const analysis = placeLabel({ profile, label, bottom: example.bottom, startAngle: example.startAngle });
  const placement = { bottom: example.bottom, startAngle: example.startAngle };

  const payload = manifest({ profile, label, placement, analysis });
  payload.view = { azimuth: example.startAngle + 0.35, elevation: 0.18, zoom: 1 };

  const base = `${example.id}`;
  writeFileSync(resolve(outputDir, `${base}.preview.png`), renderPreview({
    profile,
    analysis,
    azimuth: payload.view.azimuth,
  }));
  writeFileSync(resolve(outputDir, `${base}.proof.svg`), proofToSVG({
    proof: payload.proof,
    title: `${example.title} — ${analysis.status}`,
  }));
  writeFileSync(resolve(outputDir, `${base}.print.json`), `${JSON.stringify(payload, null, 2)}\n`);

  const reopened = loadManifest(readFileSync(resolve(outputDir, `${base}.print.json`), 'utf8'));
  const comparison = compareAnalysis(reopened.analysis, payload.analysis);
  results.push({
    id: example.id,
    status: analysis.status,
    expected: example.expectedStatus,
    roundTrip: comparison.equal,
    horizontal: [analysis.stretch.horizontal.minDeviation, analysis.stretch.horizontal.maxDeviation],
    vertical: [analysis.stretch.vertical.minDeviation, analysis.stretch.vertical.maxDeviation],
    joint: [analysis.seam.tab.minSurfaceWidth, analysis.seam.tab.maxSurfaceWidth],
  });
}

const illegal = results.filter((entry) => entry.status !== entry.expected || !entry.roundTrip);
if (illegal.length) {
  console.error('export verification failed', illegal);
  process.exitCode = 1;
}
console.log(`exported ${results.length} examples to ${outputDir}`);
for (const entry of results) {
  console.log(`- ${entry.id}: ${entry.status} (expected ${entry.expected}), round-trip ${entry.roundTrip},`
    + ` 周向 ${(entry.horizontal[0] * 100).toFixed(1)}%…${(entry.horizontal[1] * 100).toFixed(1)}%,`
    + ` 纵向 ${(entry.vertical[0] * 100).toFixed(1)}%…${(entry.vertical[1] * 100).toFixed(1)}%,`
    + ` 接头 ${entry.joint[0]}–${entry.joint[1]} mm`);
}

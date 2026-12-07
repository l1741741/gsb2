#!/usr/bin/env node
/**
 * Generates the fixture photographs used by the proofing page.
 *
 * The prop is deliberately asymmetric: a tapered mast, a flag cantilevered
 * toward +X, a side pod on +X, and a low counterweight on -X. Turning the camera
 * therefore changes the silhouette instead of merely shifting a symmetric blob.
 *
 * Two views (72° and 250°) are cropped with different offsets and sizes so the
 * compositor can be checked against mismatched frame sizes and anchors.
 *
 * Every PNG is written with an explicit local-table entry:
 *   angle     camera heading in degrees, clockwise
 *   frame     PNG pixel size
 *   visible   alpha-tight bounds inside the PNG
 *   anchor    the contact point with the ground, in PNG pixels
 *   crop      provenance of the crop (null / offset / tight)
 *
 * Run from the renderer directory: node tools/generate-fixtures.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from './png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const assetDir = path.join(here, '..', 'demo', 'assets', 'turntable');

const FRAME = { width: 440, height: 440 };
const PAN = { x: 220, y: 380 };
// Contact point where the prop meets the ground plane. The prop turns about
// the origin, so this fixed world point is the common foot anchor in every view.
const CONTACT = { x: 0, y: 0, z: 0 };

// Deliberately uneven spacing (gaps 62°, 46°, 78°, 54°, 55°, 65°). The sampler
// must not assume uniform intervals, and the 305°→10° seam must still blend.
const COURSE = [
  { angle: 10, crop: null, kind: 'full' },
  { angle: 72, crop: { x: -26, y: -34, width: 458, height: 472 }, kind: 'offset' },
  { angle: 118, crop: { x: 22, y: 0, width: 396, height: 440 }, kind: 'tight' },
  { angle: 196, crop: null, kind: 'full' },
  { angle: 250, crop: { x: 46, y: -18, width: 382, height: 458 }, kind: 'offset' },
  { angle: 305, crop: { x: 0, y: 16, width: 440, height: 400 }, kind: 'tight' },
];

// ---------------------------------------------------------------------------
// Rasteriser: orthographic camera looking along -Z from +Z.
// ---------------------------------------------------------------------------
function rasterize(angleDegrees) {
  const width = FRAME.width;
  const height = FRAME.height;
  const rgba = Buffer.alloc(width * height * 4);
  const radians = angleDegrees * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const SAMPLES = 4; // per-pixel-axis supersampling for soft edges

  /** Rotate around the vertical axis, then project to screen pixels. */
  function project(x, y, z) {
    const rx = x * cos - z * sin;
    const rz = x * sin + z * cos;
    return { x: PAN.x + rx, y: PAN.y - y, depth: rz };
  }

  function blendPixel(px, py, colour, coverage) {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const offset = (py * width + px) * 4;
    const destinationAlpha = rgba[offset + 3] / 255;
    const alpha = Math.min(1, coverage);
    const outAlpha = alpha + destinationAlpha * (1 - alpha);
    if (outAlpha <= 0) return;
    for (let channel = 0; channel < 3; channel += 1) {
      rgba[offset + channel] = Math.round(
        (colour[channel] * alpha + rgba[offset + channel] * destinationAlpha * (1 - alpha)) / outAlpha,
      );
    }
    rgba[offset + 3] = Math.round(outAlpha * 255);
  }

  function fillTriangle(a, b, c, colour) {
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (area === 0) return;

    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        let hits = 0;
        for (let sy = 0; sy < SAMPLES; sy += 1) {
          for (let sx = 0; sx < SAMPLES; sx += 1) {
            const px = x + (sx + 0.5) / SAMPLES;
            const py = y + (sy + 0.5) / SAMPLES;
            const w0 = ((b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y)) / area;
            const w1 = ((c.x - b.x) * (py - b.y) - (px - b.x) * (c.y - b.y)) / area;
            const w2 = ((a.x - c.x) * (py - c.y) - (px - c.x) * (a.y - c.y)) / area;
            if ((w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0)) hits += 1;
          }
        }
        if (hits > 0) blendPixel(x, y, colour, hits / (SAMPLES * SAMPLES));
      }
    }
  }

  function quad(points, colour) {
    const projected = points.map(([x, y, z]) => project(x, y, z));
    fillTriangle(projected[0], projected[1], projected[2], colour);
    fillTriangle(projected[0], projected[2], projected[3], colour);
  }

  const parts = buildParts();
  const ordered = parts
    .map((part) => ({
      part,
      depth: part.points.reduce((sum, [x, , z]) => sum + (x * sin + z * cos), 0) / part.points.length,
    }))
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index);

  // Larger depth is closer to the camera; paint the far parts first.
  for (const { part } of ordered) quad(part.points, part.colour);
  return rgba;
}

/** World-space quad soup; order is irrelevant because the painter sorts by depth. */
function addBox(add, x0, x1, y0, y1, z0, z1, baseColour) {
  const faces = [
    // top (brightest), bottom (darkest), then the four sides
    { points: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], shade: 1.12 },
    { points: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], shade: 0.7 },
    { points: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], shade: 0.82 },
    { points: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], shade: 1.0 },
    { points: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], shade: 0.9 },
    { points: [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]], shade: 1.05 },
  ];
  for (const face of faces) {
    add(face.points, baseColour.map((value) => Math.min(255, Math.round(value * face.shade))));
  }
}

function buildParts() {
  const parts = [];
  const add = (points, colour) => parts.push({ points, colour });

  // Ground plinth.
  add([[-58, 0, -46], [58, 0, -46], [58, 0, 46], [-58, 0, 46]], [56, 78, 90]);
  // A slight top face so the plinth reads as a solid, not a card.
  add([[-58, 8, -46], [58, 8, -46], [58, 8, 46], [-58, 8, 46]], [72, 96, 110]);

  // Tapered mast: four faces.
  const top = [[-13, 300, -10], [13, 300, -10], [13, 300, 10], [-13, 300, 10]];
  const bottom = [[-24, 0, -16], [24, 0, -16], [24, 0, 16], [-24, 0, 16]];
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    add([bottom[i], bottom[j], top[j], top[i]], [104, 118, 126]);
  }
  // Bright edge stripe.
  add([[-11, 18, 16], [11, 18, 16], [12, 282, 10], [-10, 282, 10]], [176, 188, 196]);

  // +X side pod (asymmetry): closed box with per-face lighting.
  addBox(add, 24, 96, 92, 168, -34, 20, [92, 126, 144]);

  // -X counterweight (asymmetry): tapered box.
  add([[-112, 0, -30], [-58, 0, -30], [-58, 0, 30], [-112, 0, 30]], [72, 58, 52]);
  add([[-112, 0, -30], [-112, 0, 30], [-96, 54, 30], [-96, 54, -30]], [96, 76, 66]);
  add([[-58, 0, -30], [-58, 0, 30], [-46, 44, 30], [-46, 44, -30]], [110, 88, 76]);
  add([[-96, 54, -30], [-96, 54, 30], [-46, 44, 30], [-46, 44, -30]], [82, 64, 56]);
  // Near/far Z faces of the counterweight close the silhouette.
  add([[-58, 0, -30], [-46, 44, -30], [-96, 54, -30], [-112, 0, -30]], [64, 52, 48]);
  add([[-58, 0, 30], [-46, 44, 30], [-96, 54, 30], [-112, 0, 30]], [88, 70, 62]);

  // Flag cantilevered toward +X near the top.
  add([[18, 246, -2], [146, 258, -26], [142, 320, 24], [22, 300, 6]], [206, 92, 70]);

  // Small marker plate on the mast.
  add([[-4, 276, 13], [4, 276, 13], [4, 290, 13], [-4, 290, 13]], [226, 220, 186]);

  return parts;
}

// ---------------------------------------------------------------------------
// Cropping and table metadata.
// ---------------------------------------------------------------------------
function cropFrame(rgba, crop) {
  const out = Buffer.alloc(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y += 1) {
    for (let x = 0; x < crop.width; x += 1) {
      const sourceX = x + crop.x;
      const sourceY = y + crop.y;
      if (sourceX < 0 || sourceY < 0 || sourceX >= FRAME.width || sourceY >= FRAME.height) continue;
      const sourceOffset = sourceY * FRAME.width * 4 + sourceX * 4;
      const targetOffset = y * crop.width * 4 + x * 4;
      rgba.copy(out, targetOffset, sourceOffset, sourceOffset + 4);
    }
  }
  return out;
}

function alphaBounds(rgba, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (rgba[(y * width + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

async function main() {
  await fs.mkdir(assetDir, { recursive: true });

  const table = {
    subject: '非对称转台道具（程序生成）',
    referenceHeight: 260,
    views: [],
  };

  const contactScreen = {
    x: PAN.x + CONTACT.x,
    y: PAN.y - CONTACT.y,
  };

  for (const entry of COURSE) {
    const crop = entry.crop ?? { x: 0, y: 0, width: FRAME.width, height: FRAME.height };
    const full = rasterize(entry.angle);
    const cropped = cropFrame(full, crop);
    const visible = alphaBounds(cropped, crop.width, crop.height);
    if (!visible) throw new Error(`view ${entry.angle} rendered no pixels`);

    const anchor = {
      x: contactScreen.x - crop.x,
      y: contactScreen.y - crop.y,
    };

    const id = `v${String(entry.angle).padStart(3, '0')}`;
    const fileName = `${id}.png`;
    await fs.writeFile(path.join(assetDir, fileName), encodePng(crop.width, crop.height, cropped));

    table.views.push({
      id,
      angle: entry.angle,
      image: fileName,
      frame: { width: crop.width, height: crop.height },
      visible,
      anchor,
      crop: entry.crop ? { ...entry.crop, kind: entry.kind } : null,
      note: entry.crop
        ? `${entry.kind === 'offset' ? '偏移' : '收紧'}裁边，画框 ${crop.width}×${crop.height}`
        : `未裁边，画框 ${crop.width}×${crop.height}`,
    });

    process.stdout.write(
      `wrote ${fileName} frame ${crop.width}×${crop.height}; `
      + `visible ${visible.width}×${visible.height} @ ${visible.x},${visible.y}; `
      + `anchor ${anchor.x},${anchor.y}\n`,
    );
  }

  const manifestPath = path.join(assetDir, 'manifest.json');
  await fs.writeFile(manifestPath, `${JSON.stringify(table, null, 2)}\n`);
  process.stdout.write(`wrote ${path.relative(process.cwd(), manifestPath)}\n`);

  // -------------------------------------------------------------------------
  // Deliberately broken variant: used by the page's table-validation demo.
  //  - no angle at all
  //  - duplicate angle (196° is already present)
  //  - image path that does not exist
  //  - anchor outside the declared visible box
  // The valid rows are reused unchanged so the scene still renders.
  // -------------------------------------------------------------------------
  const template = table.views[3]; // v196, full frame
  const broken = {
    subject: '含错素材表（校样用）',
    referenceHeight: table.referenceHeight,
    views: [
      ...table.views,
      {
        id: 'vDup',
        angle: 196,
        image: template.image,
        frame: { ...template.frame },
        visible: { ...template.visible },
        anchor: { ...template.anchor },
        note: '故意重号：196°',
      },
      {
        id: 'vNoAngle',
        image: 'v010.png',
        frame: { width: 440, height: 440 },
        visible: { ...table.views[0].visible },
        anchor: { ...table.views[0].anchor },
        note: '故意缺失 angle',
      },
      {
        id: 'vMissingImage',
        angle: 80,
        image: 'view-that-does-not-exist.png',
        frame: { width: 440, height: 440 },
        visible: { ...table.views[0].visible },
        anchor: { ...table.views[0].anchor },
        note: '故意指向不存在的图片',
      },
      {
        id: 'vBadAnchor',
        angle: 330,
        image: 'v305.png',
        frame: { width: 440, height: 400 },
        visible: { ...table.views[5].visible },
        anchor: { x: 900, y: 900 },
        note: '故意把锚点放到可见框外',
      },
    ],
  };
  const brokenPath = path.join(assetDir, 'manifest-broken.json');
  await fs.writeFile(brokenPath, `${JSON.stringify(broken, null, 2)}\n`);
  process.stdout.write(`wrote ${path.relative(process.cwd(), brokenPath)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

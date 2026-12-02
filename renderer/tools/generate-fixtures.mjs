#!/usr/bin/env node
// Generate the synthetic oblique-layer point fixtures used by the slice viewer.
//
// The geometry is a stack of tilted, mutually offset coloured layers. All values
// are produced from a fixed integer splitmix64 sequence and rounded to integer
// millimetres before serialisation, so the fixture is byte-for-byte reproducible
// on any platform (no float formatting differences).
//
// Usage:
//   node tools/generate-fixtures.mjs            # rewrite fixtures/
//   node tools/generate-fixtures.mjs --check    # exit 1 if fixtures differ

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, '..', 'fixtures');

const LAYER_COUNT = 3;
const POINTS_PER_LAYER = 160;
const LAYER_STEP_MM = 60;          // vertical separation of the layer planes
const LAYER_SLOPE = 0.12;          // z rises 0.12 mm per mm of x (~6.8 degrees)
const LAYER_SPREAD_MM = 5;         // half-thickness of the noise band per layer
const RADIUS_MM = 210;             // radial extent of the sheet
const COLUMN_COUNT = 12;           // deliberate same-(u,v), different-depth stacks

// FNV-1a over the raw string bytes. Mirrors src/points.js so the loader test
// can cross-check the generator without importing the module.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

// splitmix64, integer-only, seeded per fixture.
function splitmix64(seed) {
  let state = BigInt(seed) & 0xffffffffffffffffn;
  return function next() {
    state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    z ^= z >> 31n;
    return Number(z & 0xffffffffffffffffn) / 2 ** 64;
  };
}

const LAYER_COLORS = [
  { name: 'sand', rgb: [201, 169, 110] },
  { name: 'oxide', rgb: [184, 92, 72] },
  { name: 'slate', rgb: [96, 128, 150] },
];

function roundTo(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

// Deterministic "duplicate" groups: a handful of points share a position but
// carry slightly different colours, which is what the accumulation count
// display is meant to reveal. Duplicates are inserted with distinct ids.
function buildFixture(name, seed, duplicatesPerLayer, extraPoints) {
  const random = splitmix64(seed);
  const points = [];
  let id = 0;

  function push(x, y, z, [r, g, b]) {
    points.push({
      id: `p${id.toString().padStart(5, '0')}`,
      position: { x: roundTo(x, 2), y: roundTo(y, 2), z: roundTo(z, 2) },
      color: { r, g, b },
    });
    id += 1;
  }

  for (let layer = 0; layer < LAYER_COUNT; layer += 1) {
    const color = LAYER_COLORS[layer % LAYER_COLORS.length].rgb;
    const zBase = layer * LAYER_STEP_MM;
    const phase = layer * 1.37;
    for (let i = 0; i < POINTS_PER_LAYER; i += 1) {
      // Shared columns: every layer has points at exactly the same (x, y) for
      // these indices, so a slice seen from above shows several points stacked
      // on one pixel. That is the repeated-sample case the count display exists
      // for. Of these, `duplicatesPerLayer` columns also carry literal
      // duplicate records (same position, different colour).
      let x;
      let y;
      let angle;
      if (i < COLUMN_COUNT) {
        const radius = 40 + i * 15.4;
        angle = i * 1.03 + 0.6;
        x = radius * Math.cos(angle);
        y = radius * Math.sin(angle);
      } else {
        // Radial coordinates keep the sheet round rather than boxy.
        const radius = RADIUS_MM * Math.sqrt(random());
        angle = random() * Math.PI * 2;
        x = radius * Math.cos(angle);
        y = radius * Math.sin(angle);
      }
      // Tilted plane: z increases with x, so slices at fixed z cut long
      // diagonal swaths through the point cloud.
      const z = zBase + LAYER_SLOPE * x
        + (random() * 2 - 1) * LAYER_SPREAD_MM
        + Math.sin(angle * 5 + phase) * 1.8;

      // Duplicate this base point a few times with a small colour variation.
      push(x, y, z, color);
      if (i < duplicatesPerLayer) {
        const repeats = 1 + (i % 4);
        for (let r = 0; r < repeats; r += 1) {
          const dr = Math.round((random() * 2 - 1) * 12);
          const dg = Math.round((random() * 2 - 1) * 12);
          const db = Math.round((random() * 2 - 1) * 12);
          push(
            x, y, z,
            [
              Math.max(0, Math.min(255, color[0] + dr)),
              Math.max(0, Math.min(255, color[1] + dg)),
              Math.max(0, Math.min(255, color[2] + db)),
            ],
          );
        }
      }
    }
  }

  for (let i = 0; i < extraPoints; i += 1) {
    // A small sparse patch outside the sheet, left deliberately under-populated
    // so the viewer's empty-cell policy is observable.
    push(330 + random() * 40, -180 + random() * 40, random() * 40, [120, 120, 120]);
  }

  return {
    name,
    description: 'Synthetic oblique layers; integer millimetre positions.',
    units: 'mm',
    points,
  };
}

function canonicalString(fixture) {
  return JSON.stringify(fixture);
}

function shuffledCopy(fixture) {
  const random = splitmix64(0x5eed5eed);
  const points = [...fixture.points];
  for (let i = points.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [points[i], points[j]] = [points[j], points[i]];
  }
  return { ...fixture, points };
}

async function main() {
  const check = process.argv.includes('--check');
  const base = buildFixture('oblique-layers', 0x0b11e5, 9, 12);
  const shuffled = shuffledCopy(base);

  // Escape non-ASCII is unnecessary; JSON.stringify keeps number formatting
  // deterministic for the rounded values.
  const files = new Map([
    ['oblique-layers.json', `${JSON.stringify(base, null, 1)}\n`],
    ['oblique-layers-shuffled.json', `${JSON.stringify(shuffled, null, 1)}\n`],
  ]);

  const sums = {
    points: base.points.length,
    layers: LAYER_COUNT,
  };

  if (check) {
    let ok = true;
    for (const [file, text] of files) {
      let current;
      try {
        current = await readFile(join(fixtureDir, file), 'utf8');
      } catch {
        console.error(`missing fixture: ${file}`);
        ok = false;
        continue;
      }
      if (current !== text) {
        console.error(`fixture out of date: ${file}`);
        ok = false;
      }
    }
    if (ok) console.log(`fixtures up to date (${sums.points} points)`);
    process.exit(ok ? 0 : 1);
  }

  await mkdir(fixtureDir, { recursive: true });
  for (const [file, text] of files) {
    await writeFile(join(fixtureDir, file), text, 'utf8');
  }

  const digest = createHash('sha256')
    .update(canonicalString(base))
    .digest('hex');
  console.log(`wrote ${files.size} fixtures: ${sums.points} points, sha256 ${digest}`);
  console.log(`points.js fnv prefix: ${fnv1a('oblique-layers').toString(16)}`);
}

await main();

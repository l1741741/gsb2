#!/usr/bin/env node
// Command-line slice sampler.
//
// Subcommands:
//   render  Write a PNG sample, a JSON report and a provenance CSV.
//   probe   Invert an output pixel back to the source point(s) it came from,
//           and invert a source point id back to its pixel.
//   sweep   Render a sequence of frames while moving the plane or changing
//           its thickness, with a summary report that checks monotonicity and
//           repeated-sample stability.
//   verify  Render the same slice from two input orderings and assert the
//           PNG, report and CSV are byte-identical.
//
// All commands are deterministic: the same arguments and the same point data
// produce byte-identical files.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parsePointFile } from '../src/points.js';
import { planeFromAngles } from '../src/geometry.js';
import { buildReport, reportCsv, stableStringify, datasetDigest } from '../src/report.js';
import { encodePng } from '../src/exporters.js';
import { sha256 } from '../src/hash.js';

const USAGE = `usage:
  slice-cli render --input FILE --out DIR [options]
  slice-cli probe  --input FILE [options] (--pixel X,Y | --point ID | --cell U,V)
  slice-cli sweep  --input FILE --out DIR [options] [--frames N]
  slice-cli verify --input FILE --permuted FILE [options]

options:
  --origin X,Y,Z       plane origin in mm (default 0,0,0)
  --az DEG             normal azimuth in degrees (default 90)
  --el DEG             normal elevation in degrees (default 90: horizontal slice)
  --thickness MM       slab thickness (default 12)
  --cell MM            raster cell size (default 6)
  --display MODE       nearest | count (default nearest)
  --empty MODE         gap | marker (default gap)
  --boundary MODE      inclusive | exclusive (default inclusive)
  --scale N            pixel scale, 1-8 (default 1)
  --frames N           sweep frame count (default 7)
  --sweep-axis AXIS    z | az | el | thickness (default z)
  --sweep-from VALUE   sweep start value
  --sweep-to VALUE     sweep end value
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) {
        options[key] = true;
      } else {
        options[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, options, positional };
}

function numberArg(options, key, fallback) {
  if (options[key] === undefined) return fallback;
  const value = Number(options[key]);
  if (!Number.isFinite(value)) throw new TypeError(`--${key} must be a number`);
  return value;
}

function vectorArg(options) {
  const raw = options.origin ?? '0,0,0';
  const parts = String(raw).split(',').map((part) => Number(part.trim()));
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) {
    throw new TypeError('--origin must be X,Y,Z in mm');
  }
  return { x: parts[0], y: parts[1], z: parts[2] };
}

function sliceConfig(options) {
  return {
    thickness: numberArg(options, 'thickness', 12),
    cellSize: numberArg(options, 'cell', 6),
    display: options.display ?? 'nearest',
    withEmpty: options.empty ?? 'gap',
    boundary: options.boundary ?? 'inclusive',
    scale: Math.trunc(numberArg(options, 'scale', 1)),
  };
}

function planeConfig(options) {
  return planeFromAngles(
    vectorArg(options),
    numberArg(options, 'az', 90),
    numberArg(options, 'el', 90),
  );
}

async function loadPoints(options) {
  if (!options.input) throw new TypeError('--input is required');
  const text = await readFile(resolve(options.input), 'utf8');
  const dataset = parsePointFile(text, basename(options.input));
  return dataset;
}

function summariseSweep(frameSummaries) {
  // Record, not reject, surprising transitions. A correct slab may legitimately
  // select nothing or repeat a count; the summary should say so rather than
  // pretend every frame is interesting.
  const issues = [];
  for (let i = 1; i < frameSummaries.length; i += 1) {
    const previous = frameSummaries[i - 1];
    const current = frameSummaries[i];
    if (current.inside === 0 && previous.inside > 0) {
      issues.push(`frame ${i} selected no points after frame ${i - 1} selected ${previous.inside}`);
    }
  }
  if (frameSummaries.length > 1 && frameSummaries.every((frame) => frame.inside === frameSummaries[0].inside)) {
    issues.push('selection count is identical in every frame; the sweep axis may not intersect the layers');
  }
  return issues;
}

async function commandRender(options) {
  const dataset = await loadPoints(options);
  const plane = planeConfig(options);
  const config = sliceConfig(options);
  const { report, slice, raster } = buildReport(dataset.points, plane, config, dataset);
  const png = encodePng(raster.width, raster.height, raster.data);
  const csv = reportCsv(report);
  const reportText = `${stableStringify(report)}\n`;

  const outDir = resolve(options.out ?? 'out');
  await mkdir(outDir, { recursive: true });
  const files = {
    'slice.png': png,
    'report.json': reportText,
    'provenance.csv': csv,
    'manifest.json': `${stableStringify({
      schema: 'slice-sample-manifest/v1',
      input: basename(options.input),
      // The manifest is not part of the invariance contract: it names the
      // input file and hashes its exact bytes, which necessarily differ
      // between two orderings of the same data. The report, PNG and CSV do
      // not, and `verify` compares those.
      inputDigest: sha256(await readFile(resolve(options.input), 'utf8')),
      datasetDigest: datasetDigest(dataset.points),
      arguments: {
        origin: plane.origin,
        az: numberArg(options, 'az', 90),
        el: numberArg(options, 'el', 90),
        thickness: config.thickness,
        cell: config.cellSize,
        display: config.display,
        empty: config.withEmpty,
        boundary: config.boundary,
        scale: config.scale,
      },
      digests: {
        png: sha256(png),
        report: report.digests.report,
        provenanceCsv: sha256(csv),
      },
      raster: { width: raster.width, height: raster.height },
      statistics: report.statistics,
    })}\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(outDir, name), content);
  }
  console.log(JSON.stringify({
    out: outDir,
    inside: report.statistics.insidePoints,
    cells: report.statistics.occupiedCells,
    emptyCells: report.statistics.emptyCells,
    png: files['slice.png'].length,
    digests: JSON.parse(files['manifest.json']).digests,
  }, null, 2));
  return { report, slice, raster, png, csv };
}

function parsePair(raw, label) {
  const parts = String(raw).split(',').map((part) => Number(part.trim()));
  if (parts.length !== 2 || parts.some((value) => !Number.isInteger(value))) {
    throw new TypeError(`${label} must be two integers X,Y`);
  }
  return { x: parts[0], y: parts[1] };
}

async function commandProbe(options) {
  const dataset = await loadPoints(options);
  const plane = planeConfig(options);
  const config = sliceConfig(options);
  const { report, slice, raster } = buildReport(dataset.points, plane, config, dataset);
  const pointLookup = new Map(dataset.points.map((point) => [point.id, point]));

  const output = { raster: { width: raster.width, height: raster.height }, display: config.display };

  if (options.pixel) {
    const { x, y } = parsePair(options.pixel, '--pixel');
    const hit = raster.pixelToCell(x, y);
    if (hit.kind === 'outside') {
      output.result = { kind: 'outside', note: 'pixel is outside the raster' };
    } else if (hit.kind === 'empty') {
      output.result = {
        kind: 'empty',
        note: 'no points in this cell; this is a data gap, not a dark colour',
        pixel: hit.pixel,
        cell: { u: hit.cellU, v: hit.cellV },
      };
    } else {
      output.result = {
        kind: 'data',
        pixel: hit.pixel,
        count: hit.count,
        nearestId: hit.nearestId,
        tiedAtNearestDepth: hit.nearestCount,
        cell: {
          u: hit.cellU,
          v: hit.cellV,
          row: raster.cellBounds(hit.cellU, hit.cellV).row,
          col: raster.cellBounds(hit.cellU, hit.cellV).col,
        },
        boundsMm: { uMin: hit.uMin, uMax: hit.uMax, vMin: hit.vMin, vMax: hit.vMax },
        points: hit.points.map((id) => {
          const point = pointLookup.get(id);
          return {
            id,
            worldMm: point ? { x: point.x, y: point.y, z: point.z } : null,
            color: point ? { r: point.r, g: point.g, b: point.b } : null,
          };
        }),
      };
    }
  } else if (options.point) {
    const id = options.point;
    const cell = raster.cellFromPointId(id);
    if (!cell) {
      output.result = { kind: 'not-in-slice', id, note: 'point is outside the slab or the raster' };
    } else {
      const entry = slice.inside.find((candidate) => candidate.point.id === id);
      const point = pointLookup.get(id);
      output.result = {
        kind: 'point',
        id,
        worldMm: point ? { x: point.x, y: point.y, z: point.z } : null,
        planeMm: { u: entry.u, v: entry.v, depth: entry.d },
        pixel: { x: cell.col, y: cell.row },
        cell: { u: cell.cellU, v: cell.cellV },
      };
    }
  } else if (options.cell) {
    const { x, y } = parsePair(options.cell, '--cell');
    const cellV = y;
    const cellU = x;
    const found = raster.cellTable.find((candidate) => candidate.cellU === cellU && candidate.cellV === cellV);
    if (!found) {
      output.result = { kind: 'empty', cell: { u: cellU, v: cellV }, note: 'no points in this cell' };
    } else {
      output.result = {
        kind: 'data',
        cell: { u: cellU, v: cellV, row: found.row, col: found.col },
        count: found.count,
        nearestId: found.nearestId,
        points: found.pointIds.map((id) => {
          const point = pointLookup.get(id);
          return {
            id,
            worldMm: point ? { x: point.x, y: point.y, z: point.z } : null,
            color: point ? { r: point.r, g: point.g, b: point.b } : null,
          };
        }),
      };
    }
  } else {
    throw new TypeError('probe needs --pixel, --point or --cell');
  }

  console.log(stableStringify(output));
  return output;
}

async function commandSweep(options) {
  const dataset = await loadPoints(options);
  const frames = Math.max(2, Math.trunc(numberArg(options, 'frames', 7)));
  const axis = options['sweep-axis'] ?? 'z';
  if (!['z', 'az', 'el', 'thickness'].includes(axis)) {
    throw new TypeError('--sweep-axis must be z, az, el or thickness');
  }
  const config = sliceConfig(options);
  const origin = vectorArg(options);
  const az0 = numberArg(options, 'az', 90);
  const el0 = numberArg(options, 'el', 90);

  let from;
  let to;
  if (axis === 'z') {
    from = numberArg(options, 'sweep-from', -60);
    to = numberArg(options, 'sweep-to', 120);
  } else if (axis === 'az') {
    from = numberArg(options, 'sweep-from', 0);
    to = numberArg(options, 'sweep-to', 180);
  } else if (axis === 'el') {
    from = numberArg(options, 'sweep-from', -60);
    to = numberArg(options, 'sweep-to', 60);
  } else {
    from = numberArg(options, 'sweep-from', 2);
    to = numberArg(options, 'sweep-to', 42);
  }

  const outDir = resolve(options.out ?? 'out/sweep');
  await mkdir(outDir, { recursive: true });
  const summaries = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const t = frames === 1 ? 0 : frame / (frames - 1);
    const value = from + (to - from) * t;
    let frameOrigin = origin;
    let frameAz = az0;
    let frameEl = el0;
    let thickness = config.thickness;
    if (axis === 'z') frameOrigin = { ...origin, z: value };
    if (axis === 'az') frameAz = value;
    if (axis === 'el') frameEl = value;
    if (axis === 'thickness') thickness = Math.max(1e-6, value);

    const plane = planeFromAngles(frameOrigin, frameAz, frameEl);
    const { report, raster } = buildReport(dataset.points, plane, { ...config, thickness }, dataset);
    const png = encodePng(raster.width, raster.height, raster.data);
    const name = `frame-${String(frame).padStart(3, '0')}.png`;
    await writeFile(join(outDir, name), png);
    await writeFile(
      join(outDir, `frame-${String(frame).padStart(3, '0')}.json`),
      `${stableStringify(report)}\n`,
    );
    summaries.push({
      frame,
      value,
      origin: plane.origin,
      az: frameAz,
      el: frameEl,
      thickness,
      inside: report.statistics.insidePoints,
      occupiedCells: report.statistics.occupiedCells,
      boundaryPoints: report.boundaryAudit.pointsOnBoundary.length,
      digest: sha256(png),
    });
    console.error(`frame ${frame}: ${axis}=${value.toFixed(3)} inside=${report.statistics.insidePoints} cells=${report.statistics.occupiedCells}`);
  }

  // Repetition check: interval => different thickness changes the outcome,
  // but zero change must reproduce the identical raster.
  const first = buildReport(dataset.points, planeFromAngles(origin, az0, el0), config, dataset);
  const repeated = buildReport(dataset.points, planeFromAngles(origin, az0, el0), config, dataset);
  const repeatedPngA = encodePng(first.raster.width, first.raster.height, first.raster.data);
  const repeatedPngB = encodePng(repeated.raster.width, repeated.raster.height, repeated.raster.data);

  const summary = {
    schema: 'slice-sweep-summary/v1',
    axis,
    from,
    to,
    frames,
    dataset: { digest: datasetDigest(dataset.points), pointCount: dataset.points.length },
    repeatedRenderCheck: {
      identicalRaster: sha256(repeatedPngA) === sha256(repeatedPngB),
      identicalReport: stableStringify(first.report) === stableStringify(repeated.report),
      pngDigest: sha256(repeatedPngA),
    },
    thicknessCheck: {
      values: [],
    },
    frames: summaries,
    issues: summariseSweep(summaries),
  };

  {
    // Record how the selected set changes for a small thickness ladder around
    // the configured thickness; this is what "thickness change" verification
    // reads.
    for (const factor of [0.5, 1, 2]) {
      const testThickness = config.thickness * factor;
      const { report } = buildReport(dataset.points, planeFromAngles(origin, az0, el0), { ...config, thickness: testThickness }, dataset);
      summary.thicknessCheck.values.push({
        thickness: testThickness,
        inside: report.statistics.insidePoints,
        occupiedCells: report.statistics.occupiedCells,
        onBoundary: report.boundaryAudit.pointsOnBoundary.length,
      });
    }
  }

  await writeFile(join(outDir, 'summary.json'), `${stableStringify(summary)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

async function commandVerify(options) {
  const primary = await loadPoints(options);
  if (!options.permuted) throw new TypeError('--permuted is required for verify');
  const text = await readFile(resolve(options.permuted), 'utf8');
  const permuted = parsePointFile(text, basename(options.permuted));
  const plane = planeConfig(options);
  const config = sliceConfig(options);

  const first = buildReport(primary.points, plane, config, primary);
  const second = buildReport(permuted.points, plane, config, permuted);

  const firstPng = encodePng(first.raster.width, first.raster.height, first.raster.data);
  const secondPng = encodePng(second.raster.width, second.raster.height, second.raster.data);
  const firstCsv = reportCsv(first.report);
  const secondCsv = reportCsv(second.report);
  const firstReport = stableStringify(first.report);
  const secondReport = stableStringify(second.report);

  const checks = {
    datasetDigest: datasetDigest(primary.points) === datasetDigest(permuted.points),
    rasterDimensions: first.raster.width === second.raster.width && first.raster.height === second.raster.height,
    pngBytes: sha256(firstPng) === sha256(secondPng),
    reportBytes: firstReport === secondReport,
    csvBytes: firstCsv === secondCsv,
  };
  const result = {
    schema: 'slice-verify/v1',
    input: basename(options.input),
    permuted: basename(options.permuted),
    pointCounts: [primary.points.length, permuted.points.length],
    checks,
    digests: {
      png: sha256(firstPng),
      report: first.report.digests.report,
      csv: sha256(firstCsv),
    },
    pass: Object.values(checks).every(Boolean),
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
  return result;
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || options.help) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case 'render':
      await commandRender(options);
      break;
    case 'probe':
      await commandProbe(options);
      break;
    case 'sweep':
      await commandSweep(options);
      break;
    case 'verify':
      await commandVerify(options);
      break;
    default:
      throw new TypeError(`unknown command: ${command}`);
  }
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});

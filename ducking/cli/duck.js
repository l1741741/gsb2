#!/usr/bin/env node
// Offline narration ducking — command-line entry point.
//
//   node cli/duck.js render   --narration n.wav --bed b.wav --intervals r.txt --out DIR
//   node cli/duck.js preview  --narration n.wav --bed b.wav --intervals r.txt --start S --end E --out FILE
//   node cli/duck.js fixtures --out DIR
//   node cli/duck.js plot     --report FILE --out FILE   (re-draw the gain chart)
//
// No network, no speech recognition, no third-party packages. Narration
// intervals are supplied by the editor.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { readWav, writeWav } from '../src/wav.js';
import { parseIntervals, readIntervals } from '../src/intervals-input.js';
import { renderDucking, sliceForPreview, previewMapping } from '../src/render.js';
import { writeExports } from '../src/export.js';
import { envelopeColumns, envelopeSegments, linearToDb, normaliseOptions, regionGainAt, shapedEndSeconds } from '../src/envelope.js';
import { renderGainSvg } from '../src/plot.js';
import { FIXTURE_OPTIONS, NARRATION_INTERVALS, SCENARIO_LAYOUT, SCENARIOS, scenario } from '../fixtures/synthesize.js';

const OPTIONS = {
  narration: { type: 'string' },
  bed: { type: 'string' },
  intervals: { type: 'string' },
  'intervals-text': { type: 'string' },
  'interval-unit': { type: 'string', default: 's' },
  depth: { type: 'string', default: '-14' },
  attack: { type: 'string', default: '0.02' },
  hold: { type: 'string', default: '0.25' },
  release: { type: 'string', default: '0.35' },
  'bed-gain': { type: 'string', default: '0' },
  'mix-gain': { type: 'string', default: '0' },
  'bit-depth': { type: 'string' },
  encoding: { type: 'string' },
  out: { type: 'string' },
  'base-name': { type: 'string', default: 'duck' },
  start: { type: 'string' },
  end: { type: 'string' },
  source: { type: 'string', default: 'mix' },
  report: { type: 'string' },
  json: { type: 'boolean', default: false },
  quiet: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
};

const USAGE = `usage:
  duck render   --narration N.wav --bed B.wav (--intervals R.txt | --intervals-text "...") --out DIR [options]
  duck preview  ... --start S --end E --out FILE [options]
  duck fixtures --out DIR
  duck plot     --report FILE --out FILE.svg

options:
  --depth DB        ducking depth in dB, <= 0 (default -14)
  --attack SECONDS  attack time (default 0.02)
  --hold SECONDS    hold time after speech, also the phrase-bridge threshold (default 0.25)
  --release SECONDS release time (default 0.35)
  --bed-gain DB     gain applied to the bed before ducking (default 0)
  --mix-gain DB     gain applied to the narration (default 0)
  --interval-unit s|ms
  --source mix|bed  preview: audition the mix or only the processed bed (default mix)
  --bit-depth N     output bit depth (default: follow the bed)
  --encoding int|float
  --base-name NAME  output file stem (default duck)
  --json            machine-readable summary on stdout
  --quiet           only warnings and errors
`;

class CliError extends Error {}

function parseNumber(value, name) {
  const number = Number(value);
  if (value === '' || value == null || !Number.isFinite(number)) {
    throw new CliError(`--${name} must be a number, got "${value}"`);
  }
  return number;
}

// parseArgs treats a value starting with "-" as an option, but depth and gains
// are legitimately negative. Fold "--depth -16" into "--depth=-16" before parse.
const NEGATIVE_VALUED = new Set(['depth', 'bed-gain', 'mix-gain']);

function normaliseNegativeArgs(args) {
  const folded = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--') && !arg.includes('=') && NEGATIVE_VALUED.has(arg.slice(2))) {
      const next = args[i + 1];
      if (next !== undefined && /^-\d*\.?\d+(?:e[+-]?\d+)?$/i.test(next)) {
        folded.push(`${arg}=${next}`);
        i += 1;
        continue;
      }
    }
    folded.push(arg);
  }
  return folded;
}

function loadIntervals(values) {
  const unit = values['interval-unit'];
  if (unit !== 's' && unit !== 'ms') throw new CliError('--interval-unit must be "s" or "ms"');
  if (values.intervals && values['intervals-text'] !== undefined) {
    throw new CliError('give either --intervals <file> or --intervals-text, not both');
  }
  if (values.intervals) {
    if (!existsSync(values.intervals)) throw new CliError(`interval file not found: ${values.intervals}`);
    return readIntervals(values.intervals, { unit });
  }
  if (values['intervals-text'] !== undefined) return parseIntervals(values['intervals-text'], { unit });
  throw new CliError('provide --intervals <file> or --intervals-text <text> (intervals are given, not detected)');
}

function duckingOptions(values) {
  return {
    depthDb: parseNumber(values.depth, 'depth'),
    attack: parseNumber(values.attack, 'attack'),
    hold: parseNumber(values.hold, 'hold'),
    release: parseNumber(values.release, 'release'),
    bedGainDb: parseNumber(values['bed-gain'], 'bed-gain'),
    mixGainDb: parseNumber(values['mix-gain'], 'mix-gain'),
  };
}

function outputFormat(values) {
  const format = {};
  if (values['bit-depth'] !== undefined) format.bitDepth = parseNumber(values['bit-depth'], 'bit-depth');
  if (values.encoding !== undefined) {
    if (values.encoding !== 'int' && values.encoding !== 'float') throw new CliError('--encoding must be "int" or "float"');
    format.encoding = values.encoding;
  }
  return format;
}

function loadTracks(values) {
  if (!values.narration || !values.bed) throw new CliError('both --narration and --bed WAV files are required');
  for (const path of [values.narration, values.bed]) {
    if (!existsSync(path)) throw new CliError(`input not found: ${path}`);
  }
  return { narration: readWav(values.narration), bed: readWav(values.bed) };
}

function writeText(filePath, text) {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  writeFileSync(filePath, text);
}

function gainColumnsCsv(columns) {
  const lines = ['startSeconds,endSeconds,minGainDb,maxGainDb'];
  for (const column of columns) {
    lines.push(`${column.start.toFixed(6)},${column.end.toFixed(6)},${column.minDb.toFixed(3)},${column.maxDb.toFixed(3)}`);
  }
  return `${lines.join('\n')}\n`;
}

function reportSummary(exportResult, rendered, extraFiles) {
  const { report } = exportResult;
  return {
    ...report,
    segments: envelopeSegments(rendered.envelope).map((segment) => ({
      kind: segment.kind,
      region: segment.region,
      start: segment.start,
      end: segment.end,
      fromDb: segment.fromDb,
      toDb: segment.toDb,
    })),
    ...extraFiles,
  };
}

function printRenderSummary(summary, filePaths, clipping, values) {
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ...summary, files: filePaths, clipping }, null, 2)}\n`);
    return;
  }
  if (values.quiet) {
    for (const warning of summary.warnings) process.stderr.write(`duck: [${warning.code}] ${warning.message}\n`);
    return;
  }
  const { timeline, results } = summary;
  const out = [];
  out.push('duck render');
  out.push(`  timeline   ${timeline.start.toFixed(3)}..${timeline.end.toFixed(3)} s @ ${timeline.sampleRate} Hz, ` +
    `${timeline.channels} ch [${timeline.channelLayout.join(' ')}], ${timeline.frames} frames`);
  const narration = summary.sourceTracks.narration;
  const bed = summary.sourceTracks.bed;
  out.push(`  narration  ${narration.frames} frames / ${narration.duration.toFixed(3)} s, ${narration.channels} ch` +
    `${narration.paddedFrames ? ` — shorter by ${(narration.paddedFrames / timeline.sampleRate).toFixed(3)} s, silent-padded` : ''}`);
  out.push(`  bed        ${bed.frames} frames / ${bed.duration.toFixed(3)} s, ${bed.channels} ch` +
    `${bed.paddedFrames ? ` — shorter by ${(bed.paddedFrames / timeline.sampleRate).toFixed(3)} s, silent-padded` : ''}`);
  const merge = results.merge;
  out.push(`  intervals  ${merge.inputIntervals} given → ${merge.mergedByOverlap} after overlap merge → ` +
    `${merge.mergedWithHoldBridge} after hold bridge`);
  for (const region of results.regions) {
    out.push(`    region ${region.index}: speech ${region.start.toFixed(3)}..${region.end.toFixed(3)} s, ` +
      `hold→${region.holdEndSeconds.toFixed(3)}, release→${region.releaseEndSeconds.toFixed(3)}`);
  }
  out.push(`  gain       requested ${results.options.depthDb} dB, curve minimum ${results.achievedDepthDb.toFixed(2)} dB`);
  const mix = results.peaks.mix;
  const processed = results.peaks.bedProcessed;
  out.push(`  peaks      mix ${mix.peakDb.toFixed(2)} dBFS, processed bed ${processed.peakDb.toFixed(2)} dBFS`);
  if (summary.warnings.length) {
    for (const warning of summary.warnings) out.push(`  WARNING    [${warning.code}] ${warning.message}`);
  } else {
    out.push('  range      OK — every sample within ±1.0 (0 dBFS)');
  }
  if (clipping.mix > 0 || clipping.bed > 0) {
    out.push(`  clipping   integer encode clipped ${clipping.mix} mix / ${clipping.bed} bed samples above 0 dBFS`);
  }
  out.push('  files');
  for (const [key, filePath] of Object.entries(filePaths)) out.push(`    ${key.padEnd(12)} ${filePath}`);
  process.stdout.write(`${out.join('\n')}\n`);
}

function renderCommand(values) {
  const { narration, bed } = loadTracks(values);
  const intervals = loadIntervals(values);
  const options = { ...duckingOptions(values), ...outputFormat(values) };
  const rendered = renderDucking({ narration, bed, intervals, options });

  const outDir = values.out ?? join('ducking-out', basename(values.narration).replace(/\.wav$/i, ''));
  const baseName = values['base-name'] ?? 'duck';
  const exportResult = writeExports(rendered, { outDir, baseName });

  const columns = envelopeColumns(rendered.envelope, 0.01);
  const segments = envelopeSegments(rendered.envelope);
  const svgPath = join(outDir, `${baseName}-gain.svg`);
  const csvPath = join(outDir, `${baseName}-gain.csv`);
  writeText(svgPath, renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    segments,
    floorDb: rendered.envelope.options.depthDb,
    title: `${baseName} — ducking gain`,
    subtitle: `${rendered.envelope.options.depthDb} dB · A ${rendered.envelope.options.attack}s · H ${rendered.envelope.options.hold}s · R ${rendered.envelope.options.release}s`,
  }));
  writeText(csvPath, gainColumnsCsv(columns));

  const summary = reportSummary(exportResult, rendered, {
    gainSvg: basename(svgPath),
    gainCsv: basename(csvPath),
  });
  const filePaths = {
    mix: exportResult.paths.mix,
    bedDucked: exportResult.paths.bedDucked,
    mixTimeline: exportResult.paths.mixTimeline,
    bedTimeline: exportResult.paths.bedTimeline,
    gainSvg: svgPath,
    gainCsv: csvPath,
    report: exportResult.paths.report,
  };
  writeFileSync(exportResult.paths.report, JSON.stringify(summary, null, 2));
  printRenderSummary(summary, filePaths, exportResult.clipping, values);
}

function previewCommand(values) {
  const { narration, bed } = loadTracks(values);
  const intervals = loadIntervals(values);
  const options = { ...duckingOptions(values), ...outputFormat(values) };
  if (values.start === undefined || values.end === undefined) {
    throw new CliError('preview needs --start and --end, in seconds of the export timeline');
  }
  const start = parseNumber(values.start, 'start');
  const end = parseNumber(values.end, 'end');
  if (end <= start) throw new CliError('--end must be greater than --start');
  if (values.source !== 'mix' && values.source !== 'bed') {
    throw new CliError('--source must be "mix" or "bed"');
  }

  // Render the whole export first, then slice it. This is the core of the
  // "start in the middle of a phrase" requirement: the window shares the
  // export's frame grid and gain curve instead of being re-rendered at t=0.
  const rendered = renderDucking({ narration, bed, intervals, options });
  const preview = sliceForPreview(rendered, start, end, { source: values.source });
  const mapping = previewMapping(preview);

  const outPath = values.out ?? join('ducking-out', `preview-${start.toFixed(2)}-${end.toFixed(2)}.wav`);
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  const writeResult = writeWav(outPath, {
    sampleRate: preview.sampleRate,
    channels: preview.channels,
    bitDepth: rendered.format.bitDepth,
    encoding: rendered.format.encoding,
    data: preview.data,
  });
  const stem = outPath.replace(/\.wav$/i, '');

  const sidecarPath = `${stem}.timeline.json`;
  const sidecar = {
    file: basename(outPath),
    kind: 'preview',
    source: preview.source,
    sampleRate: preview.sampleRate,
    channels: preview.channels,
    channelLayout: rendered.timeline.channelLayout,
    frames: preview.frames,
    duration: preview.frames / preview.sampleRate,
    format: { ...rendered.format },
    ...mapping,
    options: rendered.envelope.options,
    regions: rendered.timeline.regions,
    merge: rendered.timeline.merge,
    warnings: rendered.timeline.warnings,
    clipped: writeResult.clipped,
  };
  writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

  const columns = envelopeColumns(rendered.envelope, 0.01);
  const svgPath = `${stem}.gain.svg`;
  writeFileSync(svgPath, renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    segments: envelopeSegments(rendered.envelope),
    floorDb: rendered.envelope.options.depthDb,
    windowStart: preview.startSeconds,
    windowEnd: preview.endSeconds,
    title: `preview ${preview.startSeconds.toFixed(2)}–${preview.endSeconds.toFixed(2)} s`,
    subtitle: '窗口宽度 = 试听；横轴始终是整段导出秒',
  }));

  const csvPath = `${stem}.gain.csv`;
  const windowColumns = columns.filter((column) => column.end > preview.startSeconds && column.start < preview.endSeconds);
  const csv = ['previewSecond,exportSecond,minGainDb,maxGainDb'];
  for (const column of windowColumns) {
    const exportSecond = (column.start + column.end) / 2;
    csv.push(`${(exportSecond - preview.startSeconds).toFixed(6)},${exportSecond.toFixed(6)},` +
      `${column.minDb.toFixed(3)},${column.maxDb.toFixed(3)}`);
  }
  writeFileSync(csvPath, `${csv.join('\n')}\n`);

  const summary = {
    kind: 'preview',
    source: preview.source,
    file: outPath,
    sidecar: sidecarPath,
    gainSvg: svgPath,
    gainCsv: csvPath,
    offset: mapping.offset,
    mapping: mapping.mapping,
    startGain: {
      ...mapping.startGain,
      // Name the export frame the gain was read from, so a reader can locate it
      // in the mix timeline sidecar without recomputing the floor().
      exportFrame: preview.startFrame,
    },
    exportTimeline: {
      duration: rendered.timeline.duration,
      frames: rendered.timeline.frames,
      sampleRate: rendered.timeline.sampleRate,
    },
    warnings: rendered.timeline.warnings,
    clipped: writeResult.clipped,
  };

  if (values.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (!values.quiet) {
    const startGainDb = linearToDb(preview.gains[0]);
    const out = [
      'duck preview',
      `  export      0..${rendered.timeline.duration.toFixed(3)} s, ${rendered.timeline.frames} frames @ ${rendered.timeline.sampleRate} Hz`,
      `  window      ${preview.startSeconds.toFixed(3)}..${preview.endSeconds.toFixed(3)} s ` +
        `(frames ${preview.startFrame}..${preview.endFrame}, ${preview.frames} frames)`,
      `  mapping     previewSecond + ${preview.startSeconds.toFixed(6)} s = exportSecond`,
      `  start gain  ${startGainDb.toFixed(3)} dB (export frame ${preview.startFrame})` +
        `${preview.startFrame > 0 && preview.startFrame < rendered.frames ? ' — starting mid-timeline' : ''}`,
      `  file        ${outPath}`,
      `  sidecar     ${sidecarPath}`,
      `  gain        ${svgPath}`,
    ];
    if (writeResult.clipped > 0) out.push(`  clipped     ${writeResult.clipped} samples hit the integer ceiling`);
    process.stdout.write(`${out.join('\n')}\n`);
  }
}

function fixturesCommand(values) {
  if (!values.out) throw new CliError('fixtures needs --out <directory>');
  const outDir = values.out;
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const name of SCENARIOS) {
    const fixture = scenario(name);
    const narrationPath = join(outDir, `${name}-narration.wav`);
    const bedPath = join(outDir, `${name}-bed.wav`);
    const intervalsPath = join(outDir, `${name}-intervals.txt`);
    writeWav(narrationPath, {
      sampleRate: fixture.narration.sampleRate,
      channels: fixture.narration.channels,
      bitDepth: 16,
      encoding: 'int',
      data: fixture.narration.data,
    });
    writeWav(bedPath, {
      sampleRate: fixture.bed.sampleRate,
      channels: fixture.bed.channels,
      bitDepth: 16,
      encoding: 'int',
      data: fixture.bed.data,
    });
    writeFileSync(intervalsPath, `${fixture.intervals.map((i) => `${i.start} ${i.end}`).join('\n')}\n`);
    written.push({
      name,
      narration: narrationPath,
      bed: bedPath,
      intervals: intervalsPath,
      layout: SCENARIO_LAYOUT[name],
      options: FIXTURE_OPTIONS,
    });
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ scenarios: written }, null, 2)}\n`);
  } else if (!values.quiet) {
    for (const item of written) {
      const { layout } = item;
      process.stdout.write(
        `fixture ${item.name.padEnd(8)} narration ${layout.narrationSeconds}s/${layout.narrationChannels}ch  ` +
        `bed ${layout.bedSeconds}s/${layout.bedChannels}ch  ${item.intervals}\n`,
      );
    }
    process.stdout.write(`defaults ${JSON.stringify(FIXTURE_OPTIONS)}\n`);
    process.stdout.write(`intervals ${JSON.stringify(NARRATION_INTERVALS)}\n`);
  }
}

/**
 * Re-draw the gain chart for an already rendered export. Useful when only the
 * drawing changed: the audio is untouched, so the WAVs and sidecars still line
 * up with the new picture.
 */
function plotCommand(values) {
  if (!values.report) throw new CliError('plot needs --report <report.json>');
  if (!values.out) throw new CliError('plot needs --out <file.svg>');
  let report;
  try {
    report = JSON.parse(readFileSync(values.report, 'utf8'));
  } catch (error) {
    throw new CliError(`cannot read report ${values.report}: ${error.message}`);
  }
  const results = report.results ?? {};
  const options = results.options ?? {};
  const timeline = report.timeline ?? {};
  if (!Number.isInteger(timeline.frames) || !timeline.sampleRate) {
    throw new CliError(`${values.report} is not a duck report (missing timeline.frames / timeline.sampleRate)`);
  }
  const regions = results.regions ?? [];
  const columns = envelopeColumns({
    gains: buildGainCurve(timeline.frames, timeline.sampleRate, regions, options),
    frames: timeline.frames,
    sampleRate: timeline.sampleRate,
    regions,
    options,
  }, 0.01);
  const svg = renderGainSvg({
    duration: timeline.duration,
    columns,
    segments: envelopeSegments({ frames: timeline.frames, sampleRate: timeline.sampleRate, regions, options }),
    floorDb: options.depthDb ?? -14,
    title: `${report.files?.mix ?? 'duck'} — ducking gain`,
  });
  writeText(values.out, svg);
  if (!values.quiet) process.stdout.write(`duck plot: ${values.out}\n`);
}

// Rebuild the per-frame gain for `duck plot` from the report's regions. Kept
// local so the plot command does not need the source audio.
function buildGainCurve(frames, sampleRate, regions, rawOptions) {
  const gains = new Float64Array(frames);
  gains.fill(1);
  if (!regions.length || !frames) return gains;
  const options = normaliseOptions(rawOptions);
  for (const region of regions) {
    const first = Math.max(0, Math.floor(region.start * sampleRate));
    const last = Math.min(frames, Math.ceil(shapedEndSeconds(region, options) * sampleRate));
    for (let frame = first; frame < last; frame += 1) {
      const value = regionGainAt(frame / sampleRate, region, options);
      if (value < gains[frame]) gains[frame] = value;
    }
  }
  return gains;
}

function main(argv) {
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    process.exitCode = command ? 0 : 1;
    return;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args: normaliseNegativeArgs(argv.slice(1)),
      options: OPTIONS,
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`duck: ${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  try {
    if (command === 'render') renderCommand(values);
    else if (command === 'preview') previewCommand(values);
    else if (command === 'fixtures') fixturesCommand(values);
    else if (command === 'plot') plotCommand(values);
    else throw new CliError(`unknown command "${command}"\n\n${USAGE}`);
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`duck: ${error.message}\n`);
    } else {
      process.stderr.write(`duck: ${error.message}\n`);
    }
    process.exitCode = 2;
  }
}

main(process.argv.slice(2));

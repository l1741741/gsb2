// Command-line entry point for the offline ducking tool.
//
//   node cli/duck.js render   --narration n.wav --bed b.wav --intervals r.txt --out out/
//   node cli/duck.js preview  --narration n.wav --bed b.wav --intervals r.txt --start 2.3 --end 3.5 --out preview.wav
//   node cli/duck.js fixtures --out fixtures/
//
// render:  writes <base>-mix.wav, <base>-bed-ducked.wav, matching
//          *.timeline.json sidecars, <base>-gain.svg, <base>-gain.csv and
//          <base>-report.json
// preview: writes a single audition WAV plus <preview>.timeline.json that
//          states the absolute export position of every boundary.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { readWav, writeWav } from '../src/wav.js';
import { readIntervals, parseIntervals } from '../src/intervals-input.js';
import { renderDucking, sliceForPreview } from '../src/render.js';
import { writeExports } from '../src/export.js';
import { envelopeColumns, envelopeSegments, gainAt, linearToDb } from '../src/envelope.js';
import { renderGainSvg, renderGainText } from '../src/plot.js';
import { FIXTURE_OPTIONS, NARRATION_INTERVALS, scenario, SCENARIOS } from '../fixtures/synthesize.js';

const COMMON_OPTIONS = {
  narration: { type: 'string' },
  bed: { type: 'string' },
  intervals: { type: 'string' },
  'intervals-text': { type: 'string' },
  'interval-unit': { type: 'string', default: 's' },
  depth: { type: 'string', default: '-14' },
  attack: { type: 'string', default: '0.02' },
  release: { type: 'string', default: '0.35' },
  hold: { type: 'string', default: '0.25' },
  'bed-gain': { type: 'string', default: '0' },
  'mix-gain': { type: 'string', default: '0' },
  'bit-depth': { type: 'string' },
  encoding: { type: 'string' },
  out: { type: 'string' },
  'base-name': { type: 'string', default: 'duck' },
  start: { type: 'string' },
  end: { type: 'string' },
  json: { type: 'boolean', default: false },
  quiet: { type: 'boolean', default: false },
};

function fail(message) {
  process.stderr.write(`duck: ${message}\n`);
  process.exit(2);
}

function numberOption(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) fail(`--${name} must be a number, got "${value}"`);
  return parsed;
}

function percentileDb(columns) {
  // 5th percentile of ducked gains is a robust "how deep did it actually duck"
  // figure for the report; fully-open columns are excluded.
  const ducked = columns.filter((column) => column.minDb < -1).map((column) => column.minDb).sort((a, b) => a - b);
  if (!ducked.length) return null;
  return ducked[Math.floor(ducked.length * 0.05)];
}

function loadIntervals(values) {
  if (values['interval-unit'] !== 's' && values['interval-unit'] !== 'ms') {
    fail('--interval-unit must be "s" or "ms"');
  }
  if (values.intervals) {
    if (!existsSync(values.intervals)) fail(`interval file not found: ${values.intervals}`);
    return readIntervals(values.intervals, { unit: values['interval-unit'] });
  }
  if (values['intervals-text']) {
    return parseIntervals(values['intervals-text'], { unit: values['interval-unit'] });
  }
  fail('provide --intervals <file> or --intervals-text <text>');
  return [];
}

function duckingOptions(values) {
  return {
    depthDb: numberOption(values.depth, 'depth'),
    attack: numberOption(values.attack, 'attack'),
    release: numberOption(values.release, 'release'),
    hold: numberOption(values.hold, 'hold'),
    bedGainDb: numberOption(values['bed-gain'], 'bed-gain'),
    mixGainDb: numberOption(values['mix-gain'], 'mix-gain'),
  };
}

function outputFormat(values) {
  const format = {};
  if (values['bit-depth'] !== undefined) format.bitDepth = numberOption(values['bit-depth'], 'bit-depth');
  if (values.encoding !== undefined) {
    if (values.encoding !== 'int' && values.encoding !== 'float') fail('--encoding must be int or float');
    format.encoding = values.encoding;
  }
  return format;
}

function loadTracks(values) {
  if (!values.narration || !values.bed) fail('both --narration and --bed WAV files are required');
  for (const path of [values.narration, values.bed]) {
    if (!existsSync(path)) fail(`input not found: ${path}`);
  }
  const narration = readWav(values.narration);
  const bed = readWav(values.bed);
  return { narration, bed };
}

function formatPeak(peak) {
  return `${peak.peakDb.toFixed(2)} dBFS`;
}

function renderCommand(values) {
  const { narration, bed } = loadTracks(values);
  const intervals = loadIntervals(values);
  const options = duckingOptions(values);
  const rendered = renderDucking({ narration, bed, intervals, options: { ...options, ...outputFormat(values) } });

  const outDir = values.out ?? join('ducking-out', basename(values.narration).replace(/\.wav$/i, ''));
  const baseName = values['base-name'];
  const files = writeExports(rendered, { outDir, baseName });

  const columns = envelopeColumns(rendered.envelope, 0.01);
  const segments = envelopeSegments(rendered.envelope);
  const svg = renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    windowStart: 0,
    windowEnd: rendered.timeline.duration,
    segments,
    floorDb: rendered.envelope.options.depthDb,
  });
  const csv = ['start,end,minGainDb,maxGainDb', ...columns.map((c) => `${c.start.toFixed(3)},${c.end.toFixed(3)},${c.minDb.toFixed(2)},${c.maxDb.toFixed(2)}`)].join('\n');
  writeFileSync(join(outDir, `${baseName}-gain.svg`), svg);
  writeFileSync(join(outDir, `${baseName}-gain.csv`), csv);

  const summary = {
    ...files.report,
    segments: segments.map((segment) => ({
      kind: segment.kind,
      region: segment.index,
      start: segment.start,
      end: segment.end,
    })),
    effectiveDuckDb: percentileDb(columns),
    files: { ...files.report.files, gainSvg: `${baseName}-gain.svg`, gainCsv: `${baseName}-gain.csv`, report: basename(files.reportPath) },
  };
  writeFileSync(files.reportPath, JSON.stringify(summary, null, 2));

  if (values.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (!values.quiet) {
    const t = summary.timeline;
    process.stdout.write(`duck render\n`);
    process.stdout.write(`  timeline     ${t.start.toFixed(3)}..${t.end.toFixed(3)} s @ ${t.sampleRate} Hz, ${t.channels} ch (${t.channelLayout.join(' ')})\n`);
    process.stdout.write(`  narration    ${narration.frames} frames / ${narration.duration.toFixed(3)} s, ${narration.channels} ch -> padded to ${t.frames} frames\n`);
    process.stdout.write(`  bed          ${bed.frames} frames / ${bed.duration.toFixed(3)} s, ${bed.channels} ch -> padded to ${t.frames} frames\n`);
    process.stdout.write(`  intervals    ${summary.results.merge.inputIntervals} given -> ${summary.results.merge.mergedByOverlap} after overlap merge -> ${summary.results.merge.mergedWithHoldBridge} after hold bridge\n`);
    for (const region of summary.results.regions) {
      process.stdout.write(`    region ${region.index}: ${region.start.toFixed(3)}..${region.end.toFixed(3)} s  hold->${region.holdEndSeconds.toFixed(3)}  release->${region.releaseEndSeconds.toFixed(3)}\n`);
    }
    process.stdout.write(`  depth        requested ${rendered.envelope.options.depthDb} dB at full hold; effective ${(summary.effectiveDuckDb ?? 0).toFixed(2)} dB (5th pct)\n`);
    process.stdout.write(`  mix peak     ${formatPeak(rendered.peaks.mix)}   bed peak ${formatPeak(rendered.peaks.bed)}\n`);
    if (summary.warnings.length) {
      for (const warning of summary.warnings) process.stdout.write(`  WARNING      [${warning.code}] ${warning.message}\n`);
    } else {
      process.stdout.write(`  range        OK, all samples within +/-1.0\n`);
    }
    process.stdout.write(`  gain plot\n${renderGainText({ duration: t.duration, columns, floorDb: rendered.envelope.options.depthDb - 2 })}\n`);
    process.stdout.write(`  files\n`);
    for (const [key, value] of Object.entries(summary.files)) process.stdout.write(`    ${key.padEnd(12)} ${join(outDir, value)}\n`);
  }
}

function previewCommand(values) {
  const { narration, bed } = loadTracks(values);
  const intervals = loadIntervals(values);
  const options = duckingOptions(values);
  if (values.start === undefined || values.end === undefined) fail('preview needs --start and --end in seconds of the export timeline');
  const start = numberOption(values.start, 'start');
  const end = numberOption(values.end, 'end');
  if (end <= start) fail('--end must be greater than --start');

  // Render the *whole* export, then slice it. This is what makes a preview
  // that starts mid-region land on the export's position: the preview is a
  // window onto the already-computed timeline, not an independently ducked
  // render starting at t=0.
  const rendered = renderDucking({ narration, bed, intervals, options: { ...options, ...outputFormat(values) } });
  const preview = sliceForPreview(rendered, start, end);

  const outPath = values.out ?? join('ducking-out', `preview-${start.toFixed(2)}-${end.toFixed(2)}.wav`);
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeWav(outPath, {
    sampleRate: preview.sampleRate,
    channels: preview.channels,
    bitDepth: rendered.format.bitDepth,
    encoding: rendered.format.encoding,
    data: preview.data,
  });

  const exportGainAtStart = gainAt(start, rendered.envelope.regions, rendered.envelope.options);
  const previewFirstGain = preview.gains[0];
  const gainMismatch = Math.abs(exportGainAtStart - previewFirstGain) > 1e-9;

  const sidecarPath = outPath.replace(/\.wav$/i, '') + '.timeline.json';
  const sidecar = {
    file: basename(outPath),
    kind: 'preview',
    sampleRate: preview.sampleRate,
    channels: preview.channels,
    frames: preview.frames,
    duration: preview.frames / preview.sampleRate,
    exportTimeline: {
      startSeconds: 0,
      endSeconds: rendered.timeline.duration,
      frames: rendered.timeline.frames,
      sampleRate: preview.sampleRate,
    },
    offset: {
      startFrame: preview.startFrame,
      endFrame: preview.endFrame,
      startSeconds: preview.startSeconds,
      endSeconds: preview.endSeconds,
    },
    mapping: {
      formula: 'previewSecond + offsetStartSeconds = exportSecond',
      offsetStartSeconds: preview.startSeconds,
    },
    startGain: {
      exportDb: linearToDb(exportGainAtStart),
      previewFirstSampleDb: linearToDb(previewFirstGain),
    },
    options: rendered.envelope.options,
    regions: rendered.timeline.regions,
    warnings: rendered.timeline.warnings,
  };
  writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

  // Full-timeline plot with this window highlighted, so the reader sees the
  // local position and the export position in one picture.
  const columns = envelopeColumns(rendered.envelope, 0.01);
  const svg = renderGainSvg({
    duration: rendered.timeline.duration,
    columns,
    windowStart: preview.startSeconds,
    windowEnd: preview.endSeconds,
    segments: envelopeSegments(rendered.envelope),
    floorDb: rendered.envelope.options.depthDb,
    title: `Preview ${preview.startSeconds.toFixed(2)}-${preview.endSeconds.toFixed(2)}s`,
  });
  const svgPath = outPath.replace(/\.wav$/i, '') + '.gain.svg';
  writeFileSync(svgPath, svg);
  const csv = ['previewSecond,exportSecond,minGainDb,maxGainDb', ...columns
    .filter((c) => c.end >= preview.startSeconds && c.start <= preview.endSeconds)
    .map((c) => `${(c.start - preview.startSeconds).toFixed(3)},${c.start.toFixed(3)},${c.minDb.toFixed(2)},${c.maxDb.toFixed(2)}`)].join('\n');
  const csvPath = outPath.replace(/\.wav$/i, '') + '.gain.csv';
  writeFileSync(csvPath, csv);

  const summary = {
    preview: sidecar,
    gainMismatch,
    files: { preview: outPath, sidecar: sidecarPath, gainSvg: svgPath, gainCsv: csvPath },
  };

  if (values.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (!values.quiet) {
    process.stdout.write(`duck preview\n`);
    process.stdout.write(`  export range  ${rendered.timeline.duration.toFixed(3)} s timeline, ${rendered.timeline.frames} frames\n`);
    process.stdout.write(`  window        ${preview.startSeconds.toFixed(3)}..${preview.endSeconds.toFixed(3)} s  (frames ${preview.startFrame}..${preview.endFrame}, ${preview.frames} frames)\n`);
    process.stdout.write(`  map to export previewSecond + ${preview.startSeconds.toFixed(6)} s = export second\n`);
    process.stdout.write(`  gain at start export ${sidecar.startGain.exportDb.toFixed(3)} dB, preview first sample ${sidecar.startGain.previewFirstSampleDb.toFixed(3)} dB  ${gainMismatch ? 'MISMATCH' : 'match'}\n`);
    process.stdout.write(`  FILE          ${outPath}\n`);
    process.stdout.write(`  SIDECAR       ${sidecarPath}\n`);
    process.stdout.write(`  GAIN          ${svgPath}\n`);
  }
}

function fixturesCommand(values) {
  if (values.out === undefined) fail('fixtures needs --out <directory>');
  const outDir = values.out;
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const name of SCENARIOS) {
    const fixture = scenario(name);
    const narrationPath = join(outDir, `${name}-narration.wav`);
    const bedPath = join(outDir, `${name}-bed.wav`);
    writeWav(narrationPath, fixture.narration);
    writeWav(bedPath, fixture.bed);
    const intervalsPath = join(outDir, `${name}-intervals.txt`);
    writeFileSync(intervalsPath, fixture.intervals.map((i) => `${i.start} ${i.end}`).join('\n') + '\n');
    written.push({ name, narrationPath, bedPath, intervalsPath, options: FIXTURE_OPTIONS });
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ scenarios: written, intervals: NARRATION_INTERVALS }, null, 2)}\n`);
  } else if (!values.quiet) {
    for (const item of written) {
      process.stdout.write(`fixture ${item.name}: ${item.narrationPath}  ${item.bedPath}  ${item.intervalsPath}\n`);
    }
    process.stdout.write(`defaults ${JSON.stringify(FIXTURE_OPTIONS)}\n`);
  }
}

// Node's parseArgs treats a value starting with "-" as another option, so
// `--depth -16` is rejected as ambiguous. Numeric options in this CLI
// legitimately take negative values, so fold them into "--opt=-16" first.
const NEGATIVE_CAPABLE = new Set(['depth', 'bed-gain', 'mix-gain']);

function normaliseNegativeArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--') && !arg.includes('=') && NEGATIVE_CAPABLE.has(arg.slice(2))) {
      const next = args[i + 1];
      if (next !== undefined && /^-\d*\.?\d+$/.test(next)) {
        out.push(`${arg}=${next}`);
        i += 1;
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

function main(argv) {
  const command = argv[0];
  const rest = argv.slice(1);
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write('usage: duck <render|preview|fixtures> [options]\n');
    process.exit(command ? 0 : 1);
  }
  let values;
  try {
    ({ values } = parseArgs({ args: normaliseNegativeArgs(rest), options: COMMON_OPTIONS, allowPositionals: false }));
  } catch (error) {
    fail(error.message);
  }
  try {
    if (command === 'render') renderCommand(values);
    else if (command === 'preview') previewCommand(values);
    else if (command === 'fixtures') fixturesCommand(values);
    else fail(`unknown command "${command}"`);
  } catch (error) {
    fail(error.message);
  }
}

main(process.argv.slice(2));

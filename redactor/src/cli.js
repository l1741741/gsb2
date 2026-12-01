#!/usr/bin/env node
/**
 * CLI for offline meeting-recording redaction.
 *
 *   node src/cli.js --input meeting.wav --markers markers.json --out out/
 *
 * The input file is opened read-only. Outputs:
 *   <stem>.redacted.wav   archive copy: same rate/depth/channels, same length
 *   <stem>.preview.wav    mono 16-bit downmix, same length, patches replaced
 *   report.json           per-marker outcome, conflicts, verification
 *   boundary/*.wav        original/replacement/proof clips at every patch edge
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { redactMeeting } from './pipeline.js';
import { REPLACEMENTS } from './intervals.js';

const USAGE = `Usage:
  node src/cli.js --input <source.wav> --markers <markers.json> --out <dir> [options]

Options:
  --default-replacement <silence|tone>  used by markers without a mode (default: silence)
  --prefix <name>                       output file stem (default: input file stem)
  --no-boundary-clips                   skip writing boundary/*.wav clips
  --include-original-bounds             also export unmasked reference excerpts (off by
                                        default: extra copies of the original audio)
  --json                                print the full report to stdout
  --help                                show this message

Markers file format (either a bare array or { "markers": [...] }):
  [
    { "id": "intro-name", "startMs": 1200, "endMs": 3400, "replacement": "silence" },
    { "id": "aside",      "startMs": 9000, "endMs": null }
  ]

Intervals are [startMs, endMs). Invalid, out-of-file and edge-clamped markers are
listed separately in the report, never silently dropped.
`;

function parseArgs(argv) {
  const options = {
    input: null,
    markers: null,
    out: null,
    defaultReplacement: 'silence',
    prefix: null,
    writeBoundaryClips: true,
    includeOriginalBounds: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--input': options.input = next(); break;
      case '--markers': options.markers = next(); break;
      case '--out': options.out = next(); break;
      case '--default-replacement': options.defaultReplacement = next(); break;
      case '--prefix': options.prefix = next(); break;
      case '--no-boundary-clips': options.writeBoundaryClips = false; break;
      case '--include-original-bounds': options.includeOriginalBounds = true; break;
      case '--json': options.json = true; break;
      case '--help': case '-h': options.help = true; break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function readMarkers(path) {
  const parsed = JSON.parse(readFileSync(resolve(path), 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.markers)) return parsed.markers;
  throw new Error(`${path}: expected an array of markers or an object with a "markers" array`);
}

function formatMs(value) {
  return Number.isFinite(value) ? `${value.toFixed(3)} ms` : '—';
}

function printSummary(report) {
  const { input, summary } = report;
  const lines = [];
  lines.push(`Input : ${input.sampleRate} Hz, ${input.channels} ch, ${input.bitsPerSample}-bit, ${input.frames} frames (${input.durationMs.toFixed(1)} ms)`);
  lines.push(`Archive: ${report.output.archive.frames} frames, ${report.output.archive.channels} ch — ${report.checks.timelineAndChannelsPreserved ? 'timeline and channels preserved' : 'MISMATCH'}`);
  lines.push(`Preview: ${report.output.preview.channels} ch downmix, ${report.output.preview.frames} frames`);
  lines.push('');
  lines.push(
    `Markers: ${summary.totalMarkers} total, ${summary.appliedMarkers} applied, ${summary.invalidMarkers} invalid, ` +
    `${summary.boundaryMarkers} touching a file edge (${summary.clippedMarkers} clamped), ${summary.mergedMarkers} merged by conflicts`,
  );
  lines.push(
    `Patches: ${summary.patchCount} (${summary.silencePatches} silence, ${summary.tonePatches} tone), ` +
    `${summary.redactedFrames} frames redacted (${summary.redactedMs.toFixed(1)} ms, ${(summary.coverageRatio * 100).toFixed(3)}%)`,
  );
  lines.push('');
  lines.push('Per marker:');

  for (const marker of report.markers) {
    if (marker.status === 'invalid') {
      lines.push(`  ✗ ${marker.id}: INVALID — ${marker.invalidReason.code}: ${marker.invalidReason.detail}`);
      continue;
    }
    const edge = marker.boundary.start || marker.boundary.end
      ? ` [edge: ${[marker.boundary.start ? 'start' : null, marker.boundary.end ? 'end' : null].filter(Boolean).join('+')}${marker.clipped.start || marker.clipped.end ? ', clamped' : ''}]`
      : '';
    lines.push(
      `  ✓ ${marker.id}: samples ${marker.effective.startSample}–${marker.effective.endSample} (${marker.effective.frameCount} frames, ${formatMs(marker.effective.startMs)}–${formatMs(marker.effective.endMs)}) ` +
      `→ ${marker.effective.replacement}${marker.merged ? ', merged' : ''}${edge}`,
    );
    for (const note of marker.notes) lines.push(`      note: ${note}`);
  }

  if (report.conflicts.length > 0) {
    lines.push('');
    lines.push('Conflicts:');
    for (const conflict of report.conflicts) {
      lines.push(
        `  ${conflict.type}: ${conflict.markers.join(' ↔ ')} at samples ${conflict.sampleRange[0]}–${conflict.sampleRange[1]}` +
        `${conflict.replacements[0] !== conflict.replacements[1] ? ` (${conflict.replacements.join(' vs ')})` : ''}`,
      );
      lines.push(`      ${conflict.resolution}`);
      for (const note of conflict.notes ?? []) lines.push(`      note: ${note}`);
    }
  }

  lines.push('');
  lines.push('Checks:');
  for (const [name, ok] of Object.entries(report.checks)) {
    lines.push(`  ${ok ? '✓' : '✗'} ${name}`);
  }
  lines.push('');
  lines.push(`Outputs: ${report.files.archive}`);
  lines.push(`         ${report.files.preview}`);
  lines.push(`         ${report.files.report}`);
  lines.push(`         ${report.files.reportMarkdown}`);
  if (report.files.boundaryDir) lines.push(`         ${report.files.boundaryDir}/`);
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`error: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.input || !options.markers || !options.out) {
    console.error(`error: --input, --markers and --out are required\n\n${USAGE}`);
    return 2;
  }
  if (!REPLACEMENTS.includes(options.defaultReplacement)) {
    console.error(`error: --default-replacement must be one of ${REPLACEMENTS.join(', ')}`);
    return 2;
  }

  try {
    const markers = readMarkers(options.markers);
    const report = redactMeeting({
      input: options.input,
      markers,
      outputDir: options.out,
      defaultReplacement: options.defaultReplacement,
      prefix: options.prefix,
      writeBoundaryClips: options.writeBoundaryClips,
      includeOriginalBounds: options.includeOriginalBounds,
    });
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else console.log(printSummary(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) process.exitCode = main();

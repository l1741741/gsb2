/**
 * End-to-end redaction pipeline used by both the CLI and the tests.
 *
 * `redactMeeting` is pure with respect to its input: the source WAV is read,
 * decoded, copied, and never written back. All produced files go into the
 * requested output directory.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, basename, extname } from 'node:path';
import { readAudioFile, writeAudioFile } from './audio-io.js';
import { planRedaction } from './intervals.js';
import { renderRedacted, renderPodcastPreview } from './engines.js';
import { buildEvidence, renderMarkdownReport } from './report.js';

const PREVIEW_BITS = 16;

function slug(name) {
  return name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'clip';
}

/**
 * @param {object} options
 * @param {string} options.input        path to the source WAV (never modified)
 * @param {Array} options.markers       millisecond markers
 * @param {string} options.outputDir    directory for all products
 * @param {'silence'|'tone'} [options.defaultReplacement='silence']
 * @param {string} [options.prefix]     output file prefix (defaults to input name)
 * @param {boolean} [options.writeBoundaryClips=true]
 * @param {boolean} [options.includeOriginalBounds=false] also export the
 *        unmasked reference excerpt for each edge. Off by default: a redaction
 *        tool should not scatter copies of the original audio it was asked to
 *        remove. The reviewer still has the source file.
 */
export function redactMeeting({
  input,
  markers,
  outputDir,
  defaultReplacement = 'silence',
  prefix,
  writeBoundaryClips = true,
  includeOriginalBounds = false,
}) {
  const original = readAudioFile(input);
  const plan = planRedaction(markers, {
    sampleRate: original.sampleRate,
    sampleCount: original.sampleCount,
    defaultReplacement,
  });

  const archiveChannels = renderRedacted(original.data, plan, original.sampleRate);
  const previewChannels = renderPodcastPreview(original.data, plan, original.sampleRate);

  const out = resolve(outputDir);
  mkdirSync(out, { recursive: true });
  const stem = slug(prefix ?? basename(original.path, extname(original.path)));

  // The archive keeps the source rate, depth and channel count; the preview is
  // a mono 16-bit downmix for podcast playback. Neither is time-compressed.
  const archive = writeAudioFile(
    join(out, `${stem}.redacted.wav`),
    archiveChannels,
    original.sampleRate,
    original.bitsPerSample,
  );
  // Same sample rate as the source: resampling would change the length and,
  // for a preview that must stay aligned with the archive, that is not allowed.
  const preview = writeAudioFile(
    join(out, `${stem}.preview.wav`),
    previewChannels,
    original.sampleRate,
    PREVIEW_BITS,
  );

  const evidence = buildEvidence({
    original,
    archiveBytes: archive.bytes,
    previewBytes: preview.bytes,
    archiveExpected: archiveChannels,
    previewExpected: previewChannels,
    plan,
    archiveBits: original.bitsPerSample,
    previewBits: PREVIEW_BITS,
  });

  const manifest = {
    inputPath: original.path,
    outputDir: out,
    fileNames: {
      archive: basename(archive.path),
      preview: basename(preview.path),
    },
    files: {
      archive: archive.path,
      preview: preview.path,
      report: join(out, 'report.json'),
      reportMarkdown: join(out, 'report.md'),
      boundaryDir: join(out, 'boundary'),
    },
    ...evidence,
  };


  const boundaryDir = writeBoundaryClips ? join(out, 'boundary') : null;
  if (boundaryDir) mkdirSync(boundaryDir, { recursive: true });
  // The leak/proof checks are cheap and stay in the report even when the audio
  // clips themselves are not exported, so `--no-boundary-clips` does not hide
  // evidence; it only skips the shorthand listening files.
  manifest.boundaryClips = evidence.boundaryClips.map((clip) => {
    const entry = {
      patch: clip.patch,
      edge: clip.edge,
      edgeSample: clip.edgeSample,
      edgeMs: clip.edgeMs,
      startSample: clip.startSample,
      endSample: clip.endSample,
      windowStartMs: clip.startMs,
      windowEndMs: clip.endMs,
      files: null,
      leakCheck: clip.leakCheck,
      proofCheck: clip.proofCheck,
    };
    if (!boundaryDir) return entry;
    const name = `patch${String(clip.patch).padStart(2, '0')}-${clip.edge}-at-${Math.round(clip.edgeMs)}ms`;
    const redactedPath = join(boundaryDir, `${name}.redacted.wav`);
    const proofPath = join(boundaryDir, `${name}.proof.wav`);
    writeFileSync(redactedPath, clip.redactedWav);
    writeFileSync(proofPath, clip.proofWav);
    entry.files = { redacted: redactedPath, proof: proofPath };
    if (includeOriginalBounds) {
      const referencePath = join(boundaryDir, `${name}.reference-original.wav`);
      writeFileSync(referencePath, clip.originalWav);
      entry.files.referenceOriginal = referencePath;
      entry.containsOriginalAudio = true;
    }
    return entry;
  });
  if (!boundaryDir) manifest.files.boundaryDir = null;
  manifest.summary = { ...manifest.summary, boundaryClips: manifest.boundaryClips.length };

  const plain = stripBinary(manifest);
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(plain, null, 2)}\n`);
  writeFileSync(join(out, 'report.md'), renderMarkdownReport(plain));
  return { ...plain, plan };
}

function stripBinary(manifest) {
  const clone = { ...manifest };
  delete clone.plan;
  if (Array.isArray(clone.boundaryClips)) {
    clone.boundaryClips = clone.boundaryClips.map(({ originalWav, redactedWav, proofWav, ...rest }) => rest);
  }
  return clone;
}

export { PREVIEW_BITS };

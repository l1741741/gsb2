/**
 * Evidence generation.
 *
 * The report answers, for every marker: which samples did it finally reach,
 * what conflicts touched it, and whether the output around it is provably free
 * of original audio. Verification is done by decoding the files actually
 * written to disk — not by trusting the in-memory plan — so an encoding or
 * write bug cannot hide behind a green summary.
 */

import { relative, isAbsolute } from 'node:path';
import { decodeWav, encodeWav } from './wav.js';
import { renderSilentMasks } from './engines.js';

const BOUNDARY_WINDOW_MS = 25;

function ms(sample, sampleRate) {
  return (sample / sampleRate) * 1000;
}

function peakLevel(channels, start, end) {
  let peak = 0;
  for (const channel of channels) {
    for (let i = start; i < end; i += 1) {
      const level = Math.abs(channel[i]);
      if (level > peak) peak = level;
    }
  }
  return peak;
}

/**
 * Compare a rendered output against the raw original.
 *
 * Two claims are checked here:
 *  1. Every frame outside the patches is bit-identical to the original.
 *  2. Every frame inside a *silence* patch is exactly zero, i.e. the original
 *     signal cannot resynthesise. Tone patches are verified separately against
 *     the synthesized reference render, because a tone is not expected to be
 *     zero.
 */
export function verifyRender(original, rendered, patches) {
  if (original.channels !== rendered.channels) {
    return { ok: false, reason: `channel count changed from ${original.channels} to ${rendered.channels}` };
  }
  if (original.sampleCount !== rendered.sampleCount) {
    return {
      ok: false,
      reason: `frame count changed from ${original.sampleCount} to ${rendered.sampleCount} (timeline must be preserved)`,
    };
  }

  const leaks = [];
  const untouchedDiffs = [];
  const silentPatchPeaks = [];
  const patchedFrames = new Uint8Array(original.sampleCount);
  for (const patch of patches) patchedFrames.fill(1, patch.startSample, patch.endSample);

  for (let channel = 0; channel < original.channels; channel += 1) {
    const before = original.data[channel];
    const after = rendered.data[channel];
    for (let frame = 0; frame < original.sampleCount; frame += 1) {
      if (!patchedFrames[frame] && before[frame] !== after[frame]) untouchedDiffs.push({ channel, frame });
    }
  }

  for (const patch of patches) {
    if (patch.replacement !== 'silence') continue;
    for (let channel = 0; channel < rendered.channels; channel += 1) {
      const data = rendered.data[channel];
      for (let frame = patch.startSample; frame < patch.endSample; frame += 1) {
        if (data[frame] !== 0) {
          leaks.push({ channel, frame });
          break;
        }
      }
    }
    const peak = peakLevel(rendered.data, patch.startSample, patch.endSample);
    if (peak !== 0) silentPatchPeaks.push({ patch: patch.index, peak });
  }

  const firstUntouchedDiff = untouchedDiffs[0] ?? null;
  const firstLeak = leaks[0] ?? null;
  return {
    ok: untouchedDiffs.length === 0 && leaks.length === 0 && silentPatchPeaks.length === 0,
    untouchedFrameDiffs: untouchedDiffs.length,
    firstUntouchedDiff,
    originalSampleLeaks: leaks.length,
    firstLeak,
    silentPatchesWithEnergy: silentPatchPeaks,
  };
}

/**
 * Compare a rendered file (on disk) to an expected in-memory render, after
 * quantisation to the file's own PCM depth. Returns the largest absolute
 * difference in PCM steps and in normalised units.
 */
export function compareRenderedFile(renderedFile, expectedChannels, bitsPerSample) {
  const decoded = renderedFile.data;
  const scale = 2 ** (bitsPerSample - 1);
  let maxStep = 0;
  for (let channel = 0; channel < decoded.length; channel += 1) {
    const expected = expectedChannels[channel];
    const actual = decoded[channel];
    if (actual.length !== expected.length) {
      throw new Error(`rendered channel ${channel} has ${actual.length} frames, expected ${expected.length}`);
    }
    for (let frame = 0; frame < expected.length; frame += 1) {
      const step = Math.abs(actual[frame] - expected[frame]) * scale;
      if (step > maxStep) maxStep = step;
    }
  }
  return { maxPcmSteps: maxStep, maxNormalised: maxStep / scale };
}

/**
 * Export short excerpts that straddle each patch edge so a reviewer can listen
 * for a leaked syllable tail or a click. Excerpts contain original audio on
 * one side and replacement on the other, by construction.
 */
export function buildBoundaryExcerpts(audio, plan, { windowMs = BOUNDARY_WINDOW_MS } = {}) {
  const windowFrames = Math.round((windowMs / 1000) * audio.sampleRate);
  const excerpts = [];
  const seen = new Set();
  for (const patch of plan.patches) {
    for (const edge of ['startSample', 'endSample']) {
      const anchor = patch[edge];
      const start = Math.max(0, anchor - windowFrames);
      const end = Math.min(audio.sampleCount, anchor + windowFrames);
      const key = `${start}:${end}`;
      if (seen.has(key) || end <= start) continue;
      seen.add(key);
      excerpts.push({
        patch: patch.index,
        edge: edge === 'startSample' ? 'start' : 'end',
        edgeSample: anchor,
        edgeMs: ms(anchor, audio.sampleRate),
        startSample: start,
        endSample: end,
        startMs: ms(start, audio.sampleRate),
        endMs: ms(end, audio.sampleRate),
      });
    }
  }
  return excerpts;
}

function buildExcerptAudio(channels, sampleRate, bitsPerSample, start, end) {
  const slices = channels.map((channel) => channel.subarray(start, end));
  return encodeWav(slices, sampleRate, bitsPerSample);
}

/**
 * Full evidence bundle: per-marker outcomes, conflict log, verification of the
 * exact bytes written, and boundary listening clips (original | redacted pairs).
 *
 * @param {object} params
 * @param {ReturnType<import('./wav.js').decodeWav>} params.original
 * @param {Buffer|Uint8Array} params.archiveBytes
 * @param {Buffer|Uint8Array} params.previewBytes
 * @param {Float32Array[]} params.archiveExpected
 * @param {Float32Array[]} params.previewExpected
 * @param {ReturnType<import('./intervals.js').planRedaction>} params.plan
 * @param {number} params.previewBits
 * @param {number} params.archiveBits
 */
export function buildEvidence({
  original,
  archiveBytes,
  previewBytes,
  archiveExpected,
  previewExpected,
  plan,
  archiveBits,
  previewBits,
}) {
  const archive = decodeWav(archiveBytes);
  const preview = decodeWav(previewBytes);

  const archiveVerification = verifyRender(original, archive, plan.patches);
  const archiveFileCheck = compareRenderedFile(archive, archiveExpected, archiveBits);
  const previewFileCheck = compareRenderedFile(preview, previewExpected, previewBits);

  const previewDownmixCheck = preview.channels === 1
    ? {
        ok: preview.data[0].length === original.sampleCount,
        frames: preview.data[0].length,
        peak: peakLevel([preview.data[0]], 0, preview.data[0].length),
      }
    : { ok: false, reason: `preview has ${preview.channels} channels; expected a mono downmix` };

  const boundaryExcerpts = buildBoundaryExcerpts(original, plan);
  const clips = boundaryExcerpts.map((excerpt) => {
    const channelSlices = original.data.map((channel) => channel.subarray(excerpt.startSample, excerpt.endSample));
    // The proof excerpt is the same window with every patch hard-silenced and no
    // tone. It is the clip a reviewer uses to confirm no source audio survives:
    // inside the patch there is literally nothing but zeroes.
    const localPatches = plan.patches
      .map((patch) => ({
        ...patch,
        // Clamp to the excerpt window; TypedArray.fill treats negative offsets
        // as "from the end", which would silently verify the wrong frames.
        startSample: Math.max(0, patch.startSample - excerpt.startSample),
        endSample: Math.min(channelSlices[0].length, patch.endSample - excerpt.startSample),
      }))
      .filter((patch) => patch.endSample > patch.startSample);
    const proofChannels = renderSilentMasks(channelSlices, { patches: localPatches });

    const originalClip = encodeWav(channelSlices, original.sampleRate, original.bitsPerSample);
    const redactedClip = buildExcerptAudio(archiveExpected, original.sampleRate, archiveBits, excerpt.startSample, excerpt.endSample);
    const proofClip = encodeWav(proofChannels, original.sampleRate, original.bitsPerSample);

    const decodedOriginal = decodeWav(originalClip);
    const decodedRedacted = decodeWav(redactedClip);
    const decodedProof = decodeWav(proofClip);
    const leak = verifyRender(decodedOriginal, decodedRedacted, localPatches);
    const proof = verifyRender(decodedOriginal, decodedProof, localPatches);
    return {
      ...excerpt,
      originalWav: originalClip,
      redactedWav: redactedClip,
      proofWav: proofClip,
      leakCheck: {
        ok: leak.ok,
        untouchedFrameDiffs: leak.untouchedFrameDiffs,
        silentEnergy: leak.silentPatchesWithEnergy,
      },
      proofCheck: {
        ok: proof.ok,
        untouchedFrameDiffs: proof.untouchedFrameDiffs,
        originalSampleLeaks: proof.originalSampleLeaks,
      },
    };
  });

  const markerReports = plan.markers.map((marker) => ({
    id: marker.id,
    status: marker.status,
    invalidReason: marker.invalidReason,
    input: marker.input,
    effective: marker.status === 'applied'
      ? {
          startSample: marker.startSample,
          endSample: marker.endSample,
          startMs: marker.startMs,
          endMs: marker.endMs,
          frameCount: marker.endSample - marker.startSample,
          replacement: marker.replacement,
        }
      : null,
    boundary: marker.status === 'applied'
      ? { start: marker.boundaryStart, end: marker.boundaryEnd }
      : null,
    clipped: marker.status === 'applied'
      ? { start: marker.clippedStart, end: marker.clippedEnd }
      : null,
    merged: marker.merged ?? false,
    replacementFrames: marker.replacementFrames ?? null,
    replacementOverridden: marker.replacementOverridden ?? false,
    patchIndexes: marker.patchIndexes,
    notes: marker.notes,
  }));

  const allChecks = [
    archiveVerification.ok,
    archiveFileCheck.maxPcmSteps <= 1,
    previewFileCheck.maxPcmSteps <= 1,
    previewDownmixCheck.ok,
    clips.every((clip) => clip.leakCheck.ok && clip.proofCheck.ok),
  ];

  return {
    ok: allChecks.every(Boolean),
    generatedAt: new Date().toISOString(),
    input: {
      sampleRate: original.sampleRate,
      channels: original.channels,
      bitsPerSample: original.bitsPerSample,
      frames: original.sampleCount,
      durationMs: original.durationMs,
    },
    output: {
      archive: {
        channels: archive.channels,
        bitsPerSample: archive.bitsPerSample,
        frames: archive.sampleCount,
        durationMs: archive.durationMs,
        fileVerification: archiveFileCheck,
        renderVerification: archiveVerification,
      },
      preview: {
        channels: preview.channels,
        bitsPerSample: preview.bitsPerSample,
        frames: preview.sampleCount,
        durationMs: preview.durationMs,
        downmix: previewDownmixCheck,
        fileVerification: previewFileCheck,
      },
    },
    timing: {
      rounding: plan.rounding,
      timelinePreserved: archive.sampleCount === original.sampleCount,
      channelLayoutPreserved: archive.channels === original.channels,
      originalFrameCount: original.sampleCount,
      archiveFrameCount: archive.sampleCount,
    },
    markers: markerReports,
    patches: plan.patches,
    conflicts: plan.conflicts,
    summary: plan.summary,
    checks: {
      archiveMatchesExpected: archiveFileCheck.maxPcmSteps <= 1,
      previewMatchesExpected: previewFileCheck.maxPcmSteps <= 1,
      untouchedSamplesIdentical: archiveVerification.untouchedFrameDiffs === 0,
      noOriginalLeakInPatches: archiveVerification.originalSampleLeaks === 0,
      timelineAndChannelsPreserved:
        archive.sampleCount === original.sampleCount && archive.channels === original.channels,
      previewIsMonoPreview: previewDownmixCheck.ok,
      boundaryClipsClean: clips.every((clip) => clip.leakCheck.ok),
      boundaryProofSilent: clips.every((clip) => clip.proofCheck.ok),
    },
    boundaryClips: clips,
    notes: [
      'The archive copy is PCM integer, same sample rate, same channel count and same frame count as the input.',
      'The preview is a mono downmix of the same timeline; marked patches are replaced, never removed, so its duration equals the archive.',
      'Silence is exact digital zero. Tone patches use a short fade at each edge so the transition itself does not click.',
      'The tone fade scales the replacement, never the original; the original is absent from the whole patch, so no source audio is mixed back at the seam.',
      'Each boundary clip comes in three forms: original (reference), redacted (the archive excerpt) and proof (hard-silenced masks, no tone) for leak listening.',
      'Verification decodes the files written to disk and compares them with the in-memory render.',
    ],
  };
}

export { peakLevel };

function checkMark(ok) {
  return ok ? 'PASS' : 'FAIL';
}

function displayPath(path, baseDir) {
  if (!path) return path;
  if (!isAbsolute(path)) return path;
  return relative(baseDir ?? '.', path);
}

/**
 * Human-readable evidence report. The JSON report is the machine-readable
 * source of truth; this keeps the same facts legible to a reviewer who needs
 * to sign off on a recording without writing code.
 */
export function renderMarkdownReport(report) {
  const lines = [];
  const { input, timing } = report;
  lines.push('# Meeting redaction report', '');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Source: \`${displayPath(report.inputPath, report.outputDir) ?? 'input.wav'}\``, '');

  lines.push('## Source', '');
  lines.push('| Property | Value |', '| --- | --- |');
  lines.push(`| Sample rate | ${input.sampleRate} Hz |`);
  lines.push(`| Channels | ${input.channels} |`);
  lines.push(`| PCM depth | ${input.bitsPerSample}-bit |`);
  lines.push(`| Frames | ${input.frames} |`);
  lines.push(`| Duration | ${input.durationMs.toFixed(3)} ms |`);
  lines.push('');

  lines.push('## Outputs', '');
  lines.push('| File | Channels | Depth | Frames | Duration |', '| --- | --- | --- | --- | --- |');
  lines.push(`| archive \`${report.fileNames?.archive ?? '*.redacted.wav'}\` | ${report.output.archive.channels} | ${report.output.archive.bitsPerSample}-bit | ${report.output.archive.frames} | ${report.output.archive.durationMs.toFixed(3)} ms |`);
  lines.push(`| preview \`${report.fileNames?.preview ?? '*.preview.wav'}\` | ${report.output.preview.channels} | ${report.output.preview.bitsPerSample}-bit | ${report.output.preview.frames} | ${report.output.preview.durationMs.toFixed(3)} ms |`);
  lines.push('');
  lines.push(`Timeline preserved: **${checkMark(timing.timelinePreserved)}**; channel layout preserved in the archive: **${checkMark(timing.channelLayoutPreserved)}**.`);
  lines.push(`Rounding: ${report.timing.rounding}.`);
  lines.push('');
  lines.push(`Markers: ${report.summary.totalMarkers} total, ${report.summary.appliedMarkers} applied, ${report.summary.invalidMarkers} invalid, ${report.summary.boundaryMarkers} touching a boundary, ${report.summary.mergedMarkers} merged, ${report.summary.conflicts} conflict pair(s). Patches: ${report.summary.patchCount} (${report.summary.silencePatches} silence, ${report.summary.tonePatches} tone), ${report.summary.redactedFrames} frames redacted.`);
  lines.push('');

  lines.push('## Markers', '');
  lines.push('| ID | Status | Input [start, end) ms | Applied samples | Applied ms | Mode | Notes |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const marker of report.markers) {
    const inputSpan = `${marker.input.startMs ?? '—'}, ${marker.input.endMs ?? '—'}`;
    if (marker.status === 'invalid') {
      lines.push(`| ${marker.id} | INVALID | ${inputSpan} | — | — | ${marker.input.replacement} | ${marker.invalidReason.code}: ${marker.invalidReason.detail} |`);
      continue;
    }
    const notes = [
      marker.boundary.start ? 'touches file start' : null,
      marker.boundary.end ? 'touches file end' : null,
      marker.clipped.start ? 'clamped at start' : null,
      marker.clipped.end ? 'clamped at end' : null,
      marker.merged ? `merged into patches ${marker.patchIndexes.join(', ')}` : null,
      marker.replacementOverridden ? 'replacement mode overridden by a later marker' : null,
      ...marker.notes,
    ].filter(Boolean).join('; ');
    lines.push(
      `| ${marker.id} | applied | ${inputSpan} | ${marker.effective.startSample}–${marker.effective.endSample} (${marker.effective.frameCount}) | ${marker.effective.startMs.toFixed(3)}–${marker.effective.endMs.toFixed(3)} | ${marker.effective.replacement} | ${notes || '—'} |`,
    );
  }
  lines.push('');

  const invalid = report.markers.filter((marker) => marker.status === 'invalid');
  const boundary = report.markers.filter((marker) => marker.status === 'applied' && (marker.boundary.start || marker.boundary.end));
  const merged = report.markers.filter((marker) => marker.status === 'applied' && marker.merged);
  lines.push('### Separate categories', '');
  lines.push(`- Invalid or empty markers (${invalid.length}): ${invalid.length ? invalid.map((marker) => `${marker.id} (${marker.invalidReason.code})`).join(', ') : 'none'}`);
  lines.push(`- Markers touching a file boundary (${boundary.length}): ${boundary.length ? boundary.map((marker) => marker.id).join(', ') : 'none'}`);
  lines.push(`- Markers merged or split by a conflict (${merged.length}): ${merged.length ? merged.map((marker) => marker.id).join(', ') : 'none'}`);
  lines.push('');

  lines.push('## Final patches', '');
  lines.push('| # | Samples | ms | Frames | Replacement | Source markers |', '| --- | --- | --- | --- | --- | --- |');
  for (const patch of report.patches) {
    lines.push(
      `| ${patch.index} | ${patch.startSample}–${patch.endSample} | ${patch.startMs.toFixed(3)}–${patch.endMs.toFixed(3)} | ${patch.frameCount} | ${patch.replacement} | ${patch.sourceMarkerIds.join(', ')} |`,
    );
  }
  if (report.patches.length === 0) lines.push('| — | — | — | — | — | — |');
  lines.push('');

  lines.push('## Conflicts', '');
  if (report.conflicts.length === 0) {
    lines.push('None.', '');
  } else {
    for (const conflict of report.conflicts) {
      lines.push(
        `- **${conflict.type}** between ${conflict.markers.join(' and ')} over samples ` +
        `${conflict.sampleRange[0]}–${conflict.sampleRange[1]} (${conflict.timeRangeMs[0].toFixed(3)}–${conflict.timeRangeMs[1].toFixed(3)} ms). ` +
        `${conflict.resolution}.`,
      );
      for (const note of conflict.notes ?? []) lines.push(`  - ${note}`);
    }
    lines.push('');
  }

  lines.push('## Verification', '');
  lines.push('| Check | Result |', '| --- | --- |');
  for (const [name, ok] of Object.entries(report.checks)) {
    lines.push(`| ${name} | ${checkMark(ok)} |`);
  }
  lines.push('');
  lines.push('`untouchedSamplesIdentical` means every frame outside a patch is bit-identical to the source. `noOriginalLeakInPatches` means every silence patch is exactly digital zero, so no original signal can be recovered or resynthesised from inside it.');
  lines.push('');

  lines.push('## Boundary listening clips', '');
  if (report.boundaryClips.length === 0) {
    lines.push('No patches, so no boundary clips.', '');
  } else {
    lines.push('Each row gives a window that straddles one patch edge. `redacted` is the archive excerpt. `proof` is the same window with the mask hard-silenced (no tone), so a reviewer can confirm by ear that nothing of the source remains inside the masked part. By default no unmasked reference excerpt is exported: the source file itself is the reference, and a redaction tool should not write extra copies of the audio it removed.');
    lines.push('');
    lines.push('| Patch | Edge | Edge at sample (ms) | Window ms | Files | Proof silent |', '| --- | --- | --- | --- | --- | --- |');
    for (const clip of report.boundaryClips) {
      const files = clip.files
        ? ['redacted', 'proof', 'referenceOriginal']
          .filter((key) => clip.files[key])
          .map((key) => `\`${displayPath(clip.files[key], report.outputDir)}\``)
          .join(', ')
        : 'not exported (--no-boundary-clips)';
      lines.push(
        `| ${clip.patch} | ${clip.edge} | ${clip.edgeSample} (${clip.edgeMs.toFixed(3)}) | ${clip.windowStartMs.toFixed(3)}–${clip.windowEndMs.toFixed(3)} | ${files} | ${checkMark(clip.proofCheck?.ok === true)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Notes', '');
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push('');
  return lines.join('\n');
}

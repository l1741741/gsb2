import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFixture } from '../src/fixtures.js';
import { redactMeeting } from '../src/pipeline.js';
import { decodeWav } from '../src/wav.js';

function workspace() {
  return mkdtempSync(join(tmpdir(), 'redactor-test-'));
}

function channelsOf(path) {
  return decodeWav(readFileSync(path));
}

test('produces an archive, a preview, a report and per-edge proof clips', () => {
  const dir = workspace();
  const input = join(dir, 'meeting.wav');
  writeFixture(input, { frequencies: [440, 880], durationMs: 1200, amplitude: 0.5 });
  const sourceBefore = readFileSync(input);

  const outputDir = join(dir, 'out');
  const result = redactMeeting({
    input,
    markers: [
      { id: 'name', startMs: 120, endMs: 320, replacement: 'silence' },
      { id: 'aside', startMs: 700, endMs: 900, replacement: 'tone' },
      { id: 'bad', startMs: 300, endMs: 200 },
    ],
    outputDir,
  });

  assert.equal(result.ok, true, 'all verification checks pass');
  for (const key of ['archive', 'preview', 'report']) {
    assert.ok(existsSync(result.files[key]), `${key} was written`);
    assert.ok(statSync(result.files[key]).size > 0);
  }
  // The source file is never touched.
  assert.deepEqual(readFileSync(input), sourceBefore);

  const archive = channelsOf(result.files.archive);
  assert.equal(archive.sampleRate, 48_000);
  assert.equal(archive.channels, 2);
  assert.equal(archive.bitsPerSample, 16);
  assert.equal(archive.sampleCount, archive.sampleCount);
  assert.equal(archive.durationMs, 1200, 'archive duration matches the source');

  const preview = channelsOf(result.files.preview);
  assert.equal(preview.channels, 1, 'preview is mono');
  assert.equal(preview.sampleCount, archive.sampleCount, 'preview has the same frame count as the archive');

  assert.equal(result.markers.length, 3);
  const bad = result.markers.find((marker) => marker.id === 'bad');
  assert.equal(bad.status, 'invalid');
  assert.equal(bad.invalidReason.code, 'reversed-interval');
  assert.equal(result.summary.appliedMarkers, 2);

  const report = JSON.parse(readFileSync(result.files.report, 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.checks.timelineAndChannelsPreserved, true);
  assert.equal(report.checks.untouchedSamplesIdentical, true);
  assert.equal(report.checks.boundaryProofSilent, true);
});

test('the preview is exactly the mono downmix of the archive, not a shortened cut', () => {
  const dir = workspace();
  const input = join(dir, 'stereo.wav');
  writeFixture(input, { frequencies: [300, 900], durationMs: 800, amplitude: 0.5 });

  const result = redactMeeting({
    input,
    markers: [{ id: 'm', startMs: 200, endMs: 400, replacement: 'tone' }],
    outputDir: join(dir, 'out'),
  });

  const archive = channelsOf(result.files.archive);
  const preview = channelsOf(result.files.preview);
  assert.equal(preview.sampleCount, archive.sampleCount);
  for (let frame = 0; frame < archive.sampleCount; frame += 1) {
    const expected = (archive.data[0][frame] + archive.data[1][frame]) / 2;
    // 16-bit quantisation is the only permitted difference.
    assert.ok(Math.abs(preview.data[0][frame] - expected) <= 2 / 32768, `frame ${frame} downmix`);
  }
});

test('boundary clips exist for every patch edge and the proof clips contain no original audio', () => {
  const dir = workspace();
  const input = join(dir, 'edges.wav');
  writeFixture(input, { frequencies: [440, 660], durationMs: 1000 });

  const result = redactMeeting({
    input,
    markers: [
      { id: 'head', startMs: 0, endMs: 100, replacement: 'silence' },
      { id: 'middle', startMs: 400, endMs: 600, replacement: 'tone' },
      { id: 'tail', startMs: 950, endMs: 1000, replacement: 'silence' },
    ],
    outputDir: join(dir, 'out'),
  });

  assert.equal(result.boundaryClips.length, 6, 'two edges for each of three patches');
  for (const clip of result.boundaryClips) {
    for (const kind of ['redacted', 'proof']) {
      assert.ok(existsSync(clip.files[kind]), `${clip.files[kind]} exists`);
    }
    assert.equal(clip.files.referenceOriginal, undefined, 'original audio is not exported by default');
    assert.equal(clip.proofCheck.ok, true, `proof clip ${clip.patch}-${clip.edge} is clean`);
  }

  // Head and tail patches touch the file boundary; their proof clips are
  // clipped to the file and must still verify.
  const edges = result.boundaryClips.map((clip) => `${clip.patch}:${clip.edge}`).sort();
  assert.ok(edges.includes('0:start'));
  assert.ok(edges.includes('2:end'));
});

test('markers over the same span with different modes leave no unreplaced sample', () => {
  const dir = workspace();
  const input = join(dir, 'conflict.wav');
  writeFixture(input, { frequencies: [440], durationMs: 600 });

  const result = redactMeeting({
    input,
    markers: [
      { id: 'wide', startMs: 100, endMs: 400, replacement: 'tone' },
      { id: 'narrow', startMs: 200, endMs: 300, replacement: 'silence' },
    ],
    outputDir: join(dir, 'out'),
  });

  assert.equal(result.ok, true);
  const archive = channelsOf(result.files.archive);
  const source = channelsOf(input);
  const narrowStart = Math.round(0.2 * 48_000);
  const narrowEnd = Math.round(0.3 * 48_000);

  // Outside all patches the output is bit-identical to the source.
  for (let frame = 0; frame < archive.sampleCount; frame += 1) {
    if (frame >= Math.round(0.1 * 48_000) && frame < Math.round(0.4 * 48_000)) continue;
    assert.equal(archive.data[0][frame], source.data[0][frame], `frame ${frame} untouched`);
  }

  // The narrow silence marker wins inside its span.
  for (let frame = narrowStart; frame < narrowEnd; frame += 1) {
    assert.equal(archive.data[0][frame], 0, 'silence wins in the inner range');
  }

  // The outer tone marker fills the rest of the union: no original sample
  // survives anywhere from 100 ms to 400 ms. Compare against an independently
  // computed faded tone so the guard ramp is accounted for.
  const toneHz = 440;
  const level = 0.12;
  const ramp = Math.round(0.002 * 48_000);
  const toneStart = Math.round(0.1 * 48_000);
  const toneEnd = Math.round(0.4 * 48_000);
  const checkTone = (start, end) => {
    const frames = end - start;
    for (let frame = start; frame < end; frame += 1) {
      const i = frame - start;
      let gain = level;
      if (ramp > 0) {
        if (i < ramp) gain *= i / ramp;
        else if (i >= frames - ramp) gain *= (frames - 1 - i) / ramp;
      }
      const expected = Math.sin((2 * Math.PI * toneHz * frame) / 48_000) * gain;
      assert.ok(Math.abs(archive.data[0][frame] - expected) <= 2 / 32768, `frame ${frame} is the tone, not the source`);
    }
  };
  checkTone(toneStart, narrowStart);
  checkTone(narrowEnd, toneEnd);

  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].type, 'containment');
});

test('the report records the exact applied sample positions and a conflict resolution', () => {
  const dir = workspace();
  const input = join(dir, 'positions.wav');
  writeFixture(input, { frequencies: [440, 550], durationMs: 1000 });

  const result = redactMeeting({
    input,
    markers: [
      { id: 'a', startMs: 10.5, endMs: 20.25 },
      { id: 'b', startMs: 19, endMs: 30 },
    ],
    outputDir: join(dir, 'out'),
  });

  const a = result.markers.find((marker) => marker.id === 'a');
  assert.equal(a.effective.startSample, Math.floor(10.5 * 48));
  assert.equal(a.effective.endSample, Math.ceil(20.25 * 48));
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].type, 'overlap');
  assert.ok(result.conflicts[0].resolution.length > 0);
  const report = JSON.parse(readFileSync(result.files.report, 'utf8'));
  assert.equal(report.patches.length, 1, 'overlap becomes one patch');
});

test('clips the first and last samples when a marker crosses a file boundary', () => {
  const dir = workspace();
  const input = join(dir, 'boundary.wav');
  writeFixture(input, { frequencies: [440, 880], durationMs: 500 });

  const result = redactMeeting({
    input,
    markers: [
      { id: 'lead-in', startMs: -200, endMs: 100 },
      { id: 'trail-out', startMs: 480, endMs: 1200 },
    ],
    outputDir: join(dir, 'out'),
  });

  const lead = result.markers.find((marker) => marker.id === 'lead-in');
  assert.equal(lead.effective.startSample, 0);
  assert.equal(lead.boundary.start, true);
  assert.equal(lead.clipped.start, true);
  const trail = result.markers.find((marker) => marker.id === 'trail-out');
  assert.equal(trail.effective.endSample, 24_000);
  assert.equal(trail.boundary.end, true);
  assert.equal(trail.clipped.end, true);
  assert.equal(result.ok, true);
});

test('a file with no markers is copied through unchanged, still with a report', () => {
  const dir = workspace();
  const input = join(dir, 'clean.wav');
  writeFixture(input, { frequencies: [440], durationMs: 200 });

  const result = redactMeeting({ input, markers: [], outputDir: join(dir, 'out') });
  assert.equal(result.ok, true);
  assert.equal(result.patches.length, 0);
  const archive = channelsOf(result.files.archive);
  assert.equal(archive.sampleCount, 9600);
});

test('input validation rejects missing files and unknown modes before writing output', () => {
  const dir = workspace();
  assert.throws(
    () => redactMeeting({ input: join(dir, 'nope.wav'), markers: [], outputDir: join(dir, 'out') }),
    /ENOENT/,
  );
  const input = join(dir, 'ok.wav');
  writeFixture(input, { frequencies: [440], durationMs: 100 });
  assert.throws(
    () => redactMeeting({
      input,
      markers: [{ startMs: 10, endMs: 20, replacement: 'airhorn' }],
      outputDir: join(dir, 'out'),
    }),
    /unknown replacement/,
  );
  assert.equal(existsSync(join(dir, 'out')), false, 'nothing is written when planning fails');
});

test('the Markdown report carries the same sample positions as the JSON report', () => {
  const dir = workspace();
  const input = join(dir, 'report.wav');
  writeFixture(input, { frequencies: [440, 660], durationMs: 500 });

  const result = redactMeeting({
    input,
    markers: [
      { id: 'nested-wide', startMs: 100, endMs: 400, replacement: 'silence' },
      { id: 'nested-narrow', startMs: 200, endMs: 300, replacement: 'tone' },
      { id: 'invalid', startMs: 450, endMs: 440 },
    ],
    outputDir: join(dir, 'out'),
  });

  const markdown = readFileSync(result.files.reportMarkdown, 'utf8');
  assert.match(markdown, /# Meeting redaction report/);
  assert.match(markdown, /Timeline preserved: \*\*PASS\*\*/);
  assert.match(markdown, new RegExp(`nested-wide \\| applied \\| 100, 400 \\| ${Math.round(0.1 * 48_000)}–${Math.round(0.4 * 48_000)}`));
  assert.match(markdown, /invalid \| INVALID \| 450, 440/);
  assert.match(markdown, /reversed-interval/);
  assert.match(markdown, /## Conflicts/);
  assert.match(markdown, /containment/);
  // Proof clips are referenced by relative name, not an absolute machine path.
  assert.ok(!markdown.includes(dir), 'report avoids absolute temp paths');
  assert.match(markdown, /boundary\/patch00-start-at-100ms\.proof\.wav/);
});

test('rejects an empty WAV instead of producing a zero-length archive', () => {
  const dir = workspace();
  const input = join(dir, 'empty.wav');
  writeFixture(input, { frequencies: [440], durationMs: 0 });
  assert.throws(
    () => redactMeeting({ input, markers: [], outputDir: join(dir, 'out') }),
    /no audio frames/,
  );
});

test('tone seams never mix the source back: audio one frame outside the patch is untouched', () => {
  const dir = workspace();
  const input = join(dir, 'seam.wav');
  // A non-zero, non-periodic source makes an accidental blend visible.
  writeFixture(input, { frequencies: [523.7, 777.3], durationMs: 400, amplitude: 0.9 });

  const result = redactMeeting({
    input,
    markers: [{ id: 'beep', startMs: 100, endMs: 250, replacement: 'tone' }],
    outputDir: join(dir, 'out'),
  });

  const source = channelsOf(input);
  const archive = channelsOf(result.files.archive);
  const patch = result.patches[0];

  assert.equal(patch.replacement, 'tone');
  for (let channel = 0; channel < source.channels; channel += 1) {
    assert.equal(archive.data[channel][patch.startSample - 1], source.data[channel][patch.startSample - 1]);
    assert.equal(archive.data[channel][patch.endSample], source.data[channel][patch.endSample]);
  }

  // A tone may coincidentally equal the source at a handful of frames
  // (both waveforms are periodic). Assert that any such match is rare rather
  // than claiming a mathematical impossibility, and separately assert the
  // output is the synthesised tone over the whole interior.
  const expectedTone = (frame) => Math.sin((2 * Math.PI * 440 * frame) / 48_000) * 0.12;
  const ramp = 96;
  for (let frame = patch.startSample + ramp; frame < patch.endSample - ramp; frame += 1) {
    assert.ok(Math.abs(archive.data[0][frame] - expectedTone(frame)) <= 2 / 32768, `frame ${frame} is the tone`);
    assert.ok(Math.abs(archive.data[1][frame] - expectedTone(frame)) <= 2 / 32768, `frame ${frame} is the tone on the right`);
  }
  let leaked = 0;
  for (let channel = 0; channel < source.channels; channel += 1) {
    for (let frame = patch.startSample; frame < patch.endSample; frame += 1) {
      if (archive.data[channel][frame] === source.data[channel][frame]) leaked += 1;
    }
  }
  assert.ok(leaked < 10, `at most a handful of coincidental zero-crossing matches, saw ${leaked}`);
});

test('exports unmasked reference excerpts only when explicitly requested', () => {
  const dir = workspace();
  const input = join(dir, 'optin.wav');
  writeFixture(input, { frequencies: [440], durationMs: 200 });

  const withReference = redactMeeting({
    input,
    markers: [{ id: 'm', startMs: 50, endMs: 100, replacement: 'tone' }],
    outputDir: join(dir, 'with'),
    includeOriginalBounds: true,
  });
  const reference = withReference.boundaryClips[0].files.referenceOriginal;
  assert.ok(existsSync(reference));
  const taken = decodeWav(readFileSync(reference));
  const source = decodeWav(readFileSync(input));
  const archive = decodeWav(readFileSync(withReference.files.archive));
  const clip = withReference.boundaryClips[0];
  // The reference excerpt is the corresponding slice of the source file.
  // writeFixture synthesises a mono file for a single frequency.
  assert.equal(taken.channels, source.channels);
  for (let channel = 0; channel < source.channels; channel += 1) {
    assert.deepEqual(
      Array.from(taken.data[channel]),
      Array.from(source.data[channel].subarray(clip.startSample, clip.endSample)),
    );
  }
  // It differs from the archive inside the patch: it is truly unmasked.
  const archiveSlice = archive.data[0].subarray(clip.startSample, clip.endSample);
  assert.ok(
    Array.from(taken.data[0]).some((sample, index) => sample !== archiveSlice[index]),
    'reference excerpt is not the redacted audio',
  );

  const withoutReference = redactMeeting({
    input,
    markers: [{ id: 'm', startMs: 50, endMs: 100, replacement: 'tone' }],
    outputDir: join(dir, 'without'),
  });
  assert.equal(withoutReference.boundaryClips[0].files.referenceOriginal, undefined);
});

test('keeps the source PCM depth for the archive across 8/24/32-bit inputs', () => {
  for (const bits of [8, 24, 32]) {
    const dir = workspace();
    const input = join(dir, `depth-${bits}.wav`);
    writeFixture(input, { frequencies: [440, 660], durationMs: 300, bitsPerSample: bits });

    const result = redactMeeting({
      input,
      markers: [{ id: 'm', startMs: 50, endMs: 150, replacement: 'tone' }],
      outputDir: join(dir, 'out'),
    });

    assert.equal(result.ok, true, `${bits}-bit verification passes`);
    const archive = channelsOf(result.files.archive);
    const preview = channelsOf(result.files.preview);
    const source = channelsOf(input);
    assert.equal(archive.bitsPerSample, bits, `${bits}-bit depth preserved`);
    assert.equal(archive.channels, source.channels);
    assert.equal(archive.sampleCount, source.sampleCount);
    assert.equal(preview.bitsPerSample, 16);
    assert.equal(preview.channels, 1);
    assert.equal(preview.sampleCount, source.sampleCount);

    // Untouched frames are bit-identical after decode of the written file.
    const patch = result.patches[0];
    for (let frame = 0; frame < source.sampleCount; frame += 1) {
      if (frame >= patch.startSample && frame < patch.endSample) continue;
      for (let channel = 0; channel < source.channels; channel += 1) {
        assert.equal(archive.data[channel][frame], source.data[channel][frame], `${bits}-bit frame ${frame}`);
      }
    }
  }
});

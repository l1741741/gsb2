import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWavHeader } from '../src/wav.js';
import { decodeChannels } from '../src/wavwriter.js';
import { exportReorderCopy } from '../src/export.js';
import { validateMapping, parseMappingExpression } from '../src/mapping.js';
import { buildPrelisten, buildChannelProbeWav } from '../src/prelisten.js';
import { pitchForChannel, CHANNEL_PITCHES } from '../src/tone.js';
import { syntheticSixChannel } from './helpers/synthetic.js';

const SIX = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];

function swappedMapping() {
  return validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
}

test('prelisten output follows the verified mapping order, not source order', () => {
  const spec = syntheticSixChannel({ frames: 48000, sampleRate: 48000 });
  const header = parseWavHeader(spec.buffer);
  const result = buildPrelisten(spec.buffer, header, swappedMapping(), {
    durationSeconds: 0.5,
    tones: false,
  });
  const outHeader = parseWavHeader(result.buffer);
  const out = decodeChannels(result.buffer, outHeader).channels;
  const source = decodeChannels(spec.buffer, header).channels;

  // The prelisten segment starts at frame 0; FL must carry source channel 1.
  for (let frame = 0; frame < result.frames; frame += 1) {
    assert.equal(out[0][frame], source[1][frame]);
    assert.equal(out[1][frame], source[0][frame]);
  }
  assert.deepEqual(result.layout, SIX);
  assert.deepEqual(outHeader.format.layout, SIX);
});

test('prelisten starts at the requested time and clamps to EOF', () => {
  const spec = syntheticSixChannel({ frames: 48000, sampleRate: 48000 });
  const header = parseWavHeader(spec.buffer);
  const result = buildPrelisten(spec.buffer, header, swappedMapping(), {
    startSeconds: 0.5,
    durationSeconds: 10,
    tones: false,
  });
  assert.equal(result.startFrame, 24000);
  assert.equal(result.endFrame, 48000); // clamped: only 0.5 s remained
  assert.equal(result.contentFrames, 24000);
  assert.equal(result.frames, 24000);
  const out = decodeChannels(result.buffer, parseWavHeader(result.buffer)).channels;
  const source = decodeChannels(spec.buffer, header).channels;
  assert.equal(out[0][0], source[1][24000]);
});

test('prelisten with tone head plays channels sequentially before programme audio', () => {
  const spec = syntheticSixChannel({ frames: 24000, sampleRate: 48000 });
  const header = parseWavHeader(spec.buffer);
  const result = buildPrelisten(spec.buffer, header, swappedMapping(), { durationSeconds: 0.4, tones: true });
  assert.ok(result.headFrames > 0);

  const out = decodeChannels(result.buffer, parseWavHeader(result.buffer)).channels;
  const source = decodeChannels(spec.buffer, header).channels;
  const headFrames = result.headFrames;

  // Sequential slots: while one channel's slot is active, the others are
  // digitally silent.  This is what makes the ordinal easy to hear.
  const slots = result.tones.map((tone, index) => {
    const start = Math.round(tone.startSeconds * 48000);
    const next = index + 1 < result.tones.length
      ? Math.round(result.tones[index + 1].startSeconds * 48000)
      : headFrames;
    return { index, start, next };
  });
  for (const slot of slots) {
    // Within a channel's slot it carries the only audible content (gaps
    // between its beeps are fine, so check slot energy, not one frame).
    let energy = 0;
    for (let frame = slot.start; frame < slot.next; frame += 1) {
      energy += Math.abs(out[slot.index][frame]);
    }
    assert.ok(energy > 0, `channel ${slot.index} should be playing in its slot`);
    for (let other = 0; other < 6; other += 1) {
      if (other === slot.index) continue;
      for (let frame = slot.start; frame < slot.next; frame += 1) {
        assert.equal(out[other][frame], 0, `channel ${other} should be silent during channel ${slot.index}'s slot`);
      }
    }
  }

  // The head length equals the probe length; programme starts right after.
  assert.ok(result.tones.every((tone) => tone.startSeconds !== null));
  // After the head, programme content is the mapped source, unchanged.
  for (let frame = 0; frame < result.contentFrames; frame += 1) {
    assert.equal(out[0][headFrames + frame], source[1][frame]);
    assert.equal(out[1][headFrames + frame], source[0][frame]);
  }
});

test('prelisten does not change the source buffer', () => {
  const spec = syntheticSixChannel({ frames: 4800, sampleRate: 48000 });
  const before = Buffer.from(spec.buffer);
  const header = parseWavHeader(spec.buffer);
  buildPrelisten(spec.buffer, header, swappedMapping(), { durationSeconds: 0.2, tones: false });
  assert.deepEqual(spec.buffer, before);
});

test('prelisten and export copies are separate artefacts with different roles', () => {
  const spec = syntheticSixChannel({ frames: 4800, sampleRate: 48000 });
  const header = parseWavHeader(spec.buffer);
  const exportResult = exportReorderCopy(spec.buffer, header, swappedMapping());
  const preResult = buildPrelisten(spec.buffer, header, swappedMapping(), { durationSeconds: 0.2, tones: false });
  assert.equal(parseWavHeader(exportResult.buffer).frames, header.frames);
  assert.ok(parseWavHeader(preResult.buffer).frames <= header.frames);
  assert.equal(preResult.role, 'prelisten');
});

test('channel probe encodes each channel ordinal as beep count with distinct pitches', () => {
  const result = buildChannelProbeWav({ sampleRate: 48000, layout: SIX });
  assert.equal(result.tones.length, 6);
  assert.deepEqual(result.tones.map((tone) => tone.beeps), [1, 2, 3, 4, 5, 6]);
  assert.equal(new Set(result.tones.map((tone) => tone.pitchHz)).size, 6);
  assert.deepEqual(result.layout, SIX);
  // The probe is a valid WAV with the declared layout.
  const header = parseWavHeader(result.buffer);
  assert.equal(header.format.channels, 6);
  assert.deepEqual(header.format.layout, SIX);
});

test('tone helper keeps pitches distinct beyond the built-in table', () => {
  assert.equal(pitchForChannel(0), CHANNEL_PITCHES[0]);
  assert.ok(pitchForChannel(10) > pitchForChannel(7));
  assert.notEqual(pitchForChannel(10), pitchForChannel(11));
});

test('a corrupted mapping cannot produce a prelisten file', () => {
  const spec = syntheticSixChannel({ frames: 4800 });
  const header = parseWavHeader(spec.buffer);
  assert.throws(
    () => buildPrelisten(spec.buffer, header, validateMapping([
      { channel: 0, target: 'FL' },
      { channel: 1, target: 'FL' },
    ], { channelCount: 2 }), { durationSeconds: 0.1 }),
    /unique/,
  );
});

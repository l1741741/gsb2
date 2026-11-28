import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWavHeader } from '../src/wav.js';
import { decodeChannels } from '../src/wavwriter.js';
import { exportReorderCopy, verifyExportBytes } from '../src/export.js';
import { validateMapping, parseMappingExpression } from '../src/mapping.js';
import { syntheticSixChannel } from './helpers/synthetic.js';

const SIX = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];

function mappingOf(layout) {
  return validateMapping(layout.map((target, channel) => ({ channel, target })), { channelCount: layout.length });
}

test('identity mapping copies the original data payload byte for byte', () => {
  const spec = syntheticSixChannel({ frames: 4096 });
  const header = parseWavHeader(spec.buffer);
  const result = exportReorderCopy(spec.buffer, header, mappingOf(SIX));
  const written = parseWavHeader(result.buffer);
  assert.equal(written.frames, header.frames);
  assert.equal(written.format.bitsPerSample, header.format.bitsPerSample);
  assert.equal(written.format.sampleRate, header.format.sampleRate);
  // Even with an identical order, the data bytes are untouched.
  assert.deepEqual(
    result.buffer.subarray(written.data.offset, written.data.offset + written.data.length),
    spec.buffer.subarray(header.data.offset, header.data.offset + header.data.length),
  );
  // Output declares the verified layout explicitly.
  assert.deepEqual(written.format.layout, SIX);
});

test('swapping FL and FR moves exactly those two channels and preserves everything else', () => {
  const spec = syntheticSixChannel({ frames: 8192 });
  const header = parseWavHeader(spec.buffer);
  const swapped = validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
  const result = exportReorderCopy(spec.buffer, header, swapped);

  const source = decodeChannels(spec.buffer, header).channels;
  const out = decodeChannels(result.buffer, parseWavHeader(result.buffer)).channels;

  // Output is in canonical order FL,FR,FC,LFE,BL,BR.
  for (let frame = 0; frame < header.frames; frame += 1) {
    assert.equal(out[0][frame], source[1][frame], `FL (output 0) must be source channel 1 at frame ${frame}`);
    assert.equal(out[1][frame], source[0][frame], `FR (output 1) must be source channel 0 at frame ${frame}`);
    for (let channel = 2; channel < 6; channel += 1) {
      assert.equal(out[channel][frame], source[channel][frame]);
    }
  }

  // And the byte-level verifier agrees, independent of the output header.
  assert.deepEqual(verifyExportBytes(spec.buffer, header, result.buffer, parseWavHeader(result.buffer), swapped), []);
});

test('a full permutation keeps every sample exactly once: same total energy per channel', () => {
  const spec = syntheticSixChannel({ frames: 2048 });
  const header = parseWavHeader(spec.buffer);
  const permutation = validateMapping(parseMappingExpression('0:BR,1:BL,2:LFE,3:FC,4:FR,5:FL', 6), { channelCount: 6 });
  const result = exportReorderCopy(spec.buffer, header, permutation);
  const out = decodeChannels(result.buffer, parseWavHeader(result.buffer)).channels;
  const source = decodeChannels(spec.buffer, header).channels;

  const energy = (samples) => samples.reduce((total, value) => total + value * value, 0);
  const expected = SIX.map((label) => energy(source[permutation.find((entry) => entry.target === label).channel]));
  const actual = SIX.map((_, index) => energy(out[index]));
  for (let label = 0; label < 6; label += 1) {
    assert.ok(Math.abs(actual[label] - expected[label]) < 1e-6, `channel ${SIX[label]} energy changed`);
  }
});

test('the source file on disk is not modified by an export', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wavchannels-export-'));
  const sourcePath = path.join(dir, 'source.wav');
  const outPath = path.join(dir, 'copy.wav');
  const spec = syntheticSixChannel({ frames: 2048, mask: 0x3f, layout: SIX });
  fs.writeFileSync(sourcePath, spec.buffer);
  const beforeStat = fs.statSync(sourcePath);
  const beforeBytes = fs.readFileSync(sourcePath);
  const beforeMd5 = hashOf(beforeBytes);

  const header = parseWavHeader(beforeBytes);
  const swapped = validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
  const result = exportReorderCopy(beforeBytes, header, swapped);
  fs.writeFileSync(outPath, result.buffer);

  const afterBytes = fs.readFileSync(sourcePath);
  assert.equal(hashOf(afterBytes), beforeMd5, 'source bytes changed after export');
  assert.equal(afterBytes.length, beforeBytes.length);
  assert.equal(fs.statSync(sourcePath).mtimeMs, beforeStat.mtimeMs);
  // The copy differs, as expected, because FL/FR were exchanged.
  assert.notEqual(hashOf(fs.readFileSync(outPath)), beforeMd5);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('export preserves the sample format for each depth and encoding', () => {
  const cases = [
    { bitsPerSample: 8, encoding: 'PCM' },
    { bitsPerSample: 16, encoding: 'PCM' },
    { bitsPerSample: 24, encoding: 'PCM' },
    { bitsPerSample: 32, encoding: 'PCM' },
    { bitsPerSample: 32, encoding: 'IEEE float' },
    { bitsPerSample: 64, encoding: 'IEEE float' },
  ];
  for (const variant of cases) {
    const spec = syntheticSixChannel({ frames: 512, ...variant });
    const header = parseWavHeader(spec.buffer);
    const swapped = validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
    const result = exportReorderCopy(spec.buffer, header, swapped);
    const written = parseWavHeader(result.buffer);
    assert.equal(written.format.bitsPerSample, variant.bitsPerSample, `${variant.encoding} ${variant.bitsPerSample}`);
    assert.equal(written.format.encoding, header.format.encoding, `${variant.encoding} ${variant.bitsPerSample}`);
    assert.equal(written.format.sampleRate, header.format.sampleRate);
    assert.equal(written.frames, header.frames);
    // Byte-level swap verification, not value-level.
    assert.deepEqual(verifyExportBytes(spec.buffer, header, result.buffer, written, swapped), []);
  }
});

test('export refuses a mapping with duplicates, out-of-range indexes or missing channels', () => {
  const spec = syntheticSixChannel({ frames: 256 });
  const header = parseWavHeader(spec.buffer);
  assert.throws(() => exportReorderCopy(spec.buffer, header, [
    { channel: 0, target: 'FL' }, { channel: 0, target: 'FR' },
  ]), /more than once/);
  assert.throws(() => exportReorderCopy(spec.buffer, header, [
    ...SIX.slice(0, 5).map((target, channel) => ({ channel, target })), { channel: 6, target: 'BR' },
  ]), /out of range|missing channel/);
  assert.throws(() => exportReorderCopy(spec.buffer, header, [
    { channel: 0, target: 'FR' },
    { channel: 1, target: 'FL' },
    { channel: 2, target: 'FC' },
    { channel: 3, target: 'LFE' },
    { channel: 4, target: 'BL' },
    { channel: 5, target: 'FR' },
  ]), /unique/);
  assert.throws(() => exportReorderCopy(spec.buffer, header, SIX.slice(0, 5).map((target, channel) => ({ channel, target })), ),
    /5 entries but the file has 6 channels/);
});

test('export refuses a truncated source instead of writing a short copy', () => {
  const spec = syntheticSixChannel({ frames: 256 });
  const header = parseWavHeader(spec.buffer);
  const cut = Buffer.from(spec.buffer.subarray(0, spec.buffer.length - 12));
  const parsed = parseWavHeader(cut);
  assert.equal(parsed.data.truncated, true);
  assert.throws(() => exportReorderCopy(cut, parsed, mappingOf(SIX)), /truncated/);
});

test('24-bit export is byte-exact rather than re-quantised', () => {
  const spec = syntheticSixChannel({ frames: 1024, bitsPerSample: 24 });
  const header = parseWavHeader(spec.buffer);
  const swapped = validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
  const result = exportReorderCopy(spec.buffer, header, swapped);
  const written = parseWavHeader(result.buffer);
  assert.deepEqual(verifyExportBytes(spec.buffer, header, result.buffer, written, swapped), []);
  // Spot-check a raw 3-byte sample: output FL bytes equal source channel 1.
  const bytesPerSample = 3;
  for (let frame = 0; frame < 8; frame += 1) {
    const src = header.data.offset + frame * header.format.blockAlign + 1 * bytesPerSample;
    const dst = written.data.offset + frame * written.format.blockAlign + 0 * bytesPerSample;
    assert.deepEqual(
      [result.buffer[dst], result.buffer[dst + 1], result.buffer[dst + 2]],
      [spec.buffer[src], spec.buffer[src + 1], spec.buffer[src + 2]],
    );
  }
});

test('verifyExportBytes detects a deliberately corrupted output', () => {
  const spec = syntheticSixChannel({ frames: 256 });
  const header = parseWavHeader(spec.buffer);
  const swapped = validateMapping(parseMappingExpression('0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', 6), { channelCount: 6 });
  const result = exportReorderCopy(spec.buffer, header, swapped);
  const corrupted = Buffer.from(result.buffer);
  const written = parseWavHeader(corrupted);
  corrupted[written.data.offset + 1] ^= 0xff; // flip one byte in the first sample
  const problems = verifyExportBytes(spec.buffer, header, corrupted, written, swapped);
  assert.ok(problems.length > 0, 'corruption must be detected');
});

function hashOf(buffer) {
  // Simple, collision-resistant-enough digest for the test: length + FNV.
  let hash = 0x811c9dc5;
  for (const byte of buffer) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${buffer.length}:${hash.toString(16)}`;
}

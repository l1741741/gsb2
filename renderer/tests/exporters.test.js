import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { sha256, deflateStored, adler32 } from '../src/hash.js';
import { encodePng, decodePng, crc32 } from '../src/exporters.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function readFixture(name) {
  return readFileSync(join(root, 'fixtures', name), 'utf8');
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

test('sha256 matches Node crypto for varied inputs', () => {
  const samples = ['', 'abc', 'x'.repeat(1000), '中文切片', '\u0000\u0001\u0002'];
  for (const sample of samples) {
    assert.equal(sha256(sample), sha256Hex(Buffer.from(sample, 'utf8')));
  }
});

test('sha256 matches Node crypto for random binary input', () => {
  const bytes = new Uint8Array(300);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 37 + 11) & 0xff;
  assert.equal(sha256(bytes), sha256Hex(Buffer.from(bytes)));
});

test('deflateStored round-trips through Node zlib for sizes around block boundaries', async () => {
  const zlib = await import('node:zlib');
  for (const size of [0, 1, 100, 65535, 65536, 131000]) {
    const raw = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) raw[i] = (i * 13) & 0xff;
    const compressed = deflateStored(raw);
    const restored = new Uint8Array(zlib.inflateSync(Buffer.from(compressed)));
    assert.equal(restored.length, raw.length);
    assert.deepEqual(Array.from(restored.subarray(0, 10)), Array.from(raw.subarray(0, 10)));
    assert.equal(adler32(raw), ((compressed[compressed.length - 4] << 24
      | compressed[compressed.length - 3] << 16
      | compressed[compressed.length - 2] << 8
      | compressed[compressed.length - 1]) >>> 0));
  }
});

test('PNG encoder output validates with Node zlib and round-trips', () => {
  const width = 7;
  const height = 5;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i * 11) & 0xff;
    rgba[i * 4 + 1] = (i * 23) & 0xff;
    rgba[i * 4 + 2] = (i * 41) & 0xff;
    rgba[i * 4 + 3] = (i % 3 === 0) ? 0 : 255;
  }
  const png = encodePng(width, height, rgba);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const decoded = decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.rgba), Array.from(rgba));
});

test('PNG output is byte-identical across two encodes', () => {
  const rgba = new Uint8ClampedArray(4 * 3 * 4).fill(7);
  assert.deepEqual(encodePng(3, 4, rgba), encodePng(3, 4, rgba));
});

test('decodePng rejects a corrupt CRC', () => {
  const rgba = new Uint8ClampedArray(4 * 3 * 4).fill(7);
  const png = encodePng(3, 4, rgba);
  const corrupt = new Uint8Array(png);
  corrupt[20] ^= 0xff;
  assert.throws(() => decodePng(corrupt), /CRC mismatch/);
});

test('crc32 matches a known value', () => {
  // CRC-32 of the ASCII string "123456789".
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('fixtures are reproducible from the generator seed', () => {
  const output = execFileSync(process.execPath, [join(root, 'tools', 'generate-fixtures.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.match(output, /fixtures up to date/);
  const base = JSON.parse(readFixture('oblique-layers.json'));
  const shuffled = JSON.parse(readFixture('oblique-layers-shuffled.json'));
  assert.equal(base.points.length, shuffled.points.length);
  const ids = new Set(base.points.map((point) => point.id));
  for (const point of shuffled.points) assert.ok(ids.has(point.id));
});

test('the fixture is genuinely oblique and layered', () => {
  const base = JSON.parse(readFixture('oblique-layers.json'));
  // Three layers separated by roughly 60 mm in z; check that a linear fit
  // of z against x has a non-zero slope on the first layer.
  const firstLayer = base.points.filter((point) => /^p\d{5}$/.test(point.id)).slice(0, 100);
  const zs = firstLayer.map((point) => point.position.z);
  const xs = firstLayer.map((point) => point.position.x);
  const meanZ = zs.reduce((a, b) => a + b, 0) / zs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  let cov = 0;
  let variance = 0;
  for (let i = 0; i < xs.length; i += 1) {
    cov += (xs[i] - meanX) * (zs[i] - meanZ);
    variance += (xs[i] - meanX) ** 2;
  }
  const slope = cov / variance;
  assert.ok(Math.abs(slope) > 0.02, `expected oblique plane, slope=${slope}`);

  const zSpan = Math.max(...base.points.map((point) => point.position.z))
    - Math.min(...base.points.map((point) => point.position.z));
  assert.ok(zSpan > 100, `expected at least two layer separations, span=${zSpan}`);
});

test('shuffled fixture is actually a different ordering', () => {
  const base = JSON.parse(readFixture('oblique-layers.json'));
  const shuffled = JSON.parse(readFixture('oblique-layers-shuffled.json'));
  assert.notDeepEqual(base.points[0].id, shuffled.points[0].id);
});

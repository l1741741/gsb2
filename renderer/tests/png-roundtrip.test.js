import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { encodePng } from '../src/edgeblend/png.js';
import { buildExportBundle } from '../src/edgeblend/export.js';
import { SAMPLE_RIG, generateSampleMural } from '../src/edgeblend/sample.js';

// Minimal decoder for the files this tool writes (8-bit RGBA, non-interlaced).
function decodePng(bytes) {
  assert.equal(bytes[0], 137);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset < bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.slice(offset + 4, offset + 8));
    const data = bytes.slice(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = new DataView(data.buffer, data.byteOffset, 4).getUint32(0);
      height = new DataView(data.buffer, data.byteOffset + 4, 4).getUint32(0);
      assert.equal(data[8], 8);
      assert.equal(data[9], 6);
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat.map((chunk) => Buffer.from(chunk))));
  const bpp = 4;
  const stride = width * bpp;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? out[y * stride + i - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= bpp ? out[(y - 1) * stride + i - bpp] : 0;
      let value = row[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[y * stride + i] = value & 0xff;
    }
  }
  return { width, height, data: out };
}

test('encoded PNG decodes back to the exact pixels', async () => {
  const width = 37;
  const height = 19;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 7) % 256;
    rgba[i + 1] = (i * 13) % 256;
    rgba[i + 2] = (i * 29) % 256;
    rgba[i + 3] = 255;
  }
  const decoded = decodePng(await encodePng(width, height, rgba));
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.data), Array.from(rgba));
});

test('exported projector files round-trip at native resolution', async () => {
  const rig = { wall: { units: 'mm' }, projectors: SAMPLE_RIG.projectors };
  const bundle = await buildExportBundle({
    rig,
    artwork: SAMPLE_RIG.artwork,
    source: generateSampleMural(),
    generatedAt: 'test',
  });
  for (const file of bundle.files) {
    const decoded = decodePng(file.bytes);
    assert.equal(decoded.width, bundle.outputs[file.projector].width);
    assert.equal(decoded.height, bundle.outputs[file.projector].height);
    assert.equal(decoded.width, 1920);
    assert.equal(decoded.height, 1080);
    const expected = bundle.outputs[file.projector].data;
    let maxDiff = 0;
    for (let i = 0; i < expected.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(expected[i] - decoded.data[i]));
    }
    assert.equal(maxDiff, 0, 'exported pixels must survive PNG encoding unchanged');
  }
});

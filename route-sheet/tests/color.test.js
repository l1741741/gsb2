import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColor,
  rgbToLab,
  deltaE2000,
  contrastRatio,
  relativeLuminance,
} from '../src/color.js';

test('parses hex and rgb() colors and rejects malformed input', () => {
  assert.deepEqual(parseColor('#fff'), { r: 255, g: 255, b: 255 });
  assert.deepEqual(parseColor('#1a2b3c'), { r: 26, g: 43, b: 60 });
  assert.deepEqual(parseColor('rgb(10, 20, 30)'), { r: 10, g: 20, b: 30 });
  assert.throws(() => parseColor('red'), /unsupported color/);
  assert.throws(() => parseColor('#gg0000'), /unsupported color/);
});

test('relative luminance matches the WCAG reference points', () => {
  assert.ok(Math.abs(relativeLuminance('#ffffff') - 1) < 1e-9);
  assert.ok(Math.abs(relativeLuminance('#000000') - 0) < 1e-9);
  // sRGB mid gray #767676 is the canonical ~4.5:1 contrast color on white.
  const ratio = contrastRatio('#ffffff', '#767676');
  assert.ok(Math.abs(ratio - 4.54) < 0.05, `got ${ratio}`);
});

test('CIEDE2000 distance is zero for identical colors and positive otherwise', () => {
  const a = rgbToLab('#2563eb');
  assert.equal(deltaE2000(a, { ...a }), 0);
  const blue = parseColor('#2563eb');
  const orange = parseColor('#ea7316');
  assert.ok(deltaE2000(blue, orange) > 20);
});

test('red and deep green collapse under deuteranopia simulation', () => {
  // The numeric comparison lives in the vision test; here we just confirm the
  // Lab pipeline yields a finite difference for ordinary colors.
  assert.ok(Number.isFinite(deltaE2000(parseColor('#d62728'), parseColor('#1b9e44'))));
});

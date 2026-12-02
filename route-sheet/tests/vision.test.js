import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateRgb, simulateHex, VISION_MODES } from '../src/vision.js';

test('normal mode is the identity transform', () => {
  assert.deepEqual(simulateRgb('#2563eb', 'normal'), { r: 37, g: 99, b: 235 });
});

test('achromatopsia maps every channel to the same luminance value', () => {
  const gray = simulateRgb('#ea7316', 'achromatopsia');
  assert.ok(Math.abs(gray.r - gray.g) < 0.001);
  assert.ok(Math.abs(gray.g - gray.b) < 0.001);
});

test('every vision mode returns in-gamut integer-friendly channels', () => {
  for (const mode of VISION_MODES) {
    for (const color of ['#000000', '#ffffff', '#d62728', '#1b9e44']) {
      const rgb = simulateRgb(color, mode);
      for (const channel of [rgb.r, rgb.g, rgb.b]) {
        assert.ok(channel >= 0 && channel <= 255, `${mode} ${color} out of gamut`);
      }
      assert.match(simulateHex(color, mode), /^#[0-9a-f]{6}$/);
    }
  }
});

test('protanopia and deuteranopia pull red/green hues closer than normal vision', () => {
  const red = '#d62728';
  const green = '#1b9e44';
  const distance = (mode) => {
    const a = simulateRgb(red, mode);
    const b = simulateRgb(green, mode);
    return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
  };
  assert.ok(distance('deuteranopia') < distance('normal'));
  assert.ok(distance('protanopia') < distance('normal'));
});

test('rejects unknown vision modes', () => {
  assert.throws(() => simulateRgb('#fff', 'infrared'), /unknown vision mode/);
});

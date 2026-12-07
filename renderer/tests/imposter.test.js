import test from 'node:test';
import assert from 'node:assert/strict';
import { compositeImposter } from '../src/imposter.js';

/**
 * Canvas double that stores pixels in a plain array. Only the operations used
 * by compositeImposter are implemented. drawImage does nearest-neighbour
 * sampling, enough to prove where the crop landed.
 */
class FakeContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.imageSmoothingEnabled = false;
    this._data = new Uint8ClampedArray(canvas.width * canvas.height * 4);
  }

  clearRect(x, y, width, height) {
    for (let py = y; py < y + height; py += 1) {
      for (let px = x; px < x + width; px += 1) {
        if (px < 0 || py < 0 || px >= this.canvas.width || py >= this.canvas.height) continue;
        const offset = (py * this.canvas.width + px) * 4;
        this._data.fill(0, offset, offset + 4);
      }
    }
  }

  drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh) {
    const source = image.pixels;
    for (let y = 0; y < dh; y += 1) {
      const sourceY = Math.floor(sy + (y / dh) * sh);
      for (let x = 0; x < dw; x += 1) {
        const sourceX = Math.floor(sx + (x / dw) * sw);
        const destX = Math.floor(dx + x);
        const destY = Math.floor(dy + y);
        if (destX < 0 || destY < 0 || destX >= this.canvas.width || destY >= this.canvas.height) continue;
        const sourceOffset = (sourceY * image.width + sourceX) * 4;
        const destOffset = (destY * this.canvas.width + destX) * 4;
        const sr = source[sourceOffset]; const sg = source[sourceOffset + 1];
        const sb = source[sourceOffset + 2]; const sa = source[sourceOffset + 3];
        if (sa === 0) continue;
        const alpha = sa / 255;
        const dm = 1 - alpha;
        const da = this._data[destOffset + 3] / 255;
        const outAlpha = alpha + da * dm;
        this._data[destOffset] = (sr * alpha + this._data[destOffset] * da * dm) / outAlpha;
        this._data[destOffset + 1] = (sg * alpha + this._data[destOffset + 1] * da * dm) / outAlpha;
        this._data[destOffset + 2] = (sb * alpha + this._data[destOffset + 2] * da * dm) / outAlpha;
        this._data[destOffset + 3] = outAlpha * 255;
      }
    }
  }

  getImageData(x, y, width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < width; px += 1) {
        const sourceOffset = ((y + py) * this.canvas.width + (x + px)) * 4;
        const targetOffset = (py * width + px) * 4;
        data.set(this._data.subarray(sourceOffset, sourceOffset + 4), targetOffset);
      }
    }
    return { data, width, height };
  }

  createImageData(width, height) {
    return { data: new Uint8ClampedArray(width * height * 4), width, height };
  }

  putImageData(imageData, x, y) {
    this._data.set(imageData.data, (y * this.canvas.width + x) * 4);
  }
}

function createCanvasFactory() {
  return (width, height) => {
    const canvas = { width, height, pixels: null };
    const context = new FakeContext(canvas);
    canvas.getContext = () => context;
    canvas.pixels = context._data;
    return canvas;
  };
}

function solidImage(width, height, rgba) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels.set(rgba, offset);
  }
  return { width, height, pixels };
}

test('composites two mismatched crops onto a shared anchor', () => {
  // Photo A: 40×40 frame, opaque red square 10..30, anchor at (20, 34).
  const a = solidImage(40, 40, [0, 0, 0, 0]);
  for (let y = 10; y < 30; y += 1) {
    for (let x = 10; x < 30; x += 1) a.pixels.set([220, 40, 40, 255], (y * 40 + x) * 4);
  }
  // Photo B: 60×50 frame, opaque blue square 30..50 horizontally, 20..40,
  // anchor at (40, 46).
  const b = solidImage(60, 50, [0, 0, 0, 0]);
  for (let y = 20; y < 40; y += 1) {
    for (let x = 30; x < 50; x += 1) b.pixels.set([30, 70, 210, 255], (y * 60 + x) * 4);
  }

  const layers = [
    {
      source: a,
      sourceRect: { x: 10, y: 10, width: 20, height: 20 },
      drawRect: { x: 100, y: 100, width: 20, height: 20 },
      weight: 0.5,
    },
    {
      source: b,
      sourceRect: { x: 30, y: 20, width: 20, height: 20 },
      drawRect: { x: 160, y: 100, width: 20, height: 20 },
      weight: 0.5,
    },
  ];

  const result = compositeImposter({ layers, createCanvas: createCanvasFactory(), padding: 2 });
  assert.equal(result.canvas.width, 84);
  assert.equal(result.canvas.height, 24);
  assert.deepEqual(result.rect, { x: 98, y: 98, width: 84, height: 24 });

  const pixel = (x, y) => {
    const offset = ((y - result.rect.y) * result.width + (x - result.rect.x)) * 4;
    return [...result.imageData.data.slice(offset, offset + 4)];
  };
  assert.deepEqual(pixel(110, 110), [220, 40, 40, 128]);
  assert.deepEqual(pixel(170, 110), [30, 70, 210, 128]);
  // Padding stays fully transparent; its RGB was decontaminated away from black.
  assert.equal(pixel(99, 99)[3], 0);
});

test('weights of zero skip a layer without leaving dark ghosts', () => {
  const a = solidImage(8, 8, [240, 120, 30, 255]);
  const b = solidImage(8, 8, [0, 0, 0, 0]);

  const result = compositeImposter({
    createCanvas: createCanvasFactory(),
    padding: 0,
    layers: [
      { source: a, sourceRect: { x: 0, y: 0, width: 8, height: 8 }, drawRect: { x: 0, y: 0, width: 8, height: 8 }, weight: 1 },
    ],
  });
  assert.equal(result.width, 8);
  assert.equal(result.height, 8);
  assert.deepEqual([...result.imageData.data.slice(0, 4)], [240, 120, 30, 255]);

  const half = compositeImposter({
    createCanvas: createCanvasFactory(),
    padding: 0,
    layers: [
      { source: a, sourceRect: { x: 0, y: 0, width: 8, height: 8 }, drawRect: { x: 0, y: 0, width: 8, height: 8 }, weight: 0.5 },
      { source: b, sourceRect: { x: 0, y: 0, width: 8, height: 8 }, drawRect: { x: 0, y: 0, width: 8, height: 8 }, weight: 0.5 },
    ],
  });
  assert.deepEqual([...half.imageData.data.slice(0, 4)], [240, 120, 30, 128]);
});

test('rejects empty layer lists and malformed layers', () => {
  assert.throws(() => compositeImposter({ layers: [], createCanvas: createCanvasFactory() }), /at least one/);
  assert.throws(() => compositeImposter({
    createCanvas: createCanvasFactory(),
    layers: [{ source: null, sourceRect: {}, drawRect: {}, weight: 1 }],
  }), /drawable source/);
  assert.throws(() => compositeImposter({
    createCanvas: () => ({ getContext: () => null }),
    layers: [{ source: solidImage(1, 1, [0, 0, 0, 0]), sourceRect: { x: 0, y: 0, width: 1, height: 1 }, drawRect: { x: 0, y: 0, width: 1, height: 1 }, weight: 1 }],
  }), /2D context/);
});

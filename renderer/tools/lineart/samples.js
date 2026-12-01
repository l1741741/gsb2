// Programmatic line-art samples. Everything here is generated from code: no
// binary fixtures, no external assets. Each sample returns straight-alpha RGBA
// plus metadata so the tests can assert against the intended strokes.

const DEFAULT_SUPERSAMPLE = 4;

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

class Raster {
  constructor(width, height, samples = DEFAULT_SUPERSAMPLE) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError('sample size must be positive integers');
    }
    this.width = width;
    this.height = height;
    this.samples = samples;
    // Premultiplied accumulation, 4 floats per pixel.
    this.data = new Float32Array(width * height * 4);
  }

  // Source-over composite of a premultiplied sample covering pixel (x, y).
  blend(x, y, r, g, b, alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const offset = (y * this.width + x) * 4;
    const inverse = 1 - alpha;
    this.data[offset] = r * alpha + this.data[offset] * inverse;
    this.data[offset + 1] = g * alpha + this.data[offset + 1] * inverse;
    this.data[offset + 2] = b * alpha + this.data[offset + 2] * inverse;
    this.data[offset + 3] = alpha + this.data[offset + 3] * inverse;
  }

  // Rasterises an arbitrary coverage function. `coverage(px, py)` receives
  // continuous pixel coordinates and returns [0, 1] coverage for one sample.
  // `colour` is an [r, g, b] constant in 0..1 (all samples share it).
  paint(coverage, colour = [0, 0, 0], opacity = 1) {
    const n = this.samples;
    const step = 1 / n;
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        let total = 0;
        for (let sy = 0; sy < n; sy += 1) {
          for (let sx = 0; sx < n; sx += 1) {
            const c = coverage(x + (sx + 0.5) * step, y + (sy + 0.5) * step);
            if (c > 0) total += c;
          }
        }
        const coverageValue = total / (n * n);
        const alpha = clamp01(coverageValue * opacity);
        if (alpha > 0) this.blend(x, y, colour[0], colour[1], colour[2], alpha);
      }
    }
  }

  // Unpremultiplied RGBA bytes with RGB zeroed under fully transparent pixels.
  toImage() {
    const out = new Uint8Array(this.width * this.height * 4);
    for (let i = 0; i < this.width * this.height; i += 1) {
      const offset = i * 4;
      const alpha = clamp01(this.data[offset + 3]);
      const byte = Math.round(alpha * 255);
      out[offset + 3] = byte;
      if (byte === 0) continue;
      const safe = alpha <= 1e-6 ? 1 : alpha;
      out[offset] = Math.round(clamp01(this.data[offset] / safe) * 255);
      out[offset + 1] = Math.round(clamp01(this.data[offset + 1] / safe) * 255);
      out[offset + 2] = Math.round(clamp01(this.data[offset + 2] / safe) * 255);
    }
    return { width: this.width, height: this.height, data: out };
  }
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lengthSquared;
  t = clamp01(t);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

// Antialiased capsule of the given half-width in source pixels. The +0.5 gives
// a stroke of width w exactly w pixels of coverage when axis-aligned.
function capsuleCoverage(ax, ay, bx, by, halfWidth) {
  return (px, py) => clamp01(halfWidth + 0.5 - distanceToSegment(px, py, ax, ay, bx, by));
}

function radialCoverage(cx, cy, rx, ry, inner, outer) {
  return (px, py) => {
    const distance = Math.hypot((px - cx) / rx, (py - cy) / ry);
    return 1 - smoothstep(inner, outer, distance);
  };
}

const INK = [0.08, 0.09, 0.12];

export const SAMPLES = [
  {
    id: 'diagonal-odd',
    title: '斜线：奇尺寸、细线、贴边',
    width: 101,
    height: 67,
    target: { width: 41, height: 27 },
    // Lines are at least 1.4 source pixels wide so the source itself is a
    // connected stroke at any sane threshold; the risk is the downscale
    // thinning them, which is exactly what the line pass must prevent.
    build(raster) {
      const lines = [
        [6.0, 10.0, 94.0, 58.0, 0.9],
        [8.0, 56.0, 92.0, 10.0, 0.8],
        [4.0, 4.0, 96.0, 62.0, 1.2],
        [30.0, 2.0, 32.0, 64.0, 0.7],
        [66.0, 2.0, 68.0, 64.0, 0.9],
      ];
      for (const [ax, ay, bx, by, halfWidth] of lines) {
        raster.paint(capsuleCoverage(ax, ay, bx, by, halfWidth), INK, 1);
      }
    },
  },
  {
    id: 'crossing-lines',
    title: '交叉线：X 与 +，含半透明交叉',
    width: 89,
    height: 89,
    target: { width: 35, height: 35 },
    build(raster) {
      raster.paint(capsuleCoverage(8, 8, 81, 81, 1.0), INK, 1);
      raster.paint(capsuleCoverage(81, 8, 8, 81, 0.9), INK, 1);
      raster.paint(capsuleCoverage(44.5, 10, 44.5, 79, 0.8), INK, 0.6);
      raster.paint(capsuleCoverage(11, 44.5, 78, 44.5, 0.8), INK, 0.6);
      // A small hook near the crossing that is easy to lose.
      raster.paint(capsuleCoverage(54, 54, 62, 62, 0.7), INK, 1);
      raster.paint(capsuleCoverage(62, 62, 62, 70, 0.7), INK, 1);
    },
  },
  {
    id: 'soft-shadow',
    title: '半透明软边与柔和投影',
    width: 96,
    height: 72,
    target: { width: 48, height: 36 },
    build(raster) {
      // Soft ellipse shadow below the object: pure gradient, peak ~0.3.
      raster.paint(radialCoverage(48, 55, 34, 12, 0.1, 1.0), [0.1, 0.1, 0.14], 0.32);
      // Airbrushed wash: broad and faint, peak ~0.18.
      raster.paint(radialCoverage(30, 30, 22, 8, 0.0, 1.0), [0.2, 0.25, 0.35], 0.18);
      // Crisp contour over the soft wash.
      raster.paint(capsuleCoverage(14, 22, 80, 22, 0.9), INK, 1);
      raster.paint(capsuleCoverage(14, 22, 14, 56, 0.8), INK, 1);
      raster.paint(capsuleCoverage(14, 56, 80, 56, 0.8), INK, 1);
      raster.paint(radialCoverage(62, 44, 14, 10, 0.55, 1.0), INK, 0.9);
    },
  },
  {
    id: 'edge-touching',
    title: '贴边线条与奇尺寸',
    width: 63,
    height: 63,
    target: { width: 27, height: 27 },
    build(raster) {
      raster.paint(capsuleCoverage(-2, 8, 65, 20, 0.9), INK, 1);
      raster.paint(capsuleCoverage(10, -2, 22, 65, 0.8), INK, 1);
      raster.paint(capsuleCoverage(61, 30, 61, 62, 1.1), INK, 1);
      raster.paint(capsuleCoverage(30, 61, 62, 61, 0.7), INK, 1);
      raster.paint(capsuleCoverage(0, 0, 62, 62, 0.6), INK, 1);
    },
  },
  {
    id: 'already-broken',
    title: '本来断开的笔触：不应误报',
    width: 80,
    height: 80,
    target: { width: 32, height: 32 },
    build(raster) {
      // Two dashes with a real 12 px gap in the source.
      raster.paint(capsuleCoverage(8, 20, 28, 20, 0.9), INK, 1);
      raster.paint(capsuleCoverage(44, 20, 70, 20, 0.9), INK, 1);
      // An intentional L shape with a visible gap at the corner.
      raster.paint(capsuleCoverage(20, 44, 20, 60, 0.8), INK, 1);
      raster.paint(capsuleCoverage(36, 66, 62, 66, 0.8), INK, 1);
    },
  },
  {
    id: 'thin-break',
    title: '细线被普通缩小断开、保线修复',
    width: 101,
    height: 67,
    target: { width: 40, height: 26 },
    // The long diagonal is the fragile one: at 40x26 the plain Kaiser result
    // drops it below a connectivity threshold partway along, while the line
    // pass keeps it joined. This is the case the tool exists for.
    build(raster) {
      raster.paint(capsuleCoverage(6.0, 10.0, 94.0, 58.0, 0.9), INK, 1);
      raster.paint(capsuleCoverage(8.0, 56.0, 92.0, 10.0, 0.8), INK, 1);
      raster.paint(capsuleCoverage(4.0, 4.0, 96.0, 62.0, 1.2), INK, 1);
      raster.paint(capsuleCoverage(30.0, 2.0, 32.0, 64.0, 0.7), INK, 1);
      raster.paint(capsuleCoverage(66.0, 2.0, 68.0, 64.0, 0.9), INK, 1);
    },
  },
  {
    id: 'mixed-odd-even',
    title: '奇偶混合：边框、圆角与细线',
    width: 99,
    height: 65,
    target: { width: 36, height: 24 },
    build(raster) {
      raster.paint(capsuleCoverage(4, 4, 94, 4, 0.7), INK, 1);
      raster.paint(capsuleCoverage(94, 4, 94, 60, 0.7), INK, 1);
      raster.paint(capsuleCoverage(94, 60, 4, 60, 0.7), INK, 1);
      raster.paint(capsuleCoverage(4, 60, 4, 4, 0.7), INK, 1);
      raster.paint(capsuleCoverage(14, 14, 84, 50, 0.6), INK, 1);
      raster.paint(capsuleCoverage(50, 12, 50, 53, 0.5), INK, 1);
      raster.paint(radialCoverage(70, 18, 18, 9, 0.0, 1.0), [0.2, 0.2, 0.25], 0.15);
    },
  },
];

export function buildSample(id) {
  const spec = SAMPLES.find((sample) => sample.id === id);
  if (!spec) throw new RangeError(`unknown sample ${id}`);
  const raster = new Raster(spec.width, spec.height);
  spec.build(raster);
  return { ...spec, image: raster.toImage() };
}

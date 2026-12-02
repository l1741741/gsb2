// Rasterises the bottle preview scene onto a software canvas, mirroring the
// CanvasRenderer command contract. Used by the PNG visual-regression test.
// The implementation is deliberately small: it covers the primitives this
// preview emits (polygon fill with even-odd scanline rasterisation, affine
// textured-quad via nearest-neighbour sampling, polyline stroke, text ignored)
// and composites with `source-over` in premultiplied RGBA.

const PREMULT = true; // premultiplied storage, straight-alpha reads

export class SoftwareCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.data = new Float64Array(width * height * 4); // premultiplied RGBA, 0..1
    this.canvas = { width, height };
    this.clear();
  }

  clear() {
    this.data.fill(0);
    for (let index = 3; index < this.data.length; index += 4) this.data[index] = 0;
  }

  getPixel(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return [0, 0, 0, 0];
    const offset = (y * this.width + x) * 4;
    return [this.data[offset], this.data[offset + 1], this.data[offset + 2], this.data[offset + 3]];
  }

  blendPixel(x, y, rgb, alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const offset = (y * this.width + x) * 4;
    const destA = this.data[offset + 3];
    const outA = alpha + destA * (1 - alpha);
    if (outA <= 0) return;
    const scale = 1 / outA;
    this.data[offset] = (rgb[0] * alpha + this.data[offset] * destA * (1 - alpha)) * scale;
    this.data[offset + 1] = (rgb[1] * alpha + this.data[offset + 1] * destA * (1 - alpha)) * scale;
    this.data[offset + 2] = (rgb[2] * alpha + this.data[offset + 2] * destA * (1 - alpha)) * scale;
    this.data[offset + 3] = outA;
  }

  /**
   * Signed distance from a list of closed polygons, using the even-odd rule.
   * Returns true if (px, py) is inside any polygon.
   */
  static inside(points, px, py) {
    let inside = false;
    for (let index = 0, prev = points.length - 1; index < points.length; prev = index, index += 1) {
      const a = points[index];
      const b = points[prev];
      if ((a.y > py) !== (b.y > py)) {
        const x = (b.x - a.x) * (py - a.y) / (b.y - a.y) + a.x;
        if (px < x) inside = !inside;
      }
    }
    return inside;
  }

  /** Fill a polygon with 4x4 supersampling per pixel (even-odd). */
  fillPolygon(points, rgb, alpha = 1) {
    if (!points.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of points) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    const x0 = Math.max(0, Math.floor(minX));
    const x1 = Math.min(this.width - 1, Math.ceil(maxX));
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.height - 1, Math.ceil(maxY));
    const sub = 4;
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        let hits = 0;
        for (let sy = 0; sy < sub; sy += 1) {
          for (let sx = 0; sx < sub; sx += 1) {
            if (SoftwareCanvas.inside(points, x + (sx + 0.5) / sub, y + (sy + 0.5) / sub)) hits += 1;
          }
        }
        if (hits > 0) this.blendPixel(x, y, rgb, alpha * (hits / (sub * sub)));
      }
    }
  }

  strokePolyline(points, rgb, widthPx, alpha = 1, closed = false) {
    // Distance to each segment, sampled; thin strokes only need 1-pixel
    // coverage at the demo's scale.
    for (let index = 0; index + 1 < points.length + (closed ? 1 : 0); index += 1) {
      const a = points[index % points.length];
      const b = points[(index + 1) % points.length];
      const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 2) + 1;
      for (let step = 0; step <= steps; step += 1) {
        const t = step / steps;
        const x = Math.round(a.x + (b.x - a.x) * t);
        const y = Math.round(a.y + (b.y - a.y) * t);
        const radius = Math.max(0, widthPx / 2);
        for (let dy = -Math.ceil(radius); dy <= Math.ceil(radius); dy += 1) {
          for (let dx = -Math.ceil(radius); dx <= Math.ceil(radius); dx += 1) {
            if (dx * dx + dy * dy <= radius * radius + 0.5) {
              this.blendPixel(x + dx, y + dy, rgb, alpha);
            }
          }
        }
      }
    }
  }
}

export class SoftwareCanvasRenderer {
  constructor(context) {
    this.context = context;
  }

  render(root, { clear = true } = {}) {
    if (clear) this.context.clear();
    this.#draw(root, { a: 1, m: [1, 0, 0, 1, 0, 0] });
  }

  #draw(node, parent) {
    if (node.visible === false || node.opacity === 0) return;
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const rotation = node.rotation ?? 0;
    const sx = node.scaleX ?? 1;
    const sy = node.scaleY ?? 1;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const local = [
      parent.m[0] * sx * cos + parent.m[2] * sy * -sin,
      parent.m[1] * sx * cos + parent.m[3] * sy * -sin,
      parent.m[0] * sx * sin + parent.m[2] * sy * cos,
      parent.m[1] * sx * sin + parent.m[3] * sy * cos,
      parent.m[0] * x + parent.m[2] * y + parent.m[4],
      parent.m[1] * x + parent.m[3] * y + parent.m[5],
    ];
    const alpha = parent.a * (node.opacity ?? 1);
    const map = (point) => ({
      x: local[0] * point.x + local[2] * point.y + local[4],
      y: local[1] * point.x + local[3] * point.y + local[5],
    });
    switch (node.type) {
      case 'group':
        for (const child of [...node.children].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0)) ) {
          this.#draw(child, { a: alpha, m: local });
        }
        break;
      case 'polygon': {
        const points = node.points.map(map);
        if (node.fill) this.context.fillPolygon(points, parseColor(node.fill), alpha);
        if (node.stroke) this.context.strokePolyline(points, parseColor(node.stroke), node.lineWidth, alpha, node.close !== false);
        break;
      }
      case 'polyline': {
        const points = node.points.map(map);
        this.context.strokePolyline(points, parseColor(node.stroke), node.lineWidth, alpha, node.close);
        break;
      }
      case 'texturedQuad': {
        drawTexturedQuad(this.context, node, local, alpha, map);
        break;
      }
      case 'rectangle':
      case 'circle':
      case 'sprite':
      case 'text':
        break; // not used by the bottle preview
      default:
        throw new TypeError(`unsupported node: ${node.type}`);
    }
  }
}

function parseColor(color) {
  if (Array.isArray(color)) return color;
  if (typeof color === 'string' && color.startsWith('#')) {
    const hex = color.slice(1);
    if (hex.length === 3) {
      return [0, 1, 2].map((i) => parseInt(hex[i] + hex[i], 16) / 255);
    }
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  }
  const match = /rgba?\(([^)]+)\)/.exec(color);
  if (match) {
    const parts = match[1].split(',').map((value) => Number(value.trim()));
    return { rgb: [parts[0] / 255, parts[1] / 255, parts[2] / 255], alpha: parts.length > 3 ? parts[3] : 1 };
  }
  throw new TypeError(`unsupported colour: ${color}`);
}

function drawTexturedQuad(context, node, matrix, alpha, map) {
  const [tl, tr, , bl] = node.points.map(map);
  // Unit-square basis: +u runs towards TR, +v runs towards BL. Under the
  // node's world matrix, the screen-space derivatives are:
  const duX = matrix[0] * (tr.x - tl.x) + matrix[2] * (tr.y - tl.y);
  const duY = matrix[1] * (tr.x - tl.x) + matrix[3] * (tr.y - tl.y);
  const dvX = matrix[0] * (bl.x - tl.x) + matrix[2] * (bl.y - tl.y);
  const dvY = matrix[1] * (bl.x - tl.x) + matrix[3] * (bl.y - tl.y);
  const transform = [
    duX, duY,
    dvX, dvY,
    matrix[0] * tl.x + matrix[2] * tl.y + matrix[4],
    matrix[1] * tl.x + matrix[3] * tl.y + matrix[5],
  ];
  const det = duX * dvY - duY * dvX;
  if (Math.abs(det) < 1e-9) return;
  const image = node.image;
  const source = node.source;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const quad = node.points.map(map);
  for (const point of quad) {
    minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y);
  }
  const x0 = Math.max(0, Math.floor(minX));
  const x1 = Math.min(context.width - 1, Math.ceil(maxX));
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(context.height - 1, Math.ceil(maxY));
  const sub = 4;
    for (let py = y0; py <= y1; py += 1) {
    for (let px = x0; px <= x1; px += 1) {
      let r = 0, g = 0, bl2 = 0, aa = 0, hits = 0;
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const wx = px + (sx + 0.5) / sub;
          const wy = py + (sy + 0.5) / sub;
          if (!SoftwareCanvas.inside(quad, wx, wy)) continue;
          const u = ((wx - transform[4]) * transform[3] - (wy - transform[5]) * transform[2]) / det;
          const v = ((wy - transform[5]) * transform[0] - (wx - transform[4]) * transform[1]) / det;
          if (u < -0.02 || u > 1.02 || v < -0.02 || v > 1.02) continue;
          hits += 1;
          // Clamp-to-edge, matching Canvas 2D drawImage behaviour. The quad
          // is dilated past its neighbours' shared edges, so samples just
          // outside the cell repeat the cell's own edge pixels.
          const uu = Math.min(1, Math.max(0, u));
          const vv = Math.min(1, Math.max(0, v));
          const su = source ? source.x : 0;
          const sv = source ? source.y : 0;
          const sw = source ? source.width : image.width;
          const sh = source ? source.height : image.height;
          const ix = Math.min(image.width - 1, Math.max(0, Math.floor(su + uu * sw)));
          const iy = Math.min(image.height - 1, Math.max(0, Math.floor(sv + vv * sh)));
          const offset = (iy * image.width + ix) * 4;
          const ta = image.data[offset + 3] / 255;
          if (ta <= 0) continue;
          r += (image.data[offset] / 255) * ta;
          g += (image.data[offset + 1] / 255) * ta;
          bl2 += (image.data[offset + 2] / 255) * ta;
          aa += ta;
        }
      }
      if (hits === 0 || aa <= 0) continue;
      const coverage = hits / (sub * sub);
      const localAlpha = (aa / hits) * coverage;
      context.blendPixel(px, py, [r / aa, g / aa, bl2 / aa], localAlpha * alpha);
    }
  }
}

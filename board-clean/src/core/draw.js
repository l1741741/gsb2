// 零依赖光栅绘制原语：Alpha 混合、抗锯齿线段、形状、5x7 位图字体、缩放/拼接。
// 同时服务于样本生成器、未确信区域图与并排对比图。

const FONT = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '01100', '00100', '01000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '?': ['01110', '10001', '00001', '00110', '00100', '00000', '00100'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  _: ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  '*': ['00000', '10101', '01110', '11111', '01110', '10101', '00000'],
};

export function textWidth(text, scale = 1) {
  return Math.max(0, String(text).length * 6 * scale - scale);
}

export function drawText(img, text, x, y, color, { scale = 1, alpha = 1 } = {}) {
  const str = String(text).toUpperCase();
  const [cr, cg, cb] = color;
  let cursorX = Math.round(x);
  const y0 = Math.round(y);
  for (const ch of str) {
    const glyph = FONT[ch] ?? FONT['?'];
    for (let row = 0; row < 7; row += 1) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if (bits[col] === '1') {
          for (let sy = 0; sy < scale; sy += 1) {
            for (let sx = 0; sx < scale; sx += 1) {
              blendPixel(img, cursorX + col * scale + sx, y0 + row * scale + sy, cr, cg, cb, alpha);
            }
          }
        }
      }
    }
    cursorX += 6 * scale;
  }
}

export function drawTag(img, text, x, y, { bg = [200, 40, 40], fg = [255, 255, 255], scale = 1, pad = 2, alpha = 1 } = {}) {
  const w = textWidth(text, scale);
  const h = 7 * scale;
  const bx = Math.round(x) - pad;
  const by = Math.round(y) - pad;
  fillRect(img, bx, by, w + pad * 2, h + pad * 2, bg, alpha);
  drawText(img, text, Math.round(x), Math.round(y), fg, { scale, alpha });
  return { x: bx, y: by, width: w + pad * 2, height: h + pad * 2 };
}

export function blendPixel(img, x, y, r, g, b, alpha) {
  const ix = x | 0;
  const iy = y | 0;
  if (ix < 0 || iy < 0 || ix >= img.width || iy >= img.height) return;
  const i = (iy * img.width + ix) * 3;
  const a = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
  if (a >= 1) {
    img.data[i] = r;
    img.data[i + 1] = g;
    img.data[i + 2] = b;
  } else if (a > 0) {
    img.data[i] = img.data[i] * (1 - a) + r * a;
    img.data[i + 1] = img.data[i + 1] * (1 - a) + g * a;
    img.data[i + 2] = img.data[i + 2] * (1 - a) + b * a;
  }
}

export function fillRect(img, x, y, w, h, color, alpha = 1) {
  const [r, g, b] = color;
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(img.width, Math.round(x + w));
  const y1 = Math.min(img.height, Math.round(y + h));
  for (let yy = y0; yy < y1; yy += 1) {
    for (let xx = x0; xx < x1; xx += 1) blendPixel(img, xx, yy, r, g, b, alpha);
  }
}

export function drawLine(img, x0, y0, x1, y1, color, { width = 1, alpha = 1 } = {}) {
  const [r, g, b] = color;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  // DDA：步长取不小于距离的整数，保证浮点端点也必然终止且不留空隙。
  const steps = Math.max(1, Math.ceil(dist));
  const lo = -Math.floor((width - 1) / 2);
  const hi = Math.ceil((width - 1) / 2);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = x0 + dx * t;
    const cy = y0 + dy * t;
    for (let oy = lo; oy <= hi; oy += 1) {
      for (let ox = lo; ox <= hi; ox += 1) {
        blendPixel(img, cx + ox, cy + oy, r, g, b, alpha);
      }
    }
  }
}

/** Wu 抗锯齿线段，适合绘制细铅笔弱线样本。 */
export function drawLineAA(img, x0, y0, x1, y1, color, alpha = 1) {
  const [r, g, b] = color;
  const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0);
  if (steep) { [x0, y0] = [y0, x0]; [x1, y1] = [y1, x1]; }
  if (x0 > x1) { [x0, x1] = [x1, x0]; [y0, y1] = [y1, y0]; }
  const dx = x1 - x0;
  const dy = y1 - y0;
  const gradient = dx === 0 ? 1 : dy / dx;
  const plot = (x, y, cov) => {
    if (steep) blendPixel(img, y, x, r, g, b, alpha * cov);
    else blendPixel(img, x, y, r, g, b, alpha * cov);
  };
  const xend = Math.round(x0);
  const yend = y0 + gradient * (xend - x0);
  const xgap = 1 - (x0 + 0.5 - Math.floor(x0));
  const xpxl1 = xend;
  const ypxl1 = Math.floor(yend);
  plot(xpxl1, ypxl1, (1 - (yend - ypxl1)) * xgap + 0.0);
  plot(xpxl1, ypxl1 + 1, (yend - ypxl1) * xgap);
  let intery = yend + gradient;
  const xend2 = Math.round(x1);
  const yend2 = y1 + gradient * (xend2 - x1);
  const xgap2 = x1 + 0.5 - Math.floor(x1);
  const xpxl2 = xend2;
  const ypxl2 = Math.floor(yend2);
  plot(xpxl2, ypxl2, (1 - (yend2 - ypxl2)) * xgap2);
  plot(xpxl2, ypxl2 + 1, (yend2 - ypxl2) * xgap2);
  for (let x = xpxl1 + 1; x < xpxl2; x += 1) {
    const yf = intery;
    const yi = Math.floor(yf);
    plot(x, yi, 1 - (yf - yi));
    plot(x, yi + 1, yf - yi);
    intery += gradient;
  }
}

export function drawRectOutline(img, x, y, w, h, color, { width = 1, alpha = 1, dash = 0 } = {}) {
  if (dash > 0) {
    drawDashedLine(img, x, y, x + w, y, color, dash, dash, { width, alpha });
    drawDashedLine(img, x + w, y, x + w, y + h, color, dash, dash, { width, alpha });
    drawDashedLine(img, x + w, y + h, x, y + h, color, dash, dash, { width, alpha });
    drawDashedLine(img, x, y + h, x, y, color, dash, dash, { width, alpha });
    return;
  }
  const o = Math.floor(width / 2);
  drawLine(img, x - o, y - o, x + w + o, y - o, color, { width, alpha });
  drawLine(img, x + w + o, y - o, x + w + o, y + h + o, color, { width, alpha });
  drawLine(img, x + w + o, y + h + o, x - o, y + h + o, color, { width, alpha });
  drawLine(img, x - o, y + h + o, x - o, y - o, color, { width, alpha });
}

export function drawDashedLine(img, x0, y0, x1, y1, color, dashLen, gapLen, opts = {}) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len === 0) return;
  const ux = dx / len;
  const uy = dy / len;
  let pos = 0;
  while (pos < len) {
    const end = Math.min(len, pos + dashLen);
    drawLine(img, x0 + ux * pos, y0 + uy * pos, x0 + ux * end, y0 + uy * end, color, opts);
    pos += dashLen + gapLen;
  }
}

export function fillCircle(img, cx, cy, radius, color, alpha = 1) {
  const [r, g, b] = color;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(img.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(img.height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= radius) blendPixel(img, x, y, r, g, b, alpha * Math.min(1, radius + 0.5 - d));
    }
  }
}

export function drawCircleOutline(img, cx, cy, radius, color, { width = 1, alpha = 1, segments = 72 } = {}) {
  let px = cx + radius;
  let py = cy;
  for (let i = 1; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const nx = cx + Math.cos(a) * radius;
    const ny = cy + Math.sin(a) * radius;
    drawLineAA(img, px, py, nx, ny, color, alpha);
    if (width > 1) drawLine(img, px, py, nx, ny, color, { width: width - 1, alpha: alpha * 0.5 });
    px = nx;
    py = ny;
  }
}

/** 扫描线多边形填充（带 alpha）。 */
export function fillPolygon(img, points, color, alpha = 1) {
  const [r, g, b] = color;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const [, y] of points) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const ys = Math.max(0, Math.floor(y0));
  const ye = Math.min(img.height - 1, Math.ceil(y1));
  for (let y = ys; y <= ye; y += 1) {
    const sy = y + 0.5;
    const crossings = [];
    for (let i = 0; i < points.length; i += 1) {
      const [x1, yp1] = points[i];
      const [x2, yp2] = points[(i + 1) % points.length];
      if ((yp1 <= sy && yp2 > sy) || (yp2 <= sy && yp1 > sy)) {
        crossings.push(x1 + ((sy - yp1) / (yp2 - yp1)) * (x2 - x1));
      }
    }
    crossings.sort((a, b2) => a - b2);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const xa = Math.max(0, Math.floor(crossings[i]));
      const xb = Math.min(img.width - 1, Math.ceil(crossings[i + 1]));
      for (let x = xa; x <= xb; x += 1) blendPixel(img, x, y, r, g, b, alpha);
    }
  }
}

export function drawPolygonOutline(img, points, color, { width = 1, alpha = 1, closed = true } = {}) {
  const n = closed ? points.length : points.length - 1;
  for (let i = 0; i < n; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    drawLineAA(img, x0, y0, x1, y1, color, alpha);
    if (width > 1) drawLine(img, x0, y0, x1, y1, color, { width: width - 1, alpha: alpha * 0.6 });
  }
}

export function drawShapeOutline(img, shape, color, opts = {}) {
  if (shape.shape === 'rect') {
    drawRectOutline(img, shape.x, shape.y, shape.width, shape.height, color, opts);
  } else if (shape.shape === 'ellipse') {
    drawCircleOutline(img, shape.cx, shape.cy, Math.max(shape.rx, shape.ry), color, opts);
    // 椭圆非圆时用参数线段
    if (shape.rx !== shape.ry) {
      const seg = 96;
      let px = shape.cx + shape.rx;
      let py = shape.cy;
      for (let i = 1; i <= seg; i += 1) {
        const a = (i / seg) * Math.PI * 2;
        const nx = shape.cx + Math.cos(a) * shape.rx;
        const ny = shape.cy + Math.sin(a) * shape.ry;
        drawLineAA(img, px, py, nx, ny, color, opts.alpha ?? 1);
        px = nx; py = ny;
      }
    }
  } else {
    drawPolygonOutline(img, shape.points, color, opts);
  }
}

/** 双线性缩放 8bit RGB 光栅。 */
export function resizeRaster8(src, newWidth, newHeight) {
  const dst = { width: newWidth, height: newHeight, channels: 3, data: new Uint8Array(newWidth * newHeight * 3) };
  const sx = src.width / newWidth;
  const sy = src.height / newHeight;
  for (let y = 0; y < newHeight; y += 1) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(src.height - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < newWidth; x += 1) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(src.width - 1, x0 + 1);
      const tx = fx - x0;
      const di = (y * newWidth + x) * 3;
      for (let c = 0; c < 3; c += 1) {
        const v00 = src.data[(y0 * src.width + x0) * 3 + c];
        const v10 = src.data[(y0 * src.width + x1) * 3 + c];
        const v01 = src.data[(y1 * src.width + x0) * 3 + c];
        const v11 = src.data[(y1 * src.width + x1) * 3 + c];
        const top = v00 * (1 - tx) + v10 * tx;
        const bottom = v01 * (1 - tx) + v11 * tx;
        dst.data[di + c] = Math.round(top * (1 - ty) + bottom * ty);
      }
    }
  }
  return dst;
}

/** 把 src 不缩放贴到 dst 的 (dx,dy)（仅 RGB→RGB，越界裁剪）。 */
export function blitRaster8(dst, src, dx, dy) {
  const x0 = Math.max(0, dx);
  const y0 = Math.max(0, dy);
  const x1 = Math.min(dst.width, dx + src.width);
  const y1 = Math.min(dst.height, dy + src.height);
  for (let y = y0; y < y1; y += 1) {
    const sy = y - dy;
    for (let x = x0; x < x1; x += 1) {
      const sx = x - dx;
      const di = (y * dst.width + x) * 3;
      const si = (sy * src.width + sx) * 3;
      dst.data[di] = src.data[si];
      dst.data[di + 1] = src.data[si + 1];
      dst.data[di + 2] = src.data[si + 2];
    }
  }
}

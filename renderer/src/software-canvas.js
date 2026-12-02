// 最小软件 Canvas（RGBA 缓冲 + 基础图元 + 5x7 点阵 ASCII 字体）。
// 用途：Node 端生成程序示例图、渲染处理区域图/对比图，使同一份布局与地图代码
// 既能在浏览器 Canvas2D 上跑（真实中文字体），也能在无 DOM 的测试/CLI 里跑。
// 非 ASCII 字符用基于码位的确定性笔画块渲染为「字形样块」（真实中文效果由
// 浏览器示例与 scripts/make-realistic-fixture.swift 覆盖）。

function parseColor(color) {
  if (Array.isArray(color)) return [color[0] | 0, color[1] | 0, color[2] | 0, color[3] === undefined ? 255 : color[3] | 0];
  if (typeof color !== 'string') throw new TypeError(`不支持的颜色: ${String(color)}`);
  let c = color.trim().toLowerCase();
  if (c.startsWith('#')) {
    let h = c.slice(1);
    if (h.length === 3) h = h.split('').map((ch) => ch + ch).join('');
    if (h.length === 8) {
      const n = parseInt(h, 16);
      return [(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
  }
  const match = c.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(',').map((p) => p.trim());
    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    const a = parts[3] === undefined ? 1 : Number(parts[3]);
    return [r, g, b, Math.round(clamp01(a) * 255)];
  }
  throw new TypeError(`不支持的颜色字符串: ${color}`);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// 5 列 × 7 行点阵字形（行优先，1=笔画）。覆盖示例/地图用到的 ASCII 字符。
const FONT_5X7 = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '"': ['01010', '01010', '01010', '00000', '00000', '00000', '00000'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '$': ['00100', '01111', '10100', '01110', '00101', '11110', '00100'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  "'": ['00100', '00100', '01000', '00000', '00000', '00000', '00000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '*': ['00000', '10101', '01110', '11111', '01110', '10101', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  ',': ['00000', '00000', '00000', '00000', '01100', '00100', '01000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  ';': ['00000', '01100', '01100', '00000', '01100', '00100', '01000'],
  '<': ['00010', '00100', '01000', '10000', '01000', '00100', '00010'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '>': ['01000', '00100', '00010', '00001', '00010', '00100', '01000'],
  '?': ['01110', '10001', '00001', '00010', '00100', '00000', '00100'],
  '@': ['01110', '10001', '10111', '10101', '10111', '10000', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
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
  '[': ['01110', '01000', '01000', '01000', '01000', '01000', '01110'],
  '\\': ['10000', '01000', '01000', '00100', '00010', '00010', '00001'],
  ']': ['01110', '00010', '00010', '00010', '00010', '00010', '01110'],
  '^': ['00100', '01010', '10001', '00000', '00000', '00000', '00000'],
  _: ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '`': ['01000', '00100', '00010', '00000', '00000', '00000', '00000'],
  '{': ['00110', '00100', '00100', '01000', '00100', '00100', '00110'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  '}': ['01100', '00100', '00100', '00010', '00100', '00100', '01100'],
  '~': ['00000', '00000', '01001', '10110', '00000', '00000', '00000'],
};

function hashChar(ch) {
  let h = 2166136261;
  for (let i = 0; i < ch.length; i += 1) {
    h ^= ch.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export class SoftwareCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }

  /** 导出为引擎使用的图像缓冲形状。 */
  toImage() {
    return { width: this.width, height: this.height, data: this.data };
  }

  _setPixel(x, y, [r, g, b, a]) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 4;
    if (a === 255) {
      this.data[i] = r; this.data[i + 1] = g; this.data[i + 2] = b; this.data[i + 3] = 255;
    } else if (a > 0) {
      // source-over 混合
      const sa = a / 255;
      const da = this.data[i + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) return;
      this.data[i] = Math.round((r * sa + this.data[i] * da * (1 - sa)) / outA);
      this.data[i + 1] = Math.round((g * sa + this.data[i + 1] * da * (1 - sa)) / outA);
      this.data[i + 2] = Math.round((b * sa + this.data[i + 2] * da * (1 - sa)) / outA);
      this.data[i + 3] = Math.round(outA * 255);
    }
  }

  fillRect(x, y, w, h, color) {
    const [r, g, b, a] = parseColor(color);
    if (a === 0 || w <= 0 || h <= 0) return;
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    for (let yy = y0; yy < y1; yy += 1) {
      for (let xx = x0; xx < x1; xx += 1) this._setPixel(xx, yy, [r, g, b, a]);
    }
  }

  clearRect(x, y, w, h) {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    for (let yy = y0; yy < y1; yy += 1) {
      for (let xx = x0; xx < x1; xx += 1) {
        const i = (yy * this.width + xx) * 4;
        this.data[i] = 0; this.data[i + 1] = 0; this.data[i + 2] = 0; this.data[i + 3] = 0;
      }
    }
  }

  /** 把另一个 {width,height,data} 图像按 source-over Alpha 合成到 (dx,dy)。 */
  drawImageBuffer(image, dx, dy) {
    const sd = image.data;
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const sx = dx + x;
        const sy = dy + y;
        if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
        const si = (y * image.width + x) * 4;
        const di = (sy * this.width + sx) * 4;
        const a = sd[si + 3];
        if (a === 0) continue;
        if (a === 255) {
          this.data[di] = sd[si]; this.data[di + 1] = sd[si + 1];
          this.data[di + 2] = sd[si + 2]; this.data[di + 3] = 255;
        } else {
          const sa = a / 255;
          const da = this.data[di + 3] / 255;
          const outA = sa + da * (1 - sa);
          if (outA <= 0) continue;
          this.data[di] = Math.round((sd[si] * sa + this.data[di] * da * (1 - sa)) / outA);
          this.data[di + 1] = Math.round((sd[si + 1] * sa + this.data[di + 1] * da * (1 - sa)) / outA);
          this.data[di + 2] = Math.round((sd[si + 2] * sa + this.data[di + 2] * da * (1 - sa)) / outA);
          this.data[di + 3] = Math.round(outA * 255);
        }
      }
    }
  }

  strokeRect(x, y, w, h, color, lineWidth = 1) {
    const lw = Math.max(1, Math.round(lineWidth));
    this.fillRect(x, y, w, lw, color);
    this.fillRect(x, y + h - lw, w, lw, color);
    this.fillRect(x, y, lw, h, color);
    this.fillRect(x + w - lw, y, lw, h, color);
  }

  line(x1, y1, x2, y2, color, lineWidth = 1) {
    const lw = Math.max(1, Math.round(lineWidth));
    const dx = x2 - x1;
    const dy = y2 - y1;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 2));
    const half = (lw - 1) / 2;
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const x = x1 + dx * t;
      const y = y1 + dy * t;
      this.fillRect(x - half, y - half, lw, lw, color);
    }
  }

  /** 测量文本宽度（与 text() 同一套度量）。 */
  measureText(text, { size = 14 } = {}) {
    const scale = Math.max(1, Math.round(size / 7));
    let width = 0;
    for (const ch of String(text)) {
      if (/[一-鿿　-〿＀-￯]/.test(ch)) {
        width += size + Math.round(size * 0.15);
      } else {
        width += 6 * scale;
      }
    }
    return width;
  }

  text(str, x, y, { size = 14, color = '#000000', align = 'left', weight = 'normal' } = {}) {
    const text = String(str);
    const scale = Math.max(1, Math.round(size / 7));
    const asciiCellW = 6 * scale;
    const cjkSize = Math.max(8, Math.round(size));
    const totalWidth = this.measureText(text, { size });
    let cursorX = align === 'center' ? x - totalWidth / 2 : align === 'right' ? x - totalWidth : x;
    const boldExtra = weight === 'bold' ? Math.max(1, Math.round(scale * 0.6)) : 0;

    for (const ch of text) {
      if (/[一-鿿　-〿＀-￯]/.test(ch)) {
        this._drawGlyphBlock(ch, cursorX, y, cjkSize, color, boldExtra);
        cursorX += cjkSize + Math.round(cjkSize * 0.15);
      } else {
        const glyph = FONT_5X7[ch] ?? FONT_5X7[ch.toUpperCase()] ?? FONT_5X7['?'];
        for (let row = 0; row < 7; row += 1) {
          const bits = glyph[row];
          for (let col = 0; col < 5; col += 1) {
            if (bits[col] === '1') {
              this.fillRect(cursorX + col * scale, y + row * scale, scale + boldExtra, scale, color);
              if (boldExtra > 0) this.fillRect(cursorX + col * scale, y + row * scale, scale, scale + boldExtra, color);
            }
          }
        }
        cursorX += asciiCellW;
      }
    }
  }

  /** 确定性的「汉字样块」：按码位选择一组笔画，模拟文字密度。 */
  _drawGlyphBlock(ch, x, y, size, color, boldExtra) {
    const h = hashChar(ch);
    const w = Math.max(2, Math.round(size * 0.1));
    const stroke = (x1, y1, x2, y2) => this.line(x + x1 * size, y + y1 * size, x + x2 * size, y + y2 * size, color, w + boldExtra);
    // 外框感的横竖笔画池
    const templates = [
      [0.12, 0.18, 0.88, 0.18], [0.12, 0.5, 0.88, 0.5], [0.12, 0.82, 0.88, 0.82],
      [0.2, 0.1, 0.2, 0.9], [0.5, 0.1, 0.5, 0.9], [0.8, 0.1, 0.8, 0.9],
      [0.15, 0.2, 0.85, 0.8], [0.85, 0.2, 0.15, 0.8],
      [0.2, 0.32, 0.8, 0.32], [0.25, 0.68, 0.75, 0.68],
    ];
    const count = 4 + (h % 3);
    for (let i = 0; i < count; i += 1) {
      const t = templates[(h >>> (i * 3)) % templates.length];
      stroke(...t);
    }
  }
}

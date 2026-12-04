#!/usr/bin/env node
/**
 * 样例素材生成器：不依赖任何第三方库，确定性地生成小体积 PNG 贴图与 WAV 音效。
 *
 * 所有像素/采样都由固定种子的公式与内置 3x5 位图字体产生，不使用时间/随机源，
 * 因此重复运行得到逐字节相同的文件（满足“源内容未变则重复生成一致”）。
 *
 * 运行：node scripts/generate-assets.ts
 * 也可作为库调用：import { generateSampleAssets } from './generate-assets.ts'
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SAMPLE_PROJECT = path.resolve(SCRIPT_DIR, '..', 'examples', 'game-assets');

// ---------- 极简 PNG 编码器（RGBA + zlib） ----------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 极简 WAV 编码器（16-bit PCM 单声道） ----------

export function encodeWav(samples: Int16Array, sampleRate = 22050): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) buffer.writeInt16LE(samples[i], 44 + i * 2);
  return buffer;
}

// ---------- 绘图小工具与 3x5 位图字体 ----------

type RGBA = [number, number, number, number?];

class Canvas {
  readonly pixels: Buffer;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = Buffer.alloc(width * height * 4);
  }

  setPixel(x: number, y: number, color: RGBA): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const [r, g, b, a = 255] = color;
    const i = (y * this.width + x) * 4;
    if (a >= 255) {
      this.pixels[i] = r;
      this.pixels[i + 1] = g;
      this.pixels[i + 2] = b;
      this.pixels[i + 3] = 255;
      return;
    }
    // source-over 混合，保证半透明装饰在渐变背景上视觉正确。
    const sa = a / 255;
    const da = this.pixels[i + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA === 0) return;
    this.pixels[i] = Math.round((r * sa + this.pixels[i] * da * (1 - sa)) / outA);
    this.pixels[i + 1] = Math.round((g * sa + this.pixels[i + 1] * da * (1 - sa)) / outA);
    this.pixels[i + 2] = Math.round((b * sa + this.pixels[i + 2] * da * (1 - sa)) / outA);
    this.pixels[i + 3] = Math.round(outA * 255);
  }

  fillRect(x: number, y: number, w: number, h: number, color: RGBA): void {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) this.setPixel(xx, yy, color);
    }
  }

  /** 竖向渐变背景。 */
  verticalGradient(top: [number, number, number], bottom: [number, number, number]): void {
    for (let y = 0; y < this.height; y++) {
      const t = y / Math.max(1, this.height - 1);
      const c: RGBA = [
        Math.round(top[0] + (bottom[0] - top[0]) * t),
        Math.round(top[1] + (bottom[1] - top[1]) * t),
        Math.round(top[2] + (bottom[2] - top[2]) * t),
      ];
      this.fillRect(0, y, this.width, 1, c);
    }
  }

  drawText(text: string, x: number, y: number, scale: number, color: RGBA): number {
    let cursorX = x;
    for (const rawChar of text.toUpperCase()) {
      const glyph = FONT_3X5[rawChar] ?? FONT_3X5[' '];
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 3; col++) {
          if (glyph[row][col] === '1') {
            this.fillRect(cursorX + col * scale, y + row * scale, scale, scale, color);
          }
        }
      }
      cursorX += (3 + 1) * scale;
    }
    return cursorX - x - scale; // 实际文字宽度
  }

  centerText(text: string, y: number, scale: number, color: RGBA): void {
    const charW = 4 * scale;
    const width = text.length * charW - scale;
    this.drawText(text, Math.round((this.width - width) / 2), y, scale, color);
  }

  png(): Buffer {
    return encodePng(this.width, this.height, this.pixels);
  }
}

const FONT_3X5: Record<string, string[]> = {
  ' ': ['000', '000', '000', '000', '000'],
  '-': ['000', '000', '111', '000', '000'],
  A: ['010', '101', '111', '101', '101'],
  B: ['110', '101', '110', '101', '110'],
  C: ['011', '100', '100', '100', '011'],
  D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '110', '100', '111'],
  F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'],
  H: ['101', '101', '111', '101', '101'],
  I: ['111', '010', '010', '010', '111'],
  J: ['001', '001', '001', '101', '010'],
  K: ['101', '110', '100', '110', '101'],
  L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'],
  N: ['101', '111', '111', '111', '101'],
  O: ['010', '101', '101', '101', '010'],
  P: ['110', '101', '110', '100', '100'],
  Q: ['010', '101', '101', '110', '011'],
  R: ['110', '101', '110', '110', '101'],
  S: ['011', '100', '010', '001', '110'],
  T: ['111', '010', '010', '010', '010'],
  U: ['101', '101', '101', '101', '111'],
  V: ['101', '101', '101', '101', '010'],
  W: ['101', '101', '111', '111', '101'],
  X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'],
  Z: ['111', '001', '010', '100', '111'],
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['110', '001', '010', '100', '111'],
  '3': ['110', '001', '010', '001', '110'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '110', '001', '110'],
  '6': ['011', '100', '110', '101', '010'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['010', '101', '010', '101', '010'],
  '9': ['010', '101', '011', '001', '110'],
};

/** 固定种子 LCG，用于装饰图案（确定性）。 */
function makeLcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface TitleStyle {
  label: string;
  top: [number, number, number];
  bottom: [number, number, number];
  accent: RGBA;
  border: RGBA;
  seed: number;
}

function renderTitle(style: TitleStyle): Buffer {
  const W = 160;
  const H = 72;
  const c = new Canvas(W, H);
  c.verticalGradient(style.top, style.bottom);

  // 装饰：固定种子的半透明感色块（直接铺不透明色）。
  const rnd = makeLcg(style.seed);
  for (let i = 0; i < 26; i++) {
    const x = Math.floor(rnd() * W);
    const y = Math.floor(rnd() * H);
    const s = 2 + Math.floor(rnd() * 5);
    const shade = 20 + Math.floor(rnd() * 40);
    c.fillRect(x, y, s, s, [style.top[0] + shade, style.top[1] + shade, style.top[2] + shade]);
  }

  // 外边框（3px）。
  c.fillRect(3, 3, W - 6, 3, style.border);
  c.fillRect(3, H - 6, W - 6, 3, style.border);
  c.fillRect(3, 3, 3, H - 6, style.border);
  c.fillRect(W - 6, 3, 3, H - 6, style.border);

  // 标题文字带深色底条，保证任何变体都清晰。
  c.fillRect(10, H / 2 - 16, W - 20, 32, [0, 0, 0, 180] as RGBA);
  c.centerText(style.label, Math.round(H / 2 - 10), 4, style.accent);

  // 底部识别条纹（每变体条数/颜色不同，进一步区分字节）。
  for (let i = 0; i < 3 + (style.seed % 3); i++) {
    c.fillRect(12 + i * 14, H - 12, 8, 4, style.accent);
  }
  return c.png();
}

function renderBanner(label: string, palette: { top: [number, number, number]; bottom: [number, number, number]; accent: RGBA; seed: number }): Buffer {
  const W = 200;
  const H = 64;
  const c = new Canvas(W, H);
  c.verticalGradient(palette.top, palette.bottom);
  // 斜向棋盘装饰。
  for (let y = 0; y < H; y += 8) {
    for (let x = 0; x < W; x += 8) {
      if (((x / 8) + (y / 8)) % 2 === 0) c.fillRect(x, y, 8, 8, [255, 255, 255, 28] as RGBA);
    }
  }
  c.fillRect(0, 0, W, 4, palette.accent);
  c.fillRect(0, H - 4, W, 4, palette.accent);
  // 先画黑色偏移阴影，再画主色文字。
  c.centerText(label, 20, 3, [0, 0, 0]);
  c.centerText(label, 18, 3, palette.accent);
  const rnd = makeLcg(palette.seed);
  for (let i = 0; i < 12; i++) {
    c.fillRect(Math.floor(rnd() * W), H - 14 - Math.floor(rnd() * 8), 3, 3, [255, 255, 255]);
  }
  return c.png();
}

function renderEventBg(): Buffer {
  const W = 160;
  const H = 120;
  const c = new Canvas(W, H);
  c.verticalGradient([48, 24, 96], [12, 8, 32]);
  const rnd = makeLcg(20240101);
  // 星星。
  for (let i = 0; i < 60; i++) {
    const x = Math.floor(rnd() * W);
    const y = Math.floor(rnd() * H);
    const bright = 160 + Math.floor(rnd() * 95);
    c.setPixel(x, y, [bright, bright, 255]);
    if (rnd() > 0.8) c.fillRect(x - 1, y, 3, 1, [bright, bright, 255]);
  }
  // 圆月/徽章。
  for (let y = -22; y <= 22; y++) {
    for (let x = -22; x <= 22; x++) {
      if (x * x + y * y <= 22 * 22) c.setPixel(120 + x, 34 + y, [245, 220, 140]);
    }
  }
  c.fillRect(8, 86, W - 16, 26, [0, 0, 0, 200] as RGBA);
  c.centerText('EVENT', 90, 4, [255, 214, 90]);
  return c.png();
}

// ---------- 音效合成 ----------

function tone(freq: number, duration: number, opts: {
  rate?: number;
  kind?: 'sine' | 'square';
  decay?: number;
  gain?: number;
} = {}): Int16Array {
  const rate = opts.rate ?? 22050;
  const kind = opts.kind ?? 'sine';
  const decay = opts.decay ?? 5;
  const gain = opts.gain ?? 0.5;
  const count = Math.floor(duration * rate);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const t = i / rate;
    const envelope = Math.exp(-decay * t) * Math.min(1, i / (rate * 0.005)); // 指数衰减 + 5ms 起音
    const phase = 2 * Math.PI * freq * t;
    const wave = kind === 'square' ? (Math.sin(phase) >= 0 ? 1 : -1) : Math.sin(phase);
    samples[i] = Math.max(-1, Math.min(1, wave * envelope * gain)) * 32767;
  }
  return samples;
}

function concatTones(parts: Int16Array[]): Int16Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export interface GeneratedAsset {
  /** 相对项目根的 POSIX 路径。 */
  relPath: string;
  bytes: number;
  sha256: string;
}

/** 生成全部样例二进制素材到指定项目根（幂等、确定性）。 */
export function generateSampleAssets(projectRoot: string): GeneratedAsset[] {
  const writes: { relPath: string; buffer: Buffer }[] = [
    // 基础包：蓝色 BASE 标题 + 880Hz 清脆点击。
    {
      relPath: 'packages/base/assets/textures/title.png',
      buffer: renderTitle({
        label: 'BASE',
        top: [16, 28, 62],
        bottom: [29, 58, 110],
        accent: [242, 193, 78],
        border: [242, 193, 78],
        seed: 101,
      }),
    },
    {
      relPath: 'packages/base/assets/audio/click.wav',
      buffer: encodeWav(tone(880, 0.09, { decay: 7, gain: 0.45 })),
    },
    // 新简体中文语言包：红色 ZH-CN 标题（与基础包同名 title.png，字节不同）+ 双音点击。
    {
      relPath: 'packages/lang-zh/assets/title.png',
      buffer: renderTitle({
        label: 'ZH-CN',
        top: [120, 24, 28],
        bottom: [176, 40, 44],
        accent: [255, 236, 170],
        border: [255, 214, 90],
        seed: 202,
      }),
    },
    {
      relPath: 'packages/lang-zh/assets/audio/click.wav',
      buffer: encodeWav(
        concatTones([
          tone(660, 0.06, { decay: 9, gain: 0.4 }),
          tone(990, 0.08, { decay: 7, gain: 0.4 }),
        ]),
      ),
    },
    {
      relPath: 'packages/lang-zh/assets/banner-zh.png',
      buffer: renderBanner('BANNER-ZH', {
        top: [190, 44, 48],
        bottom: [120, 20, 26],
        accent: [255, 214, 90],
        seed: 303,
      }),
    },
    // 旧版中文语言包（回退目标）：橄榄灰 ZH-OLD 标题 + 520Hz 方波旧音效。
    {
      relPath: 'packages/lang-zh-legacy/assets/title.png',
      buffer: renderTitle({
        label: 'ZH-OLD',
        top: [74, 78, 52],
        bottom: [40, 44, 30],
        accent: [214, 224, 150],
        border: [170, 180, 110],
        seed: 404,
      }),
    },
    {
      relPath: 'packages/lang-zh-legacy/assets/audio/click.wav',
      buffer: encodeWav(tone(520, 0.14, { kind: 'square', decay: 4, gain: 0.32 })),
    },
    {
      relPath: 'packages/lang-zh-legacy/assets/banner-legacy.png',
      buffer: renderBanner('BANNER-OLD', {
        top: [96, 104, 70],
        bottom: [48, 54, 38],
        accent: [220, 228, 170],
        seed: 505,
      }),
    },
    // 活动美术包：活动背景贴图。
    {
      relPath: 'packages/event-art/assets/event-bg.png',
      buffer: renderEventBg(),
    },
  ];

  const result: GeneratedAsset[] = [];
  for (const w of writes) {
    const abs = path.join(projectRoot, w.relPath.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, w.buffer);
    result.push({
      relPath: w.relPath,
      bytes: w.buffer.length,
      sha256: crypto.createHash('sha256').update(w.buffer).digest('hex'),
    });
  }
  return result;
}

function main(): void {
  const root = DEFAULT_SAMPLE_PROJECT;
  const assets = generateSampleAssets(root);
  console.log(`已生成 ${assets.length} 个样例素材到 ${root}`);
  for (const a of assets) {
    console.log(`  ${a.relPath}  ${a.bytes} bytes  sha256=${a.sha256.slice(0, 16)}…`);
  }
}

// 仅在直接运行时执行 main（被测试/demo  import 时不执行）。
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}

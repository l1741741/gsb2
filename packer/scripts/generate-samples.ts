/**
 * 生成样例项目的全部素材与清单（幂等：内容确定，重复执行字节一致）。
 *
 * 布局：
 *   samples/project/
 *     base/        基础包：基础贴图 logo.png/button.png、音效 click.wav、场景 menu.scene.json
 *     lang-zh/     中文语言包：替换 button.png，新增 tex-promo.png 与场景 promo.scene.json
 *     lang-fr/     法语语言包：替换 button.png（与基础包同名但字节不同）与 click.wav
 *     invalid-cycle/  故意制造循环引用的包，用于演示循环检测
 *
 * 关键设计：lang-zh 的 promo.scene.json 引用了只存在于 lang-fr 的 tex-promo，
 * 因此“启用 lang-zh 但不启用 lang-fr”是一个只有特定组合才会出现的引用错误。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import type { PackManifest, ResourceEntry } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = join(here, '..', 'samples', 'project');

/* ---------------- 最小 PNG 编码器（8x8 真彩色，整块纯色） ---------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32be(value: number): Uint8Array {
  return Uint8Array.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const out = new Uint8Array(4 + body.length + 4);
  out.set(u32be(data.length), 0);
  out.set(body, 4);
  out.set(u32be(crc32(body)), 4 + body.length);
  return out;
}

/** 生成 size×size 的纯色 PNG（真彩色 + 自适应滤波行）。颜色即内容指纹。 */
function encodePng(size: number, rgb: readonly [number, number, number]): Uint8Array {
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLength = 1 + size * 3;
  const raw = new Uint8Array(rowLength * size);
  for (let y = 0; y < size; y++) {
    const rowStart = y * rowLength;
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = rgb[0];
      raw[p + 1] = rgb[1];
      raw[p + 2] = rgb[2];
    }
  }

  // 一次性同步压缩，保持生成过程确定（固定 level 与输入，deflate 输出可复现）。
  const idat = deflateSync(raw, { level: 9 });

  const parts = [signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

/* ---------------- 最小 WAV 编码器（单声道 8kHz 正弦，频率即内容指纹） ---------------- */

function encodeWav(frequency: number, durationMs = 60, sampleRate = 8000): Uint8Array {
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = sampleCount * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    new TextEncoder().encodeInto(text, bytes.subarray(offset, offset + text.length));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 20000);
    view.setInt16(44 + i * 2, sample, true);
  }
  return bytes;
}

/* ---------------- 样例清单 ---------------- */

const manifest = (id: string, name: string, resources: ResourceEntry[]): PackManifest => ({ id, name, resources });

const packs: { dir: string; manifest: PackManifest }[] = [
  {
    dir: 'base',
    manifest: manifest('base', '基础包', [
      { id: 'tex-logo', type: 'texture', source: 'assets/logo.png' },
      { id: 'tex-button', type: 'texture', source: 'assets/button.png' },
      { id: 'sfx-click', type: 'audio', source: 'assets/click.wav' },
      {
        id: 'scene-menu',
        type: 'scene',
        source: 'scenes/menu.scene.json',
        references: ['tex-logo', 'tex-button', 'sfx-click'],
      },
    ]),
  },
  {
    dir: 'lang-zh',
    manifest: manifest('lang-zh', '中文语言包', [
      // 同名文件 button.png，但字节是红色版本，替换基础包的蓝色按钮。
      { id: 'tex-button', type: 'texture', source: 'assets/button.png' },
      // 仅本包（及依赖它的组合）启用时存在的新增资源。
      { id: 'tex-promo', type: 'texture', source: 'assets/tex-promo.png' },
      {
        id: 'scene-promo',
        type: 'scene',
        source: 'scenes/promo.scene.json',
        // 故意引用 lang-fr 独有的资源：只有启用 lang-zh 且不启用 lang-fr 时才报错。
        references: ['tex-promo', 'tex-flag-fr'],
      },
    ]),
  },
  {
    dir: 'lang-fr',
    manifest: manifest('lang-fr', '法语语言包', [
      // 同样叫 button.png / click.wav，内容与基础包、中文包都不同。
      { id: 'tex-button', type: 'texture', source: 'assets/button.png' },
      { id: 'sfx-click', type: 'audio', source: 'assets/click.wav' },
      { id: 'tex-flag-fr', type: 'texture', source: 'assets/tex-flag-fr.png' },
    ]),
  },
  {
    dir: 'invalid-cycle',
    manifest: manifest('invalid-cycle', '循环引用示例包（非法）', [
      { id: 'cyc-a', type: 'scene', source: 'scenes/a.scene.json', references: ['cyc-b'] },
      { id: 'cyc-b', type: 'scene', source: 'scenes/b.scene.json', references: ['cyc-a'] },
    ]),
  },
];

async function write(relativePath: string, bytes: Uint8Array | string): Promise<void> {
  const target = join(projectDir, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

async function main(): Promise<void> {
  // 贴图：颜色是每包每资源的内容指纹（RGB 各不同）。
  await write('base/assets/logo.png', encodePng(8, [30, 90, 200]));
  await write('base/assets/button.png', encodePng(8, [70, 130, 230])); // 基础蓝
  await write('lang-zh/assets/button.png', encodePng(8, [210, 60, 60])); // 中文红
  await write('lang-fr/assets/button.png', encodePng(8, [60, 170, 90])); // 法语绿
  await write('lang-zh/assets/tex-promo.png', encodePng(8, [230, 180, 40]));
  await write('lang-fr/assets/tex-flag-fr.png', encodePng(8, [40, 50, 160]));

  // 音效：同名 click.wav，频率不同即字节不同。
  await write('base/assets/click.wav', encodeWav(440));
  await write('lang-fr/assets/click.wav', encodeWav(660));

  // 场景文件：游戏侧的真实素材，引用关系由 manifest 统一声明，
  // 场景 JSON 本身也冗余写一份方便运行时直接阅读。
  await write(
    'base/scenes/menu.scene.json',
    `${JSON.stringify({ scene: 'menu', refs: ['tex-logo', 'tex-button', 'sfx-click'] }, null, 2)}\n`,
  );
  await write(
    'lang-zh/scenes/promo.scene.json',
    `${JSON.stringify({ scene: 'promo', refs: ['tex-promo', 'tex-flag-fr'] }, null, 2)}\n`,
  );
  await write('invalid-cycle/scenes/a.scene.json', `${JSON.stringify({ scene: 'a', refs: ['cyc-b'] })}\n`);
  await write('invalid-cycle/scenes/b.scene.json', `${JSON.stringify({ scene: 'b', refs: ['cyc-a'] })}\n`);

  for (const pack of packs) {
    await write(
      join(pack.dir, 'manifest.json'),
      `${JSON.stringify(pack.manifest, null, 2)}\n`,
    );
  }

  // 命名构建配置：合法组合 + 两个故意失败的组合（隐藏引用错误、循环引用）。
  const respackConfig = {
    configs: {
      // 玩家只装基础包
      'base-only': [],
      // 加一个语言包且与另一语言包联用：合法组合
      'with-zh-fr': ['lang-zh', 'lang-fr'],
      // 退回旧语言包：只启用法语，验证替换回退到另一套同名文件
      'with-fr-only': ['lang-fr'],
      // 只有特定组合才出现的引用错误：zh 的 scene-promo 引用 fr 独有资源，fr 却没启用
      'broken-zh-without-fr': ['lang-zh'],
      // 循环引用演示
      'cycle-demo': ['invalid-cycle'],
    },
  };
  await write('respack.config.json', `${JSON.stringify(respackConfig, null, 2)}\n`);

  console.log(`样例项目已生成: ${projectDir}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

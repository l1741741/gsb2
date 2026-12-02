#!/usr/bin/env node
// 生成离线可复现的标准图样 PNG + manifest：
//   node glass-lab/tools/generate-patterns.mjs
// 输出到 glass-lab/assets/。浏览器应用使用同一套 src/pattern-data.js 像素函数。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePNG } from './png.js';
import { renderPatternPixels, renderOcclusionCardPixels } from '../src/pattern-data.js';
import { PATTERN, OCCLUSION_CARD, MATERIALS, DEVICE_PROFILES } from '../src/spec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });

const pattern = renderPatternPixels();
fs.writeFileSync(path.join(outDir, 'color-grid.png'), encodePNG(pattern.width, pattern.height, pattern.data));

const card = renderOcclusionCardPixels();
fs.writeFileSync(path.join(outDir, 'occlusion-card.png'), encodePNG(card.width, card.height, card.data));

const manifest = {
  generatedBy: 'glass-lab/tools/generate-patterns.mjs',
  generatorSource: 'glass-lab/src/pattern-data.js',
  note: '浏览器内三维场景的测试板与遮挡卡片由同一像素函数生成；修改规格后请重新运行本脚本。',
  pattern: PATTERN,
  occlusionCard: OCCLUSION_CARD,
  materials: MATERIALS.map((m) => ({ id: m.id, name: m.name, radiusCss: m.radiusCss, scatter: m.scatter, taps: m.taps })),
  deviceProfiles: DEVICE_PROFILES,
  files: {
    'color-grid.png': `${pattern.width}x${pattern.height} RGBA`,
    'occlusion-card.png': `${card.width}x${card.height} RGBA`,
  },
};
fs.writeFileSync(path.join(outDir, 'pattern-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log('wrote', path.relative(process.cwd(), path.join(outDir, 'color-grid.png')));
console.log('wrote', path.relative(process.cwd(), path.join(outDir, 'occlusion-card.png')));
console.log('wrote', path.relative(process.cwd(), path.join(outDir, 'pattern-manifest.json')));

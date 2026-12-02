#!/usr/bin/env node
// 用程序生成图书馆馆藏页示例（文本样块 + 照片色块 + 重叠保护区 + 透明边距），
// 并导出多个缩放级别的 PNG 与可保存的区域 JSON。零第三方依赖。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePNG } from '../src/png-codec.js';
import { buildLibraryFixture } from '../src/sample.js';
import { serializeRegions } from '../src/regions.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const examplesDir = resolve(root, 'examples');
const scalesDir = resolve(examplesDir, 'scales');
mkdirSync(scalesDir, { recursive: true });

function writePng(path, image) {
  writeFileSync(path, encodePNG(image));
  console.log(`  PNG  ${path.replace(root + '/', '')} (${image.width}x${image.height})`);
}

// 基准示例（1x）：供 CLI 与文档直接使用
const base = buildLibraryFixture(1);
writePng(resolve(examplesDir, 'library-page.png'), base);
const regionsJson = serializeRegions({
  imageName: 'library-page.png',
  width: base.width,
  height: base.height,
  regions: base.regions,
  settings: { featherDefault: 12, boost: 0.55, gamma: 0.85 },
});
writeFileSync(resolve(examplesDir, 'regions.json'), regionsJson);
console.log(`  JSON examples/regions.json (${base.regions.length} 个区域)`);

// 多个缩放级别
for (const scale of [1, 2, 3]) {
  const fixture = buildLibraryFixture(scale);
  writePng(resolve(scalesDir, `library-page-s${scale}.png`), fixture);
  writeFileSync(
    resolve(scalesDir, `regions-s${scale}.json`),
    serializeRegions({
      imageName: `library-page-s${scale}.png`,
      width: fixture.width,
      height: fixture.height,
      regions: fixture.regions,
      settings: { featherDefault: 12 * scale, boost: 0.55, gamma: 0.85 },
    }),
  );
}

console.log('示例生成完成：examples/ 与 examples/scales/');

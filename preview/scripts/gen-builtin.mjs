#!/usr/bin/env node
// 把 scenes/*.json 内联为浏览器可用的 ES 模块 src/browser/builtin-scenes.js，
// 使 index.html 的打包产物在 file:// 双击打开时也能加载三个内置场景（无 fetch 依赖）。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const scenesDir = join(here, '..', 'scenes');
const out = join(here, '..', 'src', 'browser', 'builtin-scenes.js');

const files = readdirSync(scenesDir).filter((f) => f.endsWith('.json')).sort();
const entries = files.map((file) => {
  const data = JSON.parse(readFileSync(join(scenesDir, file), 'utf8'));
  const label = data.name ?? file;
  return { id: file.replace(/\.json$/, ''), label, file, data };
});

const banner = '// 本文件由 scripts/gen-builtin.mjs 从 scenes/*.json 自动生成，请勿手工编辑。\n';
const body = `export const BUILTIN_SCENES = ${JSON.stringify(entries, null, 2)};\n`;
writeFileSync(out, banner + body, 'utf8');
console.log(`wrote ${out} with ${entries.length} scenes`);

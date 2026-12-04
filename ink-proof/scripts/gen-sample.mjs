#!/usr/bin/env node
/**
 * 由编译后的 src/sample.js + src/format.js 生成 samples/sample-ink.json，
 * 保证仓库里的样例文件与应用内「载入样例」完全同源。
 * 运行：npm run sample（会先 build）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSampleFile } from '../dist/sample.js';
import { serializeInkFile } from '../dist/format.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'samples');
mkdirSync(outDir, { recursive: true });

const file = buildSampleFile();
const json = serializeInkFile(file);
const outPath = join(outDir, 'sample-ink.json');
writeFileSync(outPath, json, 'utf8');

const points = file.strokes.reduce((n, s) => n + s.points.length, 0);
console.log(`已写出 ${outPath}（${file.strokes.length} 笔 / ${points} 点 / ${json.length} 字节）`);

#!/usr/bin/env node
// 运行 Node 参考对比度模型，输出 assets/contrast-reference.json 并打印矩阵。
// 这是不依赖浏览器/GPU 的可复现趋势数据；浏览器实测矩阵由应用内扫描产生。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateMatrix, matrixTable } from '../src/contrast-model.js';
import { DEVICE_PROFILES, MATERIALS } from '../src/spec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });

const rows = simulateMatrix();
const table = matrixTable(rows);

const lines = [];
lines.push('Node 参考模型 · 黑白棋盘 Michelson 对比度（0–1）');
const header = ['材质'.padEnd(10), ...DEVICE_PROFILES.map((p) => p.id.padStart(12))];
lines.push(header.join('  '));
for (const m of MATERIALS) {
  const cells = DEVICE_PROFILES.map((p) => table.table[p.id][m.id].toFixed(3).padStart(12));
  lines.push(m.short.padEnd(10) + cells.join('  '));
}
const report = lines.join('\n');
console.log(report);

const payload = {
  generatedBy: 'glass-lab/tools/contrast-sim.mjs',
  model: 'golden-spiral gaussian gather on canonical pattern (CPU mirror of GLSL kernel)',
  metric: 'mean adjacent horizontal black/white pair Michelson on checker cell center patches',
  profiles: DEVICE_PROFILES.map((p) => ({ id: p.id, label: p.label })),
  materials: MATERIALS.map((m) => ({ id: m.id, name: m.name, radiusCss: m.radiusCss, scatter: m.scatter })),
  rows,
  table: table.table,
  printedTable: report,
};
fs.writeFileSync(path.join(outDir, 'contrast-reference.json'), JSON.stringify(payload, null, 2) + '\n');
console.log('\nwrote glass-lab/assets/contrast-reference.json');

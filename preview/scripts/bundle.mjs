#!/usr/bin/env node
// 极简零依赖 ESM → 经典脚本打包器：
// 递归收集 src/browser/main.js 的相对 import，按依赖顺序把每个模块包进 IIFE，
// 去掉 import/export 语法并注入模块间解构。产物 dist/app.bundle.js 可被
// 普通 <script src> 加载，因此 index.html 在 file:// 下也能运行（无需服务器）。
// 约定：所有 import 均为单行具名导入；不使用默认导出 / 命名导出列表。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..', 'src');
const entry = join(srcRoot, 'browser', 'main.js');
const outFile = join(here, '..', 'dist', 'app.bundle.js');

const idOf = (absPath) => relative(srcRoot, absPath).replace(/\.js$/, '').replace(/[^A-Za-z0-9_$]/g, '_');
const absOf = (fromFile, spec) => resolve(dirname(fromFile), spec);

const modules = new Map(); // id -> { id, abs, deps: [{local, exported, depId}], body }

function parseModule(abs) {
  if (modules.has(idOf(abs))) return modules.get(idOf(abs));
  const source = readFileSync(abs, 'utf8');
  const id = idOf(abs);
  const deps = [];
  const importRe = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/g;
  let m;
  while ((m = importRe.exec(source)) !== null) {
    const specs = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    const depAbs = absOf(abs, m[2]);
    const depId = idOf(depAbs);
    for (const spec of specs) {
      const parts = spec.split(/\s+as\s+/).map((s) => s.trim());
      const exported = parts[0];
      const local = parts[1] ?? parts[0];
      deps.push({ local, exported, depId });
    }
    parseModule(depAbs);
  }
  const exportedNames = [];
  const exportRe = /export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g;
  while ((m = exportRe.exec(source)) !== null) exportedNames.push(m[1]);
  let body = source
    .replace(importRe, '')
    .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '')
    .replace(/export\s+(?=const|let|var|function|class)/g, '');
  modules.set(id, { id, abs, deps, exportedNames, body });
  return modules.get(id);
}

parseModule(entry);

// 拓扑排序（依赖在前）。
const order = [];
const seen = new Set();
function visit(id) {
  if (seen.has(id)) return;
  seen.add(id);
  const mod = modules.get(id);
  for (const d of mod.deps) visit(d.depId);
  order.push(id);
}
visit(idOf(entry));

const chunks = [];
chunks.push('/* app.bundle.js — 由 scripts/bundle.mjs 从 src/ 自动生成，请勿手改。 */');
chunks.push('"use strict";');
for (const id of order) {
  const mod = modules.get(id);
  const injections = mod.deps
    .map((d) => {
      const rename = d.local === d.exported ? d.exported : `${d.exported}: ${d.local}`;
      return `  const { ${rename} } = __m_${d.depId};`;
    })
    .join('\n');
  const returns = mod.exportedNames.join(', ');
  chunks.push(`\n/* ===== module: ${id} ===== */`);
  chunks.push(`const __m_${id} = (() => {\n${injections ? injections + '\n' : ''}${mod.body}\n  return { ${returns} };\n})();`);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, chunks.join('\n') + '\n', 'utf8');
console.log(`bundled ${order.length} modules -> ${relative(join(here, '..'), outFile)} (${(chunks.join('\n').length / 1024).toFixed(1)} KiB)`);

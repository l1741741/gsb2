// 零依赖简易打包器：把 index.html 引用的 ESM 模块图（仅命名导入/导出、相对路径）
// 内联为一个经典 <script>，产出 dist/coating-viewer.html，可直接 file:// 双击离线打开。
// 同时写出 dist/bundle.js 供 `node --check` 语法校验。
// 运行：npm run build
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = join(root, 'index.html');
const distDir = join(root, 'dist');
mkdirSync(distDir, { recursive: true });

const modules = new Map(); // id (posix 相对 root) -> { id, code, deps: [{local, exported, depId}] }

function posix(p) {
  return p.split(/[\\/]/).join('/');
}

function resolveSpecifier(fromId, spec) {
  const fromAbs = join(root, fromId);
  const resolved = resolve(dirname(fromAbs), spec);
  return posix(relative(root, resolved));
}

const IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/g;
const EXPORT_DECL_RE = /export\s+(?:async\s+)?(function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST_TEST_RE = /export\s*\{[^}]*\}/;

function parseModule(id) {
  if (modules.has(id)) return modules.get(id);
  const abs = join(root, id);
  let code = readFileSync(abs, 'utf8');

  const deps = [];
  code = code.replace(IMPORT_RE, (whole, clause, spec) => {
    const depId = resolveSpecifier(id, spec);
    const bindings = clause.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
      const m = part.split(/\s+as\s+/);
      const exported = m[0].trim();
      const local = (m[1] ?? m[0]).trim();
      return { exported, local };
    });
    deps.push({ depId, bindings });
    const destructure = bindings
      .map((b) => (b.exported === b.local ? b.local : `${b.exported}: ${b.local}`))
      .join(', ');
    return `const { ${destructure} } = __require(${JSON.stringify(depId)});`;
  });

  if (EXPORT_LIST_TEST_RE.test(code)) {
    throw new Error(`打包器暂不支持 export { ... } 重导出：${id}`);
  }

  const exportedNames = [];
  for (const m of code.matchAll(EXPORT_DECL_RE)) exportedNames.push(m[2]);
  code = code.replace(/export\s+(?:async\s+)?(function|class|const|let|var)\s+/g, '$1 ');

  modules.set(id, { id, code, exportedNames, deps });

  // 递归解析依赖。
  for (const dep of deps) parseModule(dep.depId);
  return modules.get(id);
}

const entryId = 'src/web/app.js';
parseModule(entryId);

const prelude = `(function () {
  'use strict';
  var __registry = Object.create(null);
  function __define(id, factory) { __registry[id] = { exports: {}, factory: factory, loaded: false }; }
  function __require(id) {
    var m = __registry[id];
    if (!m) throw new Error('bundle: missing module ' + id);
    if (!m.loaded) { m.loaded = true; m.factory(m.exports); }
    return m.exports;
  }
`;

const parts = [prelude];
for (const mod of modules.values()) {
  const body = `${mod.code}\n  Object.assign(exports, { ${mod.exportedNames.join(', ')} });\n`;
  parts.push(`__define(${JSON.stringify(mod.id)}, function (exports) {\n${body}});\n`);
}
parts.push(`__require(${JSON.stringify(entryId)});\n})();\n`);
const bundle = parts.join('\n');

writeFileSync(join(distDir, 'bundle.js'), bundle, 'utf8');

let html = readFileSync(htmlPath, 'utf8');
const tagRe = /<script type="module" src="\.\/src\/web\/app\.js"><\/script>/;
if (!tagRe.test(html)) throw new Error('index.html 中未找到入口 module script 标签');
const inlineTag = `<script>\n/* 由 tools/build-standalone.mjs 从 src/ 打包，零外部依赖，可 file:// 直接打开 */\n${bundle}</script>`;
html = html.replace(tagRe, () => inlineTag);
writeFileSync(join(distDir, 'coating-viewer.html'), html, 'utf8');

console.log(`bundled ${modules.size} modules -> dist/bundle.js (${(bundle.length / 1024).toFixed(1)} KiB)`);
console.log('standalone -> dist/coating-viewer.html');

// 极简零依赖打包器：把 game/src 下的 ESM 模块（仅使用具名导入/导出、相对路径）
// 合并进 game/standalone.html —— CSS 内联、JS 内联为单个 <script type="module">，
// 生成的文件不依赖服务器或网络，双击即可在浏览器中打开游玩。
//
// 用法：node game/scripts/build-standalone.mjs

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const gameDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entryFile = join(gameDir, 'src', 'main.js');
const htmlFile = join(gameDir, 'index.html');
const cssFile = join(gameDir, 'styles.css');
const outFile = join(gameDir, 'standalone.html');

const IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/g;
const EXPORT_DECL_RE = /export\s+(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;

function moduleId(file) {
  return 'mod_' + relative(gameDir, file).replace(/[^A-Za-z0-9_]/g, '_');
}

function parseImports(source, fromFile) {
  const deps = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const bindings = match[1].split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
      const [local, exported] = part.split(/\s+as\s+/).map((s) => s.trim());
      return { local, exported: exported ?? local };
    });
    const spec = match[2];
    if (!spec.startsWith('.')) continue; // 本项目浏览器图中没有裸模块导入
    const depFile = resolve(dirname(fromFile), spec.endsWith('.js') ? spec : `${spec}.js`);
    deps.push({ spec, depFile, bindings });
  }
  return deps;
}

// DFS 后序：依赖在前。
function buildOrder(entry) {
  const order = [];
  const visited = new Set();
  const visit = (file) => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSyncSafe(file);
    for (const dep of parseImports(source, file)) visit(dep.depFile);
    order.push(file);
  };
  visit(entry);
  return order;
}

function readFileSyncSafe(file) {
  if (!existsSync(file)) throw new Error(`打包失败：找不到模块 ${file}`);
  return readFileSync(file, 'utf8');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function transformModule(file) {
  let source = readFileSyncSafe(file);
  const id = moduleId(file);
  const deps = parseImports(source, file);

  // 1) 重写导入绑定为命名空间属性访问。
  for (const dep of deps) {
    const depId = moduleId(dep.depFile);
    for (const { local, exported } of dep.bindings) {
      const re = new RegExp(`\\b${escapeRegExp(local)}\\b`, 'g');
      source = source.replace(re, `${depId}.${exported}`);
    }
  }

  // 2) 删除 import 语句（绑定已重写）。
  source = source.replace(IMPORT_RE, '');

  // 3) 收集导出并去掉 export 关键字。
  const exports = [];
  for (const m of source.matchAll(EXPORT_DECL_RE)) exports.push(m[1]);
  source = source.replace(/export\s+(function|class|const|let|var)\s+/g, '$1 ');

  // 4) 包进 IIFE，导出对象挂到命名空间变量。
  const exportAssigns = exports.map((name) => `  __exports.${name} = ${name};`).join('\n');
  return `const ${id} = (() => {
  const __exports = {};
${source.split('\n').map((line) => `  ${line}`).join('\n')}
${exportAssigns}
  return __exports;
})();`;
}

const order = buildOrder(entryFile);
const bundles = order.map(transformModule);
const bundleJs = `// 由 build-standalone.mjs 自动生成的单文件离线版本，请勿手改。
${bundles.join('\n\n')}
`;

let html = await readFile(htmlFile, 'utf8');
const css = await readFile(cssFile, 'utf8');
html = html.replace(
  /<link[^>]*href="\.\/styles\.css"[^>]*>/,
  `<style>\n${css}\n</style>`,
);
html = html.replace(
  /<script type="module" src="\.\/src\/main\.js"><\/script>/,
  `<script type="module">\n${bundleJs}\n</script>`,
);
if (html.includes('./src/main.js')) {
  throw new Error('打包失败：index.html 中仍引用外部 main.js');
}
await writeFile(outFile, html, 'utf8');
console.log(`standalone.html 已生成：${relative(process.cwd(), outFile)}`);
console.log(`合并模块 ${order.length} 个：\n  ${order.map((f) => relative(gameDir, f)).join('\n  ')}`);
console.log(`体积 ${(Buffer.byteLength(html) / 1024).toFixed(1)} KiB，可直接双击用浏览器打开（file://）。`);

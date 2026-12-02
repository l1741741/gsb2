// 把 index.html + styles.css + src/ui/main.js 及其本地依赖打包成单个
// standalone.html：所有脚本内联为一个 <script type="module">（去掉 ESM
// import/export，模块按依赖顺序拼进同一作用域），样式内联。
// 产物不依赖任何外部文件，直接用 file:// 打开也能玩（内联模块无需 fetch）。
// 运行：npm run build:standalone
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'src/ui/main.js');

const sources = new Map();
const order = [];

async function collect(fileAbs) {
  if (sources.has(fileAbs)) return;
  const source = await readFile(fileAbs, 'utf8');
  sources.set(fileAbs, source);
  const specs = [...source.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]);
  for (const spec of specs) {
    await collect(resolve(dirname(fileAbs), spec));
  }
  order.push(fileAbs); // 依赖先入列
}

await collect(ENTRY);

const bundleParts = order.map((fileAbs) => {
  const rel = fileAbs.slice(ROOT.length + 1);
  let code = sources.get(fileAbs);
  // 去掉完整 import 语句（兼容单行与多行）；本项目前端模块的导入子句中不含分号。
  code = code.replace(/^[ \t]*import\b[^;]*?from\s+'\.[^']+';[ \t]*\n/gm, '');
  // 去掉 export 关键字，使各模块声明共享同一内联模块作用域。
  code = code.replace(/^export\s+/gm, '');
  return `/* ===== ${rel} ===== */\n${code.trimEnd()}`;
});
const bundle = bundleParts.join('\n\n');

const html = await readFile(join(ROOT, 'index.html'), 'utf8');
const css = await readFile(join(ROOT, 'styles.css'), 'utf8');

const standalone = html
  .replace(
    '<link rel="stylesheet" href="./styles.css">',
    `<style>\n${css}\n</style>`,
  )
  .replace(
    '<script type="module" src="./src/ui/main.js"></script>',
    `<script type="module">\n${bundle}\n</script>`,
  );

if (standalone.includes('src="./src/') || standalone.includes('href="./styles.css"')) {
  throw new Error('standalone.html 仍引用外部本地文件，打包不完整');
}

await writeFile(join(ROOT, 'standalone.html'), standalone, 'utf8');
console.log(`已生成 standalone.html（${(standalone.length / 1024).toFixed(1)} KB，内联 ${order.length} 个模块）`);

/**
 * build.mjs —— 零依赖构建：用 Node 内置的类型擦除把 TS 源转成浏览器可加载的 JS。
 *
 * 不引入 tsc / esbuild 等第三方包。module.stripTypeScriptTypes 只做
 * “擦类型”不做降级，因此源码必须保持可擦除语法（见 tsconfig 的
 * erasableSyntaxOnly）。输出到 web/dist/，供静态服务器直接打开。
 */
import { stripTypeScriptTypes } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'web', 'dist');
mkdirSync(outDir, { recursive: true });

// 浏览器入口只需要引擎层，不需要 node:fs 相关模块。
// 类型擦除不改写 import 说明符，这里统一把相对导入的 .ts 改成 .js。
const rewriteSpecifiers = (code) =>
  code.replace(/(from\s+['"])(\.[^'"]+?)\.ts(['"])/g, '$1$2.js$3');

const modules = ['core.ts', 'input.ts', 'rollback.ts', 'offline.ts'];
for (const name of modules) {
  const src = readFileSync(join(root, 'src', name), 'utf8');
  const js = rewriteSpecifiers(stripTypeScriptTypes(src, { mode: 'transform' }));
  writeFileSync(join(outDir, name.replace(/\.ts$/, '.js')), js, 'utf8');
  console.log(`擦除类型: src/${name} -> web/dist/${name.replace(/\.ts$/, '.js')}`);
}

// 浏览器专用可视化模块：源码里用 ../src/*.ts，输出后与引擎同目录，改为 ./*.js。
const visSrc = readFileSync(join(root, 'web', 'visualizer.ts'), 'utf8');
const visJs = rewriteSpecifiers(stripTypeScriptTypes(visSrc, { mode: 'transform' }))
  .replace(/(from\s+['"])\.\.\/src\/([^'"]+?)\.js(['"])/g, '$1./$2.js$3');
writeFileSync(join(outDir, 'visualizer.js'), visJs, 'utf8');
console.log('擦除类型: web/visualizer.ts -> web/dist/visualizer.js');

// 拷贝示例 trace（如果已生成）。
try {
  const tracesDir = join(root, 'traces');
  for (const f of readdirSync(tracesDir)) {
    if (f.endsWith('.json')) {
      mkdirSync(join(outDir, 'traces'), { recursive: true });
      writeFileSync(join(outDir, 'traces', f), readFileSync(join(tracesDir, f)), 'utf8');
    }
  }
} catch {
  // 还没有 traces 时跳过。
}
console.log('构建完成（无第三方依赖）。');

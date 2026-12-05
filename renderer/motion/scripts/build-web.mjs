/**
 * 零依赖浏览器构建：用 Node 内置的 TypeScript 类型剥离把 motion/src 与
 * motion/web/main.ts 编译为浏览器可直接加载的 ESM JS，输出到 motion/web/runtime/。
 *
 *  - 仅使用可剥离的 TS 语法（类型注解 / interface / type 别名）；
 *  - 源码中的相对导入带 .ts 后缀（Node 原生剥离与 tsc 都接受）；
 *  - 构建时按“源文件 -> 产物文件”的镜像关系，把每个相对说明符改写为
 *    从产物目录出发的正确相对路径，并把 .ts 换成 .js；
 *  - 不打包、不压缩，产物可读，便于校样与排查。
 *
 * 运行：node motion/scripts/build-web.mjs
 */

import { stripTypeScriptTypes } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const motionDir = join(here, '..');
const srcDir = join(motionDir, 'src');
const webDir = join(motionDir, 'web');
const outDir = join(webDir, 'runtime');

function walkTs(directory) {
  const out = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** 源 TS 文件对应的产物 JS 路径。 */
function outputPathFor(sourceFile) {
  if (sourceFile.startsWith(srcDir)) {
    const rel = relative(srcDir, sourceFile).replace(/\.ts$/, '.js');
    return join(outDir, 'src', rel);
  }
  return join(outDir, 'main.js');
}

/**
 * 改写代码中所有相对模块说明符：解析到源文件的目标产物，
 * 再生成从当前产物文件目录出发的相对路径（.ts -> .js）。
 */
function rewriteSpecifiers(code, sourceFile, outFile) {
  const specifierRe = /(['"])(\.\.?\/[^'"\n]*?)(\.ts)?\1/g;
  return code.replace(specifierRe, (whole, quote, spec, ext) => {
    if (!ext) return whole; // 只处理带 .ts 后缀的相对导入
    const sourceTarget = resolve(dirname(sourceFile), `${spec}.ts`);
    const targetOut = outputPathFor(sourceTarget);
    let rel = relative(dirname(outFile), targetOut);
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return `${quote}${rel}${quote}`;
  });
}

mkdirSync(outDir, { recursive: true });
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const sources = [...walkTs(srcDir), join(webDir, 'main.ts')];
let count = 0;
for (const sourceFile of sources) {
  const code = readFileSync(sourceFile, 'utf8');
  const stripped = stripTypeScriptTypes(code, { mode: 'strip', filename: sourceFile });
  const outFile = outputPathFor(sourceFile);
  const rewritten = rewriteSpecifiers(stripped, sourceFile, outFile);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, rewritten, 'utf8');
  count += 1;
  console.log(`build ${relative(motionDir, sourceFile)} -> ${relative(motionDir, outFile)}`);
}
console.log(`web runtime built: ${count} modules in ${relative(motionDir, outDir)}`);

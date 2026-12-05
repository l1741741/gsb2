/**
 * 零依赖构建：用 Node 内置的类型擦除把 src/ 与 demo/ 的 TypeScript
 * 转成同结构 JavaScript 输出到 dist/，不引入任何第三方包。
 * 浏览器只加载 dist/demo/index.html 与同级 .js 模块。
 */
import { stripTypeScriptTypes } from 'node:module';
import { readdir, mkdir, readFile, writeFile, rm, cp } from 'node:fs/promises';
import { join, relative, extname } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const DIST = join(ROOT, 'dist');
const SOURCE_DIRS = ['src', 'demo'];
const TS_MODE = { mode: 'strip' } as const;

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else files.push(full);
  }
  return files;
}

async function main(): Promise<void> {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });
  for (const dir of SOURCE_DIRS) {
    const files = await walk(join(ROOT, dir));
    for (const file of files) {
      const outputPath = join(DIST, relative(ROOT, file)).replace(/\.ts$/, '.js');
      await mkdir(join(outputPath, '..'), { recursive: true });
      if (extname(file) === '.ts') {
        const source = await readFile(file, 'utf8');
        const erased = stripTypeScriptTypes(source, TS_MODE);
        // 浏览器 ESM 需要显式 .js 扩展名；本地 TS 源码统一写 .ts。
        const javascript = erased.replaceAll(/(from\s+['"]\.[^'"]+?)\.ts(['"])/g, '$1.js$2');
        await writeFile(outputPath, javascript, 'utf8');
      } else {
        await cp(file, outputPath);
      }
    }
  }
  console.log(`构建完成：${DIST}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

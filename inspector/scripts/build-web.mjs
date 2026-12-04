#!/usr/bin/env node
/**
 * 零依赖浏览器构建：用 Node 内置的 module.stripTypeScriptTypes 把 src 下所有 .ts
 * 剥成 ESM JavaScript，输出到 web/dist/，并把相对导入的 `.ts` 后缀改写为 `.js`。
 * 不做打包：浏览器按原生 ESM 加载，文件结构与源码一致，便于作者直接阅读 / 调试。
 *
 * 用法：node scripts/build-web.mjs
 */
import { readdir, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const srcRoot = join(root, 'src');
const outRoot = join(root, 'web', 'dist');

async function collectTsFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function rewriteSpecifiers(code) {
  return code.replace(
    /((?:from|import)\s+['"])(\.\.?\/[^'"]+?)\.ts(['"])/g,
    (_match, prefix, specifier, quote) => `${prefix}${specifier}.js${quote}`,
  );
}

async function main() {
  await rm(outRoot, { recursive: true, force: true });
  const files = await collectTsFiles(srcRoot);
  let count = 0;
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    let output;
    try {
      output = stripTypeScriptTypes(source, { mode: 'strip' });
    } catch (error) {
      throw new Error(`TypeScript 剥离失败 ${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    output = rewriteSpecifiers(output);
    const relativePath = relative(srcRoot, file).replace(/\.ts$/, '.js').split(sep).join('/');
    const outFile = join(outRoot, relativePath);
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, output, 'utf8');
    count += 1;
  }
  process.stdout.write(`web 构建完成：${count} 个模块 → ${relative(root, outRoot)}/\n`);
  process.stdout.write('打开方式：在 inspector 目录运行 `npm run demo`，访问 http://localhost:4188/web/\n');
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

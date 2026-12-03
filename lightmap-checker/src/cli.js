#!/usr/bin/env node
// 命令行入口：读取输入 JSON → 运行检查 → 写出全部交付文件。
// 用法：
//   node src/cli.js [--input examples/sample-input.json] [--out out] [--strict]
//   npm run check
// --strict：存在输入错误 / 未排下实例 / 密度超差时以退出码 2 结束（供流水线把关）。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve, basename } from 'node:path';

import { runCheck, buildUvExport } from './checker.js';
import { renderCsv, renderMarkdown } from './report.js';
import { buildPreviewHtml } from './preview-html.js';
import { InputError } from './schema.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const args = {
    input: resolve(PACKAGE_ROOT, 'examples', 'sample-input.json'),
    out: resolve(PACKAGE_ROOT, 'out'),
    strict: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--input') {
      args.input = resolve(argv[++i] ?? args.input);
    } else if (a.startsWith('--input=')) {
      args.input = resolve(a.slice('--input='.length));
    } else if (a === '--out') {
      args.out = resolve(argv[++i] ?? args.out);
    } else if (a.startsWith('--out=')) {
      args.out = resolve(a.slice('--out='.length));
    } else if (a === '--strict') {
      args.strict = true;
    } else if (a === '-h' || a === '--help') {
      args.help = true;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write([
      'lightmap-checker — 离线光照图 UV 排布检查器',
      '',
      '用法: node src/cli.js [--input <input.json>] [--out <dir>] [--strict]',
      '默认: --input examples/sample-input.json --out out',
      '',
    ].join('\n'));
    return 0;
  }

  let raw;
  try {
    const text = await readFile(args.input, 'utf8');
    raw = JSON.parse(text);
  } catch (err) {
    console.error(`[lightmap-checker] 读取/解析输入失败：${args.input}`);
    console.error(err.message);
    return 1;
  }

  let result;
  try {
    result = runCheck(raw, { inputName: basename(args.input) });
  } catch (err) {
    if (err instanceof InputError) {
      console.error('[lightmap-checker] 输入无法成立：');
      for (const issue of err.issues ?? []) console.error(`  - [${issue.code}] ${issue.target}: ${issue.message}`);
      console.error(err.message);
    } else {
      console.error('[lightmap-checker] 运行失败：', err);
    }
    return 1;
  }

  await mkdir(args.out, { recursive: true });

  const css = await readFile(resolve(PACKAGE_ROOT, 'web', 'styles.css'), 'utf8');
  const viewerJs = await readFile(resolve(PACKAGE_ROOT, 'web', 'viewer.js'), 'utf8');

  const files = {
    'pack-result.json': JSON.stringify(result, null, 2) + '\n',
    'lightmap-uv.json': JSON.stringify(buildUvExport(result), null, 2) + '\n',
    'lightmap-uv.csv': renderCsv(result),
    'report.md': renderMarkdown(result),
    'preview.html': buildPreviewHtml(result, { css, viewerJs }),
  };

  for (const [name, content] of Object.entries(files)) {
    await writeFile(resolve(args.out, name), content, 'utf8');
  }

  const s = result.summary;
  console.log('');
  console.log('──────── 光照图排布检查完成 ────────');
  console.log(`输入: ${args.input}`);
  console.log(`输出目录: ${args.out}`);
  console.log(`图幅: ${result.config.atlasWidth}×${result.config.atlasHeight}，上限 ${result.config.maxSheets} 张，实际使用 ${s.sheetUsedCount} 张`);
  console.log(`实例: ${s.placedCount} 已排下 / ${s.unplacedCount} 未排下 / ${s.blockedCount} 因输入错误阻断`);
  console.log(`密度: ${s.densityFailCount} 个超差（容差 ±${(result.config.densityTolerance * 100).toFixed(0)}%）`);
  console.log(`问题: 错误 ${s.errorIssueCount}，警告 ${s.warningIssueCount}`);
  console.log('交付文件: preview.html / lightmap-uv.json / lightmap-uv.csv / report.md / pack-result.json');
  console.log('');

  if (args.strict && (s.errorIssueCount > 0 || s.unplacedCount > 0 || s.densityFailCount > 0)) {
    console.error('[lightmap-checker] --strict 模式：存在未通过项，退出码 2。');
    return 2;
  }
  return 0;
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

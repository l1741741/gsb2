#!/usr/bin/env node
// 本地命令行导出：读取 data/ 下路线样例 → 分析 → 写出 SVG（昼/夜 + 2×2 对照）
// 与冲突清单（JSON + Markdown）。零第三方依赖。
//
// 用法：
//   node scripts/check.mjs                      # 处理 data/*.json，输出到 dist/
//   node scripts/check.mjs data/close-pair.json --out reports
//   node scripts/check.mjs --scheme authored     # 保留数据文件里的初始线形（不应用推荐）

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDataset, validateDataset } from '../src/dataset.js';
import { recommendStyles } from '../src/styles.js';
import { analyze } from '../src/analysis.js';
import {
  buildSheetModel, serializeSheet, serializeComparisonSheet,
  COMPARISON_VIEWS, COMPARISON_LAYOUT,
} from '../src/sheet.js';
import { buildConflictReport, buildMarkdown } from '../src/report.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');

function parseArgs(argv) {
  const args = { out: join(packageRoot, 'dist'), scheme: 'recommend', files: [] };
  for (const arg of argv) {
    if (arg.startsWith('--out=')) args.out = resolve(arg.slice(6));
    else if (arg === '--out') { /* 下一个参数处理 */ args._nextOut = true; }
    else if (args._nextOut) { args.out = resolve(arg); args._nextOut = false; }
    else if (arg.startsWith('--scheme=')) args.scheme = arg.slice('--scheme='.length);
    else if (arg === '--scheme') args._nextScheme = true;
    else if (args._nextScheme) { args.scheme = arg; args._nextScheme = false; }
    else if (arg.startsWith('--')) { console.warn(`未知参数: ${arg}`); }
    else args.files.push(resolve(arg));
  }
  return args;
}

function loadSample(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const check = validateDataset(raw);
  if (!check.ok) throw new Error(`${file} 校验失败:\n  - ${check.errors.join('\n  - ')}`);
  return normalizeDataset(raw);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let files = args.files;
  if (files.length === 0) {
    files = readdirSync(join(packageRoot, 'data'))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => join(packageRoot, 'data', f));
  }
  mkdirSync(args.out, { recursive: true });

  const mdSections = [];
  let hadOpen = false;

  for (const file of files) {
    const dataset = loadSample(file);
    const stem = basename(file, '.json');
    const authoredStyles = Object.fromEntries(dataset.routes.map((r) => [r.id, r.style?.combo ?? null]));
    const styles = args.scheme === 'authored'
      ? authoredStyles
      : (recommendStyles(dataset) ?? authoredStyles);

    const baseState = {
      background: 'day', sim: 'normal',
      lanes: true, halos: true, overlays: true, legend: true, labels: true,
      styles,
    };

    // 冲突清单（以白天 + 推荐/当前方案为基准；颜色审计覆盖昼夜与全部模拟）
    const report = analyze(dataset, baseState);
    const conflictJson = buildConflictReport(dataset, baseState, report);
    writeFileSync(join(args.out, `${stem}.conflicts.json`), JSON.stringify(conflictJson, null, 2), 'utf8');
    const md = buildMarkdown(dataset, baseState, report);
    writeFileSync(join(args.out, `${stem}.conflicts.md`), md, 'utf8');
    mdSections.push(md);
    if (report.summary.open > 0) hadOpen = true;

    // 昼 / 夜 单色 SVG（原色方案）
    for (const bg of ['day', 'night']) {
      const state = { ...baseState, background: bg };
      const rep = analyze(dataset, state);
      const model = buildSheetModel(dataset, state, rep, { uid: `cli-${stem}-${bg}` });
      writeFileSync(join(args.out, `${stem}.${bg}.svg`), serializeSheet(model), 'utf8');
    }

    // 2×2 对照 SVG：昼/夜 × 正常/绿色盲
    const panels = COMPARISON_VIEWS.map((view, i) => {
      const state = { ...baseState, background: view.background, sim: view.sim };
      const rep = analyze(dataset, state);
      const model = buildSheetModel(dataset, state, rep, { uid: `cli-${stem}-cmp-${i}` });
      const slot = COMPARISON_LAYOUT.panels[i];
      return { model, caption: view.caption, x: slot.x, y: slot.y, w: slot.w, h: slot.h };
    });
    const compareSvg = serializeComparisonSheet({
      title: `${dataset.meta.title}（昼/夜 × 色觉模拟对照）`,
      subtitle: dataset.meta.subtitle,
      panels,
      layout: COMPARISON_LAYOUT,
    });
    writeFileSync(join(args.out, `${stem}.compare.svg`), compareSvg, 'utf8');

    console.log(`✓ ${stem}`);
    console.log(`  发现 ${report.summary.total} 条（未解决 ${report.summary.open}，已缓解 ${report.summary.mitigated}）`
      + `｜走廊 ${report.summary.corridors}，交点 ${report.summary.crossings}，近线对 ${report.summary.closePairs}`);
    for (const f of report.findings.filter((x) => x.status === 'open')) {
      console.log(`  [${f.severity}/${f.kind}] ${f.id} ${f.title}`);
    }
  }

  writeFileSync(join(args.out, 'conflicts.md'), mdSections.join('\n\n---\n\n'), 'utf8');
  console.log(`\n产物目录: ${args.out}`);
  console.log(`- <sample>.day.svg / <sample>.night.svg / <sample>.compare.svg`);
  console.log(`- <sample>.conflicts.json / <sample>.conflicts.md / conflicts.md`);
  if (hadOpen) {
    console.log('\n注意：清单中仍有 status=open 的保留问题（受保护颜色碰撞 / 极近几何等），未自动改动。');
  }
}

main();

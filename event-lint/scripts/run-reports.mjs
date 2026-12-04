#!/usr/bin/env node
/**
 * 批量回放 cases/ 下全部场景：
 * - reports/<case>.report.json   机器可读完整报告（与浏览器加载的是同一份结构）
 * - reports/<case>.txt           人读文本
 * 并对每个场景做帧步不变性校验，任一不一致则以非零码退出。
 */
import { mkdir, readdir, writeFile, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSimulator } from '../dist/src/engine.js';
import { runAndRechunk } from '../dist/src/rechunk.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const casesDir = join(root, 'cases');
const outDir = join(root, 'reports');

async function textReport(report) {
  const lines = [];
  lines.push(`# ${report.scenario.animations.map((a) => `${a.id}(${a.durationFrames}f@${a.fps})`).join(', ')}`);
  for (const r of report.records) {
    lines.push(
      [
        `seq=${r.seq}`,
        `t=${r.at}`,
        `${r.animation}.${r.eventId}`,
        r.effect,
        r.cause,
        r.classification,
        r.executed ? 'exec' : 'noexec',
        `owner=${r.owner ?? '-'}`,
        r.action ? `action=${r.action}` : '',
        r.note ?? '',
      ]
        .filter(Boolean)
        .join('  '),
    );
  }
  lines.push(`stats=${JSON.stringify(report.stats)}`);
  if (report.observationDiff) lines.push(`observationDiff=${JSON.stringify(report.observationDiff)}`);
  return `${lines.join('\n')}\n`;
}

let failures = 0;
const files = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort();
await mkdir(outDir, { recursive: true });
for (const file of files) {
  const scenario = JSON.parse(await readFile(join(casesDir, file), 'utf8'));
  const { identical, coarse } = runAndRechunk(scenario);
  const base = file.replace(/\.json$/, '');
  await writeFile(join(outDir, `${base}.report.json`), `${JSON.stringify(coarse, null, 2)}\n`);
  await writeFile(join(outDir, `${base}.txt`), await textReport(coarse));
  console.log(`${identical ? '✓' : '✗'} ${file}  records=${coarse.records.length}  chunk-invariant=${identical}`);
  if (!identical) failures += 1;
}
if (failures > 0) {
  console.error(`\n${failures} 个场景帧步不变性校验失败`);
  process.exit(1);
}
console.log(`\n全部 ${files.length} 个场景通过，报告已写入 reports/`);

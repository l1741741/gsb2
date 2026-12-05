import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createEngine } from './engine.ts';
import { getMaps } from './catalog.ts';
import { assembleReport } from './report.ts';
import type { BatchOutcome, BatchSummary, FileResult, MigrationReport } from './types.ts';

/** 递归扫描时跳过的目录（依赖、git、历史产物）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.cache']);

/** 收集输入路径下所有 .json 文件；目录递归、文件直接收录。结果排序保证批处理确定性。 */
export async function collectJsonFiles(inputs: string[]): Promise<string[]> {
  const files: string[] = [];

  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        files.push(path.join(dir, entry.name));
      }
    }
  };

  for (const input of inputs) {
    const abs = path.resolve(input);
    const st = await stat(abs).catch(() => null);
    if (!st) throw new Error(`输入路径不存在：${input}`);
    if (st.isDirectory()) await walk(abs);
    else if (st.isFile()) files.push(abs);
  }
  return [...new Set(files)].sort();
}

function slugify(s: string): string {
  return s
    .replace(/\.json$/i, '')
    .replace(/[^A-Za-z0-9._一-鿿-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 输出文件名基：若文件位于某个输入根目录内，用相对路径拼出唯一名（如 scenario-normal__save-v1）。 */
export function baseNameFor(file: string, roots: string[]): string {
  const abs = path.resolve(file);
  let bestRoot: string | null = null;
  for (const root of roots) {
    const rr = path.resolve(root);
    if (abs === rr || abs.startsWith(rr + path.sep)) {
      if (bestRoot === null || rr.length > bestRoot.length) bestRoot = rr;
    }
  }
  if (bestRoot && abs !== bestRoot) {
    return slugify(path.relative(bestRoot, abs).replace(/\.json$/i, '').split(path.sep).join('__'));
  }
  return slugify(path.basename(abs));
}

function invalidReport(file: string, error: unknown): MigrationReport {
  const message = error instanceof Error ? error.message : String(error);
  return assembleReport({
    detectedVersion: null,
    source: null,
    stages: [],
    mode: 'invalid',
    error: `读取/解析存档失败（${file}）：${message}`,
  });
}

export interface RunBatchOptions {
  /** false=预览，只计算并返回报告，绝不写盘；true=确认导出。 */
  confirm: boolean;
  outDir?: string;
  /** 覆盖 v1→v2 背包堆位容量（关卡组试验用）。 */
  stackSlots?: number;
}

export async function runBatch(inputs: string[], options: RunBatchOptions): Promise<BatchOutcome> {
  if (options.confirm && !options.outDir) {
    throw new Error('确认导出（confirm=true）必须提供 --out 输出目录。');
  }
  const maps = await getMaps();
  const engine = createEngine(maps);
  const files = await collectJsonFiles(inputs);

  // 命名根：传入的目录本身 + 每个显式文件的父目录。
  const roots: string[] = [];
  for (const input of inputs) {
    const abs = path.resolve(input);
    const st = await stat(abs).catch(() => null);
    if (st?.isDirectory()) roots.push(abs);
    else roots.push(path.dirname(abs));
  }

  // 单档隔离：任何一份坏档都不影响其他存档处理。
  const results: FileResult[] = await Promise.all(
    files.map(async (file): Promise<FileResult> => {
      const displayName = path.basename(file);
      const baseName = baseNameFor(file, roots);
      let raw: unknown;
      try {
        const text = await readFile(file, 'utf8');
        raw = JSON.parse(text);
      } catch (err) {
        return { inputPath: file, displayName, baseName, report: invalidReport(file, err), written: false };
      }
      const outcome = engine.upgrade(raw, { stackSlots: options.stackSlots });
      return {
        inputPath: file,
        displayName,
        baseName,
        report: outcome.report,
        candidate: outcome.save,
        written: false,
      };
    }),
  );

  // 基名去重（不同目录同名文件）。
  const usedBases = new Map<string, number>();
  for (const r of results) {
    const n = usedBases.get(r.baseName) ?? 0;
    usedBases.set(r.baseName, n + 1);
    if (n > 0) r.baseName = `${r.baseName}-${n + 1}`;
  }

  const summary: BatchSummary = {
    total: results.length,
    migrated: results.filter((r) => r.report.status === 'migrated').length,
    latest: results.filter((r) => r.report.status === 'latest').length,
    reviewRequired: results.filter((r) => r.report.status === 'review_required').length,
    invalid: results.filter((r) => r.report.status === 'invalid').length,
    savesWritten: 0,
    reportsWritten: 0,
  };

  if (options.confirm && options.outDir) {
    const outDir = path.resolve(options.outDir);
    const savesDir = path.join(outDir, 'saves');
    const reportsDir = path.join(outDir, 'reports');
    await mkdir(savesDir, { recursive: true });
    await mkdir(reportsDir, { recursive: true });

    for (const r of results) {
      const reportDoc = { input: { path: r.inputPath, name: r.displayName }, ...r.report };
      r.reportPath = path.join(reportsDir, `${r.baseName}.report.json`);
      await writeFile(r.reportPath, JSON.stringify(reportDoc, null, 2) + '\n', 'utf8');
      summary.reportsWritten += 1;

      // 只有干净升版/已最新且引用审计通过的档才写 saves/；
      // review_required 只落报告，绝不写出标为成功的失效引用档。
      if ((r.report.status === 'migrated' || r.report.status === 'latest') && r.candidate) {
        r.savePath = path.join(savesDir, `${r.baseName}.v3.json`);
        await writeFile(r.savePath, JSON.stringify(r.candidate, null, 2) + '\n', 'utf8');
        r.written = true;
        summary.savesWritten += 1;
      }
    }

    const summaryDoc = {
      tool: 'gsb2-save-upgrader',
      mode: 'export',
      outDir,
      summary,
      files: results.map((r) => ({
        input: r.inputPath,
        name: r.displayName,
        base: r.baseName,
        status: r.report.status,
        mode: r.report.mode,
        stages: r.report.stages,
        rewrites: r.report.summary.rewrites,
        errors: r.report.summary.errors,
        report: r.reportPath,
        save: r.savePath ?? null,
      })),
    };
    await writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summaryDoc, null, 2) + '\n', 'utf8');
  }

  return { results, summary, ...(options.confirm && options.outDir ? { outDir: path.resolve(options.outDir) } : {}) };
}

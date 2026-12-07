#!/usr/bin/env node
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTrack, type BuildReport } from './track.js';
import { cutShot } from './shot.js';
import { sampleFrames, shotFrameOwner, trackFrameOwner } from './frames.js';
import { buildFrameExport } from './export.js';
import { buildDemoData } from './demo.js';
import type { LipSegmentInput, PoseTable, BuildOptions, ShotInput } from './types.js';

interface InputFile {
  characterId: string;
  segments: LipSegmentInput[];
  poseTable: PoseTable;
  options: BuildOptions;
  shots?: ShotInput[];
  frameRates?: number[];
}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.set(token.slice(2), next);
        i++;
      } else {
        args.set(token.slice(2), 'true');
      }
    }
  }
  return args;
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function renderMarkdownReport(report: BuildReport): string {
  const lines: string[] = [];
  lines.push(`# 口型轨道构建报告 — ${report.characterId}`);
  lines.push('');
  lines.push(`- 片段总数：${report.segmentCount}`);
  lines.push(`- 轨道长度：${report.durationMs} ms`);
  lines.push(
    `- 过渡宽度：${report.options.transitionMs} ms；闭唇最短完全闭合区间：${report.options.minClosureMs} ms`,
  );
  lines.push('');
  lines.push('## 缺标签（已回退中性表情）');
  lines.push('');
  if (report.missingLabel.length === 0) {
    lines.push('无');
  } else {
    lines.push('| 片段 | 起 ms | 止 ms |');
    lines.push('| --- | ---: | ---: |');
    for (const item of report.missingLabel) {
      lines.push(`| ${item.segmentId} | ${item.startMs} | ${item.endMs} |`);
    }
  }
  lines.push('');
  lines.push('## 未知标签（对应表中不存在，已回退中性表情）');
  lines.push('');
  if (report.unknownLabel.length === 0) {
    lines.push('无');
  } else {
    lines.push('| 片段 | 原始标签 | 起 ms | 止 ms |');
    lines.push('| --- | --- | ---: | ---: |');
    for (const item of report.unknownLabel) {
      lines.push(`| ${item.segmentId} | ${item.viseme} | ${item.startMs} | ${item.endMs} |`);
    }
  }
  lines.push('');
  lines.push('## 强制合唇窗');
  lines.push('');
  if (report.closureWindows.length === 0) {
    lines.push('无');
  } else {
    lines.push('| 片段 | 口型 | 窗起 ms | 窗止 ms | 是否扩展 |');
    lines.push('| --- | --- | ---: | ---: | --- |');
    for (const win of report.closureWindows) {
      lines.push(
        `| ${win.segmentId} | ${win.viseme} | ${win.startMs} | ${win.endMs} | ${win.extended ? '是' : '否'} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 相邻片段交叠（过渡区）');
  lines.push('');
  if (report.overlaps.length === 0) {
    lines.push('无');
  } else {
    lines.push('| 片段 A | 片段 B | 交叠起 ms | 交叠止 ms |');
    lines.push('| --- | --- | ---: | ---: |');
    for (const overlap of report.overlaps) {
      lines.push(
        `| ${overlap.a} | ${overlap.b} | ${overlap.fromMs} | ${overlap.toMs} |`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

interface Prepared {
  characterId: string;
  segments: LipSegmentInput[];
  poseTable: PoseTable;
  options: BuildOptions;
  shots: ShotInput[];
  frameRates: number[];
}

async function loadInput(inputPath: string | undefined): Promise<Prepared> {
  if (inputPath) {
    const raw = JSON.parse(await readFile(inputPath, 'utf8')) as InputFile;
    return {
      characterId: raw.characterId,
      segments: raw.segments,
      poseTable: raw.poseTable,
      options: raw.options,
      shots: raw.shots ?? [],
      frameRates: raw.frameRates ?? [24, 60],
    };
  }
  const demo = buildDemoData();
  return { ...demo, shots: demo.shots, frameRates: demo.frameRates };
}

async function buildDemo(outDir: string, inputPath: string | undefined): Promise<void> {
  const prepared = await loadInput(inputPath);
  await mkdir(outDir, { recursive: true });

  const { track, report } = buildTrack(
    prepared.characterId,
    prepared.segments,
    prepared.poseTable,
    prepared.options,
  );
  const shots = prepared.shots.map((shot) => cutShot(track, shot));

  await writeJson(join(outDir, 'input.json'), {
    characterId: prepared.characterId,
    segments: prepared.segments,
    poseTable: prepared.poseTable,
    options: prepared.options,
    shots: prepared.shots,
    frameRates: prepared.frameRates,
  });
  await writeJson(join(outDir, 'track.json'), track);
  await writeJson(join(outDir, 'report.json'), report);
  await writeFile(join(outDir, 'report.md'), renderMarkdownReport(report), 'utf8');
  await writeJson(
    join(outDir, 'shots.json'),
    shots.map((shot) => ({
      id: shot.id,
      sourceStartMs: shot.sourceStartMs,
      sourceEndMs: shot.sourceEndMs,
      newStartMs: shot.newStartMs,
      durationMs: shot.durationMs,
      head: shot.head,
      tail: shot.tail,
    })),
  );

  for (const fps of prepared.frameRates) {
    const frames = sampleFrames(trackFrameOwner(track), fps);
    await writeJson(
      join(outDir, `frames-track-${fps}fps.json`),
      buildFrameExport(trackFrameOwner(track), fps, frames),
    );
    for (const shot of shots) {
      const owner = shotFrameOwner(shot);
      const shotFrames = sampleFrames(owner, fps);
      await writeJson(
        join(outDir, `frames-${shot.id}-${fps}fps.json`),
        buildFrameExport(owner, fps, shotFrames, shot),
      );
    }
  }

  console.log(`已写出轨道与帧数据到 ${outDir}`);
  console.log(`- 片段 ${report.segmentCount} 条，缺标签 ${report.missingLabel.length} 条，未知标签 ${report.unknownLabel.length} 条`);
  console.log(`- 合唇窗 ${report.closureWindows.length} 个，交叠对 ${report.overlaps.length} 对`);
  console.log(`- 帧率：${prepared.frameRates.join(' / ')} fps，镜头 ${shots.length} 个`);
}

async function exportFrames(dataDir: string, outDir: string): Promise<void> {
  const input = JSON.parse(await readFile(join(dataDir, 'input.json'), 'utf8')) as InputFile;
  await mkdir(outDir, { recursive: true });
  const { track } = buildTrack(
    input.characterId,
    input.segments,
    input.poseTable,
    input.options,
  );
  const shots = (input.shots ?? []).map((shot) => cutShot(track, shot));
  const rates = input.frameRates ?? [24, 60];

  for (const fps of rates) {
    const trackOwner = trackFrameOwner(track);
    await writeJson(
      join(outDir, `frames-track-${fps}fps.json`),
      buildFrameExport(trackOwner, fps, sampleFrames(trackOwner, fps)),
    );
    for (const shot of shots) {
      const owner = shotFrameOwner(shot);
      await writeJson(
        join(outDir, `frames-${shot.id}-${fps}fps.json`),
        buildFrameExport(owner, fps, sampleFrames(owner, fps), shot),
      );
    }
  }
  console.log(`已按同一采样规则重新导出帧权重到 ${outDir}`);
}

async function main(): Promise<void> {
  const positional = process.argv.slice(2).filter((token) => !token.startsWith('--'));
  const args = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (command === 'build-demo') {
    await buildDemo(args.get('out-dir') ?? 'data', args.get('input'));
    return;
  }
  if (command === 'export-frames') {
    await exportFrames(args.get('data-dir') ?? 'data', args.get('out-dir') ?? 'data/frames');
    return;
  }
  console.error('用法: cli.js <build-demo|export-frames> [--out-dir ...] [--input ...] [--data-dir ...]');
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

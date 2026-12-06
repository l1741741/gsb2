#!/usr/bin/env node
/**
 * 离线听觉预览与推演 CLI（零运行时依赖）。
 *
 * 用法:
 *   acoustics plan   <scene.json> [--at <ms>]     简化平面位置与场景表
 *   acoustics report <scene.json>                 逐条听见依据 + 时间轴
 *   acoustics timeline <scene.json> --sound <id>  单声音的门/监听员时间轴
 *   acoustics export <scene.json> [-o out.json]   导出可逐条复算的 JSON
 *   acoustics validate <scene.json>               仅校验数据
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Scene } from './types.js';
import { validateScene, SceneError } from './scene.js';
import { simulate } from './engine.js';
import { renderPlanView } from './render.js';
import { renderReport, renderTimeline, exportReplayJson } from './report.js';

interface ParsedArgs {
  command: string | undefined;
  file: string | undefined;
  at: number | undefined;
  sound: string | undefined;
  out: string | undefined;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command, file, ...rest] = argv;
  const parsed: ParsedArgs = {
    command,
    file,
    at: undefined,
    sound: undefined,
    out: undefined,
  };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const next = rest[i + 1];
    if (flag === '--at') {
      parsed.at = Number(next);
      i++;
    } else if (flag === '--sound') {
      parsed.sound = next;
      i++;
    } else if (flag === '-o' || flag === '--out') {
      parsed.out = next;
      i++;
    }
  }
  return parsed;
}

function loadScene(file: string): Scene {
  const text = readFileSync(resolve(process.cwd(), file), 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`无法解析 JSON: ${file}\n${(err as Error).message}`);
  }
  const errors = validateScene(data);
  if (errors.length > 0) throw new SceneError(errors);
  return data as Scene;
}

function usage(): string {
  return [
    '用法:',
    '  acoustics plan <scene.json> [--at <ms>]       平面位置与场景数据，--at 同时显示门状态',
    '  acoustics report <scene.json>                 完整推演报告（听见依据/未越阈/时间轴）',
    '  acoustics timeline <scene.json> --sound <id>  某次声音的门序列与监听员位置',
    '  acoustics export <scene.json> [-o out.json]   导出含完整中间量的复算 JSON（默认 stdout）',
    '  acoustics validate <scene.json>               校验场景数据',
  ].join('\n');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === undefined || args.file === undefined) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  const scene = loadScene(args.file);

  switch (args.command) {
    case 'validate':
      process.stdout.write(`场景 ${args.file} 校验通过：${scene.rooms.length} 个房间，${scene.edges.length} 条门洞，${scene.listeners.length} 名监听员，${scene.sounds.length} 个声音。\n`);
      return;
    case 'plan':
      process.stdout.write(`${renderPlanView(scene, args.at)}\n`);
      return;
    case 'report': {
      const result = simulate(scene);
      process.stdout.write(`${renderReport(scene, result)}\n`);
      return;
    }
    case 'timeline': {
      if (args.sound === undefined) {
        throw new Error('timeline 命令需要 --sound <声音 id>');
      }
      const result = simulate(scene);
      const timeline = result.timelines.find((t) => t.soundId === args.sound);
      if (timeline === undefined) {
        throw new Error(`场景中没有声音 id=${args.sound}`);
      }
      process.stdout.write(`${renderTimeline(scene, timeline)}\n`);
      return;
    }
    case 'export': {
      const result = simulate(scene);
      const json = exportReplayJson(scene, result);
      if (args.out === undefined) {
        process.stdout.write(`${json}\n`);
      } else {
        writeFileSync(resolve(process.cwd(), args.out), `${json}\n`, 'utf8');
        process.stdout.write(`已导出复算报告: ${args.out}\n`);
      }
      return;
    }
    default:
      throw new Error(`未知命令: ${args.command}\n${usage()}`);
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exitCode = 1;
}

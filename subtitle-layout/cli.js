#!/usr/bin/env node
// 命令行入口：读取 UTF-8 SRT 与禁放区配置，分别计算横屏/竖屏排版，
// 写出位置单 JSON，并在终端打印可读的排版报告（含稳定/迁移/冲突）。
//
// 用法：
//   node cli.js --srt samples/demo.srt --config samples/zones.config.json \
//     [--out samples/demo-sheet.json] [--aspect landscape|portrait] [--update existing-sheet.json]

import { readFileSync, writeFileSync } from 'node:fs';
import { loadConfig } from './src/config.js';
import { layoutCues } from './src/layout.js';
import { createEmMeasurer } from './src/metrics.js';
import { buildSheet, mergeAspect, parseSheet, serializeSheet } from './src/sheet.js';
import { parseSrt } from './src/srt.js';
import { formatTimecode } from './src/time.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`无法识别的参数：${token}`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少取值`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function fmtRect(rect) {
  return `{x:${rect.x}, y:${rect.y}, w:${rect.width}, h:${rect.height}}`;
}

function printReport(name, aspect, layout) {
  console.log(`\n=== 画幅 ${name}（${aspect.width}x${aspect.height}）===`);
  let conflictCount = 0;
  for (const result of layout.results) {
    const head = `#${result.index}  ${formatTimecode(result.start)} --> ${formatTimecode(result.end)}`;
    if (result.overflow) {
      console.log(`${head}  [超宽告警] 存在超出目标框宽的词/字，未缩字号`);
    }
    if (result.stable) {
      const rect = result.placements[0].rect;
      console.log(`${head}  稳定  rect=${fmtRect(rect)}  行数=${result.displayLines.length}`);
    } else {
      console.log(`${head}  迁移/分段  行数=${result.displayLines.length}`);
      for (const placement of result.placements) {
        const span = `${formatTimecode(placement.start)} --> ${formatTimecode(placement.end)}`;
        if (placement.rect) {
          console.log(`    ${span}  rect=${fmtRect(placement.rect)}`);
        } else {
          conflictCount += 1;
          const targets = placement.conflicts
            .map((c) => (c.kind === 'zone' ? `禁放区「${c.label}」` : `字幕 #${c.index}`))
            .join('、');
          console.log(`    ${span}  [无可用位置] 冲突对象：${targets}`);
        }
      }
    }
  }
  if (conflictCount === 0) console.log('无未解决冲突。');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.srt || !args.config) {
    console.error('必选参数：--srt <file.srt> --config <zones.config.json>');
    console.error('可选参数：--out <sheet.json> --aspect landscape|portrait --update <sheet.json>');
    process.exitCode = 2;
    return;
  }

  const cues = parseSrt(readFileSync(args.srt, 'utf8'));
  const config = loadConfig(JSON.parse(readFileSync(args.config, 'utf8')));

  const aspectNames = args.aspect ? [args.aspect] : Object.keys(config.aspects);
  if (args.aspect && !config.aspects[args.aspect]) {
    throw new Error(`配置中不存在画幅：${args.aspect}`);
  }

  const layouts = {};
  for (const name of aspectNames) {
    const aspect = config.aspects[name];
    const measure = createEmMeasurer(aspect.font);
    layouts[name] = { aspect, layout: layoutCues(cues, aspect, measure, { duration: config.duration }) };
    printReport(name, aspect, layouts[name].layout);
  }

  let sheet;
  if (args.update) {
    sheet = parseSheet(readFileSync(args.update, 'utf8'));
    for (const [name, data] of Object.entries(layouts)) {
      const rebuilt = buildSheet({
        source: { srtFile: args.srt, configFile: args.config },
        config,
        layouts: { [name]: data },
      });
      sheet = mergeAspect(sheet, name, rebuilt.aspects[name]);
    }
  } else {
    sheet = buildSheet({
      source: { srtFile: args.srt, configFile: args.config },
      config,
      layouts,
    });
  }

  if (args.out) {
    writeFileSync(args.out, serializeSheet(sheet), 'utf8');
    console.log(`\n位置单已写出：${args.out}`);
  } else {
    process.stdout.write(serializeSheet(sheet));
  }
}

main();

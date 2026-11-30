#!/usr/bin/env node
// channel-check：离线多声道 WAV 声道核对与重排工具入口。
// 子命令：analyze（核对/电平报告）、export（按已核对映射导出副本/预听段）、tone（内置测试音）。

import { resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { readWav, WavError, FORMAT_INFO } from './wav.js';
import {
  interpretDeclaredLayout,
  parseOrder,
  parseMap,
  buildRemapPlan,
  resolveSourceOrder,
  NAMED_LAYOUTS,
  maskOfOrder,
  LayoutError,
} from './layouts.js';
import { analyze } from './analysis.js';
import { exportRemap, writeToneFile } from './remap.js';
import { formatLayout, formatAnalysis, formatPlan } from './report.js';

const USAGE = `用法：
  channel-check analyze <input.wav> [--order FL,FR,...] [--map 0=FR,1=FL,...]
                                    [--silence-db -60] [--min-silence 1.0] [--json]
  channel-check export  <input.wav> <output.wav> (--order ... | --map ... | 自带标签)
                                    [--target 5.1|5.1-side|stereo|mono|7.1]
                                    [--start 0] [--duration 2.0 | --frames 96000] [--force] [--json]
  channel-check tone    <output.wav> --channels 6 [--sample-rate 48000] [--format s16]
                                    [--layout 5.1] [--seconds 1.0] [--force] [--json]

纪律：无布局标签的文件一律标记 UNKNOWN，工具不会猜测布局或写回猜测的掩码；
静音/电平特征只作展示，绝不参与声道身份判定。`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parseLength(value, sampleRate) {
  if (typeof value !== 'string') return null;
  const frameMatch = /^(\d+)f$/.exec(value.trim());
  if (frameMatch) return { frames: Number(frameMatch[1]) };
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`无法解析长度 "${value}"（秒数或 Nf 帧数，例如 2.0 或 96000f）`);
  }
  return { frames: Math.round(seconds * sampleRate) };
}

function labelsFromMap(entries, numChannels) {
  const labels = Array.from({ length: numChannels }, () => '未知');
  for (const [index, token] of entries) {
    if (index >= 0 && index < numChannels) labels[index] = token;
  }
  return labels;
}

async function ensureNotExists(path, force) {
  try {
    await access(path, constants.F_OK);
  } catch {
    return; // 不存在，可以写
  }
  if (!force) {
    throw new LayoutError(`输出文件已存在：${path}（加 --force 确认覆盖）`);
  }
}

async function cmdAnalyze(positional, flags) {
  const input = positional[0];
  if (!input) throw new LayoutError('缺少 input.wav 参数');
  const wav = await readWav(input);
  const layout = interpretDeclaredLayout(wav.numChannels, wav.channelMask);

  const order = flags.order ? parseOrder(flags.order) : null;
  const map = flags.map ? parseMap(flags.map) : null;
  let sourceOrder = null;
  let declaredBy = 'none';
  if (order) {
    if (order.length !== wav.numChannels) {
      throw new LayoutError(`--order 声明 ${order.length} 个声道，文件有 ${wav.numChannels} 个`);
    }
    sourceOrder = order;
    declaredBy = 'order-flag';
  } else if (map) {
    sourceOrder = labelsFromMap(map, wav.numChannels);
    declaredBy = 'map-flag';
  } else if (layout.order) {
    sourceOrder = layout.order;
    declaredBy = 'file-mask';
  }

  const result = analyze(wav, {
    silenceDb: flags['silence-db'] !== undefined ? Number(flags['silence-db']) : undefined,
    minSilenceSec: flags['min-silence'] !== undefined ? Number(flags['min-silence']) : undefined,
  });

  if (flags.json) {
    console.log(JSON.stringify({
      file: input, layout, declaredBy, sourceOrder, analysis: result,
    }, null, 2));
    return 0;
  }
  console.log(`=== 声道核对报告：${basename(input)} ===`);
  console.log(formatLayout(layout).join('\n'));
  console.log('');
  console.log(formatAnalysis(result, sourceOrder).join('\n'));
  if (layout.status === 'UNKNOWN' || layout.status === 'MASK_MISMATCH') {
    console.log('');
    console.log('⚠ 该文件没有可信布局标签，以上位置列显示“未知”；导出前必须用 --order 或 --map 显式声明。');
  }
  return 0;
}

async function cmdExport(positional, flags) {
  const input = positional[0];
  const output = positional[1];
  if (!input || !output) throw new LayoutError('需要 input.wav 与 output.wav 两个参数');
  if (resolve(input) === resolve(output)) {
    throw new LayoutError('输出路径与源文件相同：本工具只写副本，禁止覆盖原文件');
  }
  await ensureNotExists(output, Boolean(flags.force));

  const wav = await readWav(input);
  const layout = interpretDeclaredLayout(wav.numChannels, wav.channelMask);
  const planFlags = {
    order: flags.order ? parseOrder(flags.order) : null,
    map: flags.map ? parseMap(flags.map) : null,
    target: flags.target,
  };
  const plan = buildRemapPlan(wav, layout, planFlags);
  let declaredBy;
  try {
    ({ declaredBy } = resolveSourceOrder(wav, layout, planFlags));
  } catch {
    // buildRemapPlan 已通过 --map 完成校验；map 模式下 resolveSourceOrder 不产生顺序，直接标注。
    declaredBy = 'map-flag';
  }

  const start = flags.start !== undefined ? parseLength(flags.start, wav.sampleRate).frames : 0;
  let frameCount = wav.numFrames - start;
  if (flags.duration !== undefined) {
    frameCount = parseLength(flags.duration, wav.sampleRate).frames;
  } else if (flags.frames !== undefined) {
    // --frames 直接给帧数：接受纯整数或 Nf 写法（如 100 或 100f）。
    const m = /^(\d+)f?$/.exec(String(flags.frames));
    if (!m) throw new LayoutError(`--frames 需要正整数帧，收到 "${flags.frames}"`);
    frameCount = Number(m[1]);
  }
  if (start + frameCount > wav.numFrames) {
    throw new LayoutError(
      `导出区间越界：起始 ${start} 帧 + 长度 ${frameCount} 帧 > 总帧数 ${wav.numFrames}`,
    );
  }

  const written = await exportRemap(wav, plan, output, { startFrame: start, frameCount });
  const sourceOrderForReport = planFlags.order
    ?? layout.order
    ?? labelsFromMap(planFlags.map ?? [], wav.numChannels);

  if (flags.json) {
    console.log(JSON.stringify({
      input, output, declaredBy, plan, startFrame: start, frameCount, written,
    }, null, 2));
    return 0;
  }
  console.log(`=== 导出：${basename(input)} → ${basename(output)} ===`);
  console.log(formatPlan(plan, sourceOrderForReport, declaredBy).join('\n'));
  console.log('');
  console.log(
    `写入 ${written.frames} 帧（源文件 ${wav.numFrames} 帧，` +
      `${frameCount === wav.numFrames ? '整轨导出' : `预听段 ${frameCount} 帧`}），` +
      `${FORMAT_INFO[formatKey(wav)].label} 采样格式与位深保持不变`,
  );
  return 0;
}

function formatKey(wav) {
  if (wav.formatTag === 3 && wav.bitsPerSample === 32) return 'f32';
  return { 8: 'u8', 16: 's16', 24: 's24', 32: 's32' }[wav.bitsPerSample];
}

async function cmdTone(positional, flags) {
  const output = positional[0];
  if (!output) throw new LayoutError('缺少 output.wav 参数');
  await ensureNotExists(output, Boolean(flags.force));
  const layoutName = flags.layout;
  let numChannels = flags.channels !== undefined ? Number(flags.channels) : null;
  let channelMask = null;
  if (layoutName) {
    const order = NAMED_LAYOUTS[layoutName];
    if (!order) throw new LayoutError(`未知命名布局 ${layoutName}`);
    if (numChannels !== null && numChannels !== order.length) {
      throw new LayoutError(`--channels ${numChannels} 与布局 ${layoutName}（${order.length} 声道）不符`);
    }
    numChannels = order.length;
    channelMask = maskOfOrder(order);
  }
  if (numChannels === null) throw new LayoutError('需要 --channels N 或 --layout <命名布局>');

  const sampleRate = Number(flags['sample-rate'] ?? 48000);
  const format = flags.format ?? 's16';
  if (!FORMAT_INFO[format]) throw new LayoutError(`未知 --format ${format}`);
  const secondsPerChannel = Number(flags.seconds ?? 1.0);

  const built = await writeToneFile(output, {
    numChannels,
    sampleRate,
    format,
    channelMask,
    secondsPerChannel,
  });

  if (flags.json) {
    console.log(JSON.stringify({ output, numChannels, sampleRate, format, channelMask, schedule: built.schedule }, null, 2));
    return 0;
  }
  console.log(`=== 测试音文件：${basename(output)} ===`);
  console.log(`${numChannels} 声道 / ${sampleRate} Hz / ${FORMAT_INFO[format].label}，每声道依次发声 ${secondsPerChannel}s`);
  if (layoutName) console.log(`布局：${layoutName}（掩码 0x${channelMask.toString(16).padStart(8, '0')}）`);
  else console.log('布局：未写掩码（无标签），声道身份完全靠下表人工辨认');
  console.log('');
  console.log('发声时间表（听到该扬声器发声时，即知它对应文件声道序号）：');
  for (const item of built.schedule) {
    const token = layoutName ? NAMED_LAYOUTS[layoutName][item.channelIndex] : '未知';
    console.log(
      `  声道[${item.channelIndex}] 位置 ${token.padEnd(4)} ` +
        `${item.startSec.toFixed(2)}–${item.endSec.toFixed(2)}s  ${item.frequencyHz} Hz`,
    );
  }
  return 0;
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(USAGE);
    return 0;
  }
  const { positional, flags } = parseArgs(rest);
  switch (command) {
    case 'analyze':
      return await cmdAnalyze(positional, flags);
    case 'export':
      return await cmdExport(positional, flags);
    case 'tone':
      return await cmdTone(positional, flags);
    default:
      console.error(`未知子命令 ${command}\n\n${USAGE}`);
      return 2;
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    if (err instanceof WavError || err instanceof LayoutError) {
      console.error(`错误：${err.message}`);
      process.exit(2);
    }
    console.error(err.stack ?? err.message);
    process.exit(1);
  });

// 供测试复用。
export { hashFile, parseArgs };

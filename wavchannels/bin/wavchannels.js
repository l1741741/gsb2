#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { parseWavHeader } from '../src/wav.js';
import { buildPlan } from '../src/plan.js';
import { measureChannels, polarityHints } from '../src/analysis.js';
import { decodeChannels } from '../src/wavwriter.js';
import { exportReorderCopy, verifyExportBytes } from '../src/export.js';
import { buildPrelisten, buildChannelProbeWav } from '../src/prelisten.js';
import { renderInspection, renderPlan, renderExportSummary } from '../src/report.js';

const USAGE = `用法:
  wavchannels inspect <输入.wav> [--mapping "0:FL,1:FR,..."] [--json] [--no-hints]
  wavchannels plan    <输入.wav> [--mapping "..."] [--json]
  wavchannels export  <输入.wav> --out <输出.wav> [--mapping "..."] [--force-md5 AAAA] [--overwrite]
  wavchannels prelisten <输入.wav> --out <预听.wav> [--mapping "..."] [--start 秒] [--duration 秒] [--no-tones] [--overwrite]
  wavchannels probe   --out <测试音.wav> [--layout FL,FR,FC,LFE,BL,BR] [--channels 6] [--sample-rate 48000] [--overwrite]

说明:
  - inspect 只读，报告峰值/电平/静音区段/相关线索；不会写任何文件。
  - 布局未知且未提供 --mapping 时，export / prelisten 拒绝执行。
  - --force-md5 的值是操作者看到的源文件 MD5；不匹配时拒绝写入，避免拿错文件。
  - export 保持采样帧数与采样格式（位深/编码/采样率），写完后逐字节自检。
  - 输出文件已存在时默认拒绝覆盖；确认覆盖请加 --overwrite。

映射写法:
  "FL,FR,FC,LFE,BL,BR"     按文件内声道顺序，每声道给出实际声道名
  "0:FL,1:FR,2:FC,..."     显式给出文件声道序号（用于防止串行）
  "FL->FR,..."             同时记录文件声明与实际核对结果
  已知标签: FL FR FC LFE BL BR FLC FRC BC SL SR TC TFL TFC TFR TBL TBC TBR
`;

function fail(message, code = 1) {
  process.stderr.write(`错误: ${message}\n`);
  process.exit(code);
}

function readWav(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (error) {
    fail(`无法读取 ${file}: ${error.message}`);
  }
  try {
    return { buffer, header: parseWavHeader(buffer) };
  } catch (error) {
    fail(`${file} 不是可解析的 WAV: ${error.message}`);
  }
  return null;
}

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function writeOut(file, buffer, { overwrite = false } = {}) {
  const resolved = path.resolve(file);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (!overwrite && fs.existsSync(resolved)) {
    fail(`${file} 已存在；默认不覆盖已有文件，确认要覆盖请加 --overwrite`);
  }
  // Write to a sibling temp file and rename, so a failed write cannot leave
  // a half-written artefact that looks like a valid copy.
  const temp = `${resolved}.partial-${process.pid}`;
  try {
    fs.writeFileSync(temp, buffer, { flag: 'wx' });
    fs.renameSync(temp, resolved);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

function analysisOptions(values) {
  const options = {};
  if (values['silence-dbfs'] !== undefined) options.silenceDbfs = Number(values['silence-dbfs']);
  if (values['silence-min'] !== undefined) options.silenceMinSeconds = Number(values['silence-min']);
  for (const [key, value] of Object.entries(options)) {
    if (!Number.isFinite(value)) fail(`--${key} 需要数值`);
  }
  return options;
}

function mappingFrom(values) {
  if (values.mapping === undefined) return null;
  if (values.mapping.trim() === '') fail('--mapping 不能为空；未知布局必须显式给出每个声道的映射');
  return values.mapping;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        mapping: { type: 'string' },
        json: { type: 'boolean', default: false },
        'no-hints': { type: 'boolean', default: false },
        out: { type: 'string' },
        'force-md5': { type: 'string' },
        start: { type: 'string' },
        duration: { type: 'string' },
        'no-tones': { type: 'boolean', default: false },
        layout: { type: 'string' },
        channels: { type: 'string' },
        'sample-rate': { type: 'string' },
        'bits-per-sample': { type: 'string' },
        'silence-dbfs': { type: 'string' },
        'silence-min': { type: 'string' },
        overwrite: { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    fail(`${error.message}\n\n${USAGE}`, 2);
  }
  const { values, positionals } = parsed;

  switch (command) {
    case 'inspect': return inspectCommand(positionals[0], values);
    case 'plan': return planCommand(positionals[0], values);
    case 'export': return exportCommand(positionals[0], values);
    case 'prelisten': return prelistenCommand(positionals[0], values);
    case 'probe': return probeCommand(values);
    default:
      fail(`未知命令: ${command}\n\n${USAGE}`, 2);
      return 2;
  }
}

function planCommand(file, values) {
  if (!file) fail('plan 需要一个 WAV 文件路径');
  const { header } = readWav(file);
  const plan = buildPlan({ header, mappingText: mappingFrom(values) });
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ file, plan: jsonPlan(plan), header: summarizeHeader(header) }, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderPlan(plan, header)}\n`);
  }
  return plan.exportable ? 0 : 2;
}

function inspectCommand(file, values) {
  if (!file) fail('inspect 需要一个 WAV 文件路径');
  const { buffer, header } = readWav(file);
  const plan = buildPlan({ header, mappingText: mappingFrom(values) });
  const decoded = decodeChannels(buffer, header, {});
  const analysis = measureChannels(decoded.channels, header.format.sampleRate, analysisOptions(values));
  const hints = values['no-hints'] ? null : polarityHints(decoded.channels, header.format.sampleRate);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({
      file,
      header: summarizeHeader(header),
      plan: jsonPlan(plan),
      analysis: jsonAnalysis(analysis),
      hints: hints ? jsonHints(hints, plan) : null,
    }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${renderInspection({ file, header, plan, analysis, hints })}\n`);
  return 0;
}

function exportCommand(file, values) {
  if (!file) fail('export 需要一个 WAV 文件路径');
  if (!values.out) fail('export 需要 --out <输出.wav>');
  const { buffer, header } = readWav(file);
  const plan = buildPlan({ header, mappingText: mappingFrom(values) });
  if (!plan.exportable) {
    process.stderr.write(`${renderPlan(plan, header)}\n\n`);
    fail('拒绝写回：布局未知、映射无效或 source 被截断。请先在 inspect 中核对并用 --mapping 显式声明。');
  }
  if (values.out && path.resolve(values.out) === path.resolve(file)) {
    fail('输出路径与输入路径相同；请导出副本，不要覆盖源文件');
  }

  const sourceMd5 = md5(buffer);
  if (values['force-md5'] !== undefined && values['force-md5'].toLowerCase() !== sourceMd5) {
    fail(`源文件 MD5 不匹配：--force-md5 为 ${values['force-md5']}，实际为 ${sourceMd5}。可能拿错了文件，未写入任何内容。`);
  }

  const result = exportReorderCopy(buffer, header, plan.mapping);
  writeOut(values.out, result.buffer, { overwrite: values.overwrite });

  // Self-check the bytes actually on disk, not only the in-memory buffer.
  const written = fs.readFileSync(path.resolve(values.out));
  const writtenHeader = parseWavHeader(written);
  const problems = verifyExportBytes(buffer, header, written, writtenHeader, plan.mapping);
  const unchanged = md5(buffer) === sourceMd5;
  process.stdout.write(`${renderExportSummary({
    file,
    out: values.out,
    result,
    sourceMd5,
    outputMd5: md5(written),
    problems,
    sourceUnchanged: unchanged,
    declaredDifferences: plan.declaredDifferences,
  })}\n`);
  if (!unchanged) fail('源文件在导出过程中发生了变化（MD5 不同），输出不可信');
  if (problems.length) fail(`导出后自检失败，输出不可信:\n  ${problems.join('\n  ')}`);
  return 0;
}

function prelistenCommand(file, values) {
  if (!file) fail('prelisten 需要一个 WAV 文件路径');
  if (!values.out) fail('prelisten 需要 --out <预听.wav>');
  const { buffer, header } = readWav(file);
  const plan = buildPlan({ header, mappingText: mappingFrom(values) });
  if (!plan.exportable && plan.mapping === null) {
    process.stderr.write(`${renderPlan(plan, header)}\n\n`);
    fail('拒绝生成预听段：布局未知或映射无效。请先用 --mapping 显式声明。');
  }
  const startSeconds = values.start === undefined ? 0 : Number(values.start);
  const durationSeconds = values.duration === undefined ? 8 : Number(values.duration);
  if (!Number.isFinite(startSeconds) || startSeconds < 0) fail('--start 必须是非负秒数');
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) fail('--duration 必须是正秒数');
  const bitsPerSample = values['bits-per-sample'] === undefined
    ? undefined
    : Number(values['bits-per-sample']);
  if (bitsPerSample !== undefined && ![8, 16, 24, 32].includes(bitsPerSample)) {
    fail('--bits-per-sample 只能是 8/16/24/32 (PCM)');
  }
  const result = buildPrelisten(buffer, header, plan.mapping, {
    startSeconds,
    durationSeconds,
    bitsPerSample,
    tones: !values['no-tones'],
  });
  writeOut(values.out, result.buffer, { overwrite: values.overwrite });
  const lines = [
    `预听段已写入: ${values.out}`,
    `布局: ${result.layout.join(',')}（按核对后的映射顺序）`,
    `区间: ${result.startSeconds.toFixed(3)}s – ${result.endSeconds.toFixed(3)}s（源帧 ${result.startFrame}–${result.endFrame}）`,
    `输出帧数: ${result.frames}（测试音头 ${result.headFrames} 帧 + 节目 ${result.contentFrames} 帧），${result.bitsPerSample}-bit PCM ${result.sampleRate} Hz`,
  ];
  if (result.headFrames) {
    lines.push('测试音头（逐声道依次播放；序号 = 响铃次数 + 1，音高随序号升高）:');
    for (const tone of result.tones) {
      lines.push(`  声道 ${tone.index} (${tone.label}): ${tone.beeps} 声, ${tone.pitchHz} Hz, 从 ${tone.startSeconds.toFixed(3)}s 开始`);
    }
    lines.push(`  节目音频从 ${(result.headFrames / result.sampleRate).toFixed(3)}s 开始`);
  }
  lines.push('注意: 预听段是临时素材，不是放映母版；母版请用 export。');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function probeCommand(values) {
  if (!values.out) fail('probe 需要 --out <测试音.wav>');
  let layout;
  if (values.layout !== undefined) {
    layout = values.layout.split(',').map((label) => label.trim()).filter(Boolean);
  } else {
    const count = values.channels === undefined ? 6 : Number(values.channels);
    if (!Number.isInteger(count) || count <= 0) fail('--channels 必须是正整数');
    const defaultSix = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];
    layout = defaultSix.slice(0, count);
    if (count > defaultSix.length) fail('超过 6 声道时请用 --layout 明确给出布局');
  }
  const sampleRate = values['sample-rate'] === undefined ? 48000 : Number(values['sample-rate']);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) fail('--sample-rate 必须是正数');
  const bitsPerSample = values['bits-per-sample'] === undefined ? 16 : Number(values['bits-per-sample']);
  if (![8, 16, 24, 32].includes(bitsPerSample)) fail('--bits-per-sample 只能是 8/16/24/32 (PCM)');
  const result = buildChannelProbeWav({ sampleRate, bitsPerSample, layout });
  writeOut(values.out, result.buffer, { overwrite: values.overwrite });
  const lines = [
    `测试音已写入: ${values.out}`,
    `布局: ${result.layout.join(',')}，${result.bitsPerSample}-bit PCM ${result.sampleRate} Hz，${result.frames} 帧`,
    '逐声道依次播放；每声道序号 = 响铃次数 + 1：',
  ];
  for (const tone of result.tones) {
    lines.push(`  声道 ${tone.index} (${tone.label}): ${tone.beeps} 声, ${tone.pitchHz} Hz, 从 ${tone.startSeconds.toFixed(3)}s 开始`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function summarizeHeader(header) {
  return {
    format: {
      encoding: header.format.encodingName,
      bitsPerSample: header.format.bitsPerSample,
      validBits: header.format.validBits,
      channels: header.format.channels,
      sampleRate: header.format.sampleRate,
      blockAlign: header.format.blockAlign,
      channelMask: header.format.channelMask,
      layout: header.format.layout,
      layoutSource: header.format.layoutSource,
    },
    frames: header.frames,
    durationSeconds: header.frames / header.format.sampleRate,
    byteLength: header.byteLength,
    chunks: header.chunks,
    warnings: header.warnings,
    dataTruncated: header.data.truncated,
  };
}

function jsonPlan(plan) {
  return {
    layoutStatus: plan.layoutStatus,
    declaredLayout: plan.declaredLayout,
    layout: plan.layout,
    layoutReason: plan.layoutReason,
    mapping: plan.mapping,
    mappingError: plan.mappingError,
    exportable: plan.exportable,
    blockers: plan.blockers,
    declaredDifferences: plan.declaredDifferences,
  };
}

function jsonAnalysis(analysis) {
  return {
    sampleRate: analysis.sampleRate,
    frames: analysis.frames,
    settings: analysis.settings,
    channels: analysis.channels.map(({ windowPeaks, ...rest }) => rest),
  };
}

function jsonHints(hints, plan) {
  const labels = plan.mapping
    ? plan.mapping.map((entry) => entry.target)
    : Array.from({ length: hints.matrix.length }, (_, index) => `#${index}`);
  return {
    hintOnly: hints.hintOnly,
    hintNote: hints.hintNote,
    labels,
    matrix: hints.matrix,
    pairs: hints.pairs.map((pair) => ({ ...pair, aLabel: labels[pair.a], bLabel: labels[pair.b] })),
    polarity: (hints.polarity ?? []).map((pair) => ({ ...pair, aLabel: labels[pair.a], bLabel: labels[pair.b] })),
  };
}

process.exitCode = main(process.argv.slice(2));

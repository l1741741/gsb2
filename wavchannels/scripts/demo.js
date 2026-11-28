#!/usr/bin/env node
/**
 * End-to-end demo on synthetic six-channel material.
 *
 * Produces, under ./out (gitignored):
 *   unlabeled-6ch.wav   six channels, no layout tag
 *   labeled-6ch.wav     same material, WAVE_FORMAT_EXTENSIBLE mask 0x3f
 *   reordered.wav       verified reorder copy (FL/FR exchanged)
 *   prelisten.wav       3 s prelisten with per-channel identification tones
 *   probe.wav           channel-number probe
 * Then prints the checks the operator should see.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseWavHeader } from '../src/wav.js';
import { decodeChannels } from '../src/wavwriter.js';
import { measureChannels, polarityHints } from '../src/analysis.js';
import { buildPlan } from '../src/plan.js';
import { exportReorderCopy, verifyExportBytes } from '../src/export.js';
import { buildPrelisten, buildChannelProbeWav } from '../src/prelisten.js';
import { renderInspection } from '../src/report.js';
import { syntheticSixChannel } from '../tests/helpers/synthetic.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, '..', 'out');
const SIX = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];

function md5(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  // The demo owns this directory's sample files; remove its own previous
  // outputs so it is repeatable.  Nothing outside OUT is touched.
  for (const name of ['unlabeled-6ch.wav', 'labeled-6ch.wav', 'reordered.wav', 'prelisten.wav', 'probe.wav']) {
    fs.rmSync(path.join(OUT, name), { force: true });
  }

  const unlabeled = syntheticSixChannel({ frames: 96000, sampleRate: 48000 });
  const unlabeledPath = path.join(OUT, 'unlabeled-6ch.wav');
  fs.writeFileSync(unlabeledPath, unlabeled.buffer);

  const labeled = syntheticSixChannel({ frames: 96000, sampleRate: 48000, layout: SIX, mask: 0x3f });
  const labeledPath = path.join(OUT, 'labeled-6ch.wav');
  fs.writeFileSync(labeledPath, labeled.buffer);

  console.log('== 1. 无布局标签的文件: 未知布局，拒绝按默认顺序处理');
  const unlabeledHeader = parseWavHeader(unlabeled.buffer);
  const plan = buildPlan({ header: unlabeledHeader });
  console.log(`   layoutStatus=${plan.layoutStatus} exportable=${plan.exportable}`);
  console.log(`   ${plan.blockers.join('\n   ')}`);

  console.log('\n== 2. 峰值/电平/静音与反相线索（线索只提示，不参与映射）');
  const decoded = decodeChannels(unlabeled.buffer, unlabeledHeader);
  const analysis = measureChannels(decoded.channels, unlabeledHeader.format.sampleRate);
  const hints = polarityHints(decoded.channels, unlabeledHeader.format.sampleRate);
  const report = renderInspection({
    file: unlabeledPath,
    header: unlabeledHeader,
    plan,
    analysis,
    hints,
  });
  console.log(report);

  console.log('\n== 3. 交换 FL/FR 后导出副本');
  const beforeMd5 = md5(unlabeled.buffer);
  const swapped = buildPlan({
    header: unlabeledHeader,
    mappingText: '0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR',
  });
  const reordered = exportReorderCopy(unlabeled.buffer, unlabeledHeader, swapped.mapping);
  const reorderedPath = path.join(OUT, 'reordered.wav');
  fs.writeFileSync(reorderedPath, reordered.buffer);
  const written = parseWavHeader(fs.readFileSync(reorderedPath));
  const problems = verifyExportBytes(
    unlabeled.buffer,
    unlabeledHeader,
    fs.readFileSync(reorderedPath),
    written,
    swapped.mapping,
  );
  console.log(`   输出布局: ${written.format.layout.join(',')}  帧数: ${written.frames}  位深: ${written.format.bitsPerSample}`);
  console.log(`   自检: ${problems.length ? `失败 (${problems.join('; ')})` : '通过'}`);
  console.log(`   源文件未改动: ${md5(unlabeled.buffer) === beforeMd5 ? '是' : '否'}`);

  console.log('\n== 4. 预听段（每声道序号用测试音辨认，逐声道依次播放）');
  const prelisten = buildPrelisten(unlabeled.buffer, unlabeledHeader, swapped.mapping, {
    durationSeconds: 3,
  });
  const prelistenPath = path.join(OUT, 'prelisten.wav');
  fs.writeFileSync(prelistenPath, prelisten.buffer);
  for (const tone of prelisten.tones) {
    console.log(`   声道 ${tone.index} (${tone.label}): ${tone.beeps} 声, ${tone.pitchHz} Hz, 从 ${tone.startSeconds.toFixed(3)}s 开始`);
  }
  console.log(`   节目从 ${(prelisten.headFrames / prelisten.sampleRate).toFixed(3)}s 开始，${prelisten.bitsPerSample}-bit PCM`);

  console.log('\n== 5. 通道序号测试音');
  const probe = buildChannelProbeWav({ sampleRate: 48000, layout: SIX });
  const probePath = path.join(OUT, 'probe.wav');
  fs.writeFileSync(probePath, probe.buffer);
  console.log(`   ${probePath} (${probe.frames} 帧)`);

  console.log(`\n产物目录: ${OUT}`);
}

main();

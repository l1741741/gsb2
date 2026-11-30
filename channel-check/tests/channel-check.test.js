// 端到端与单元测试：全部使用合成多声道 WAV，不依赖外部素材或第三方包。
// 覆盖：交换声道、反相提示、静音声道不被当成 LFE、映射错误（重复/漏/越界）、
// 预听短段、测试音、掩码识别，以及“原文件逐字节不变”。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Buffer } from 'node:buffer';
import {
  readWav,
  writeWav,
  decodeSample,
  encodeSample,
  FORMAT_INFO,
  WAVE_FORMAT_IEEE_FLOAT,
  WAVE_FORMAT_PCM,
  WavError,
} from '../src/wav.js';
import {
  interpretDeclaredLayout,
  parseOrder,
  parseMap,
  buildRemapPlan,
  maskOfOrder,
  orderFromMask,
  NAMED_LAYOUTS,
  LayoutError,
} from '../src/layouts.js';
import { analyze } from '../src/analysis.js';
import { remapData, exportRemap, buildToneData } from '../src/remap.js';
import { hashFile } from '../src/cli.js';

const pexec = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'src', 'cli.js');

let workDir;

test.before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'channel-check-'));
});

test.after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// ---- 合成文件辅助 ----

const SAMPLE_RATE = 48000;
const FREQ = [200, 250, 300, 350, 400, 450];

// 每声道不同频率/幅度的正弦，值由 (帧, 声道) 决定，便于逐采样核对去向。
function sampleAt(frame, ch, { invert = false, silence = new Set() } = {}) {
  if (silence.has(ch)) return 0;
  const amp = 0.2 + 0.1 * ch;
  const v = amp * Math.sin((2 * Math.PI * FREQ[ch] * frame) / SAMPLE_RATE);
  return invert ? -v : v;
}

async function makeSyntheticWav(name, {
  numChannels = 6,
  frames = 24000,
  format = 's16',
  channelMask = null,
  invertChannels = new Set(),
  silence = new Set(),
  swap = null, // [a,b]：生成时先交换这两个声道的内容
}) {
  const info = FORMAT_INFO[format];
  const bps = info.bitsPerSample / 8;
  const data = Buffer.alloc(frames * numChannels * bps);
  for (let f = 0; f < frames; f += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      let sourceCh = ch;
      if (swap && (ch === swap[0] || ch === swap[1])) {
        sourceCh = ch === swap[0] ? swap[1] : swap[0];
      }
      const value = sampleAt(f, sourceCh, { invert: invertChannels.has(sourceCh), silence });
      encodeSample(value, format).copy(data, (f * numChannels + ch) * bps);
    }
  }
  const path = join(workDir, name);
  await writeWav(path, {
    data,
    numChannels,
    sampleRate: SAMPLE_RATE,
    bitsPerSample: info.bitsPerSample,
    formatTag: info.code,
    channelMask,
  });
  return path;
}

async function cli(...args) {
  return pexec(process.execPath, [CLI, ...args]);
}

// ---- 1. 布局标签识别 ----

test('带 5.1 掩码的文件识别为命名布局，无标签文件标记 UNKNOWN 且不猜测', async () => {
  const mask = maskOfOrder(NAMED_LAYOUTS['5.1']);
  const labeled = await makeSyntheticWav('labeled.wav', { channelMask: mask });
  const unlabeled = await makeSyntheticWav('unlabeled.wav', { channelMask: null });

  const wavL = await readWav(labeled);
  const layoutL = interpretDeclaredLayout(wavL.numChannels, wavL.channelMask);
  assert.equal(layoutL.status, 'NAMED');
  assert.equal(layoutL.namedLayout, '5.1');
  assert.deepEqual(layoutL.order, ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);

  const wavU = await readWav(unlabeled);
  const layoutU = interpretDeclaredLayout(wavU.numChannels, wavU.channelMask);
  assert.equal(layoutU.status, 'UNKNOWN');
  assert.equal(layoutU.order, null);
  // 无标签文件导出必须被拒绝。
  assert.throws(
    () => buildRemapPlan(wavU, layoutU, { order: null, map: null, target: '5.1' }),
    /不能猜测/,
  );
});

test('掩码声道数与文件不符时标记 MASK_MISMATCH', async () => {
  const stereoMask = maskOfOrder(['FL', 'FR']);
  const path = await makeSyntheticWav('mismatch.wav', { channelMask: stereoMask });
  const wav = await readWav(path);
  const layout = interpretDeclaredLayout(wav.numChannels, wav.channelMask);
  assert.equal(layout.status, 'MASK_MISMATCH');
  assert.equal(layout.order, null);
});

test('orderFromMask 处理未定义高位', () => {
  const { order, unknownBits } = orderFromMask(0x1 | (1 << 30));
  assert.deepEqual(order, ['FL', 'BIT30']);
  assert.deepEqual(unknownBits, ['BIT30']);
});

// ---- 2. 交换声道与重排正确性 ----

test('无标签交换样例：--order 声明后重排恢复标准 5.1 顺序，逐采样正确', async () => {
  // 文件物理声道 0/1 内容被交换，且没有任何布局标签。
  const path = await makeSyntheticWav('swapped.wav', { swap: [0, 1], channelMask: null });
  const wav = await readWav(path);
  // 用户核对后声明：文件 [0] 实际是 FR，[1] 实际是 FL，其余按标准序。
  const order = parseOrder('FR,FL,FC,LFE,BL,BR');
  const plan = buildRemapPlan(wav, interpretDeclaredLayout(6, null), {
    order,
    map: null,
    target: '5.1',
  });
  assert.deepEqual(plan.assignment.map((a) => a.sourceIndex), [1, 0, 2, 3, 4, 5]);

  const outPath = join(workDir, 'swapped-fixed.wav');
  const written = await exportRemap(wav, plan, outPath);
  assert.equal(written.frames, wav.numFrames);
  assert.equal(written.bitsPerSample, 16);

  const fixed = await readWav(outPath);
  assert.equal(fixed.numFrames, wav.numFrames);
  assert.equal(fixed.bitsPerSample, 16);
  assert.equal(fixed.channelMask, maskOfOrder(NAMED_LAYOUTS['5.1']));
  // 输出第 0 声道（FL）的每个采样必须等于“逻辑 FL”的期望值。
  for (const f of [0, 1, 100, 9999, 23999]) {
    const got = decodeSample(fixed.data, (f * 6) * 2, 16, WAVE_FORMAT_PCM);
    const want = sampleAt(f, 0);
    assert.ok(Math.abs(got - want) < 1e-4, `帧 ${f} FL 采样不符`);
  }
});

test('export 子命令对无标签文件缺少声明时退出码 2', async () => {
  const path = await makeSyntheticWav('no-decl.wav', { channelMask: null });
  const out = join(workDir, 'should-not-exist.wav');
  await assert.rejects(
    cli('export', path, out, '--target', '5.1'),
    (err) => err.code === 2 && /不能猜测/.test(err.stderr),
  );
});

// ---- 3. 反相提示 ----

test('反相声道在相关系数中给出强负相关提示，正常对为强正相关', async () => {
  // 让 BL/BR 同频反相：生成时两个声道都取源 4 的内容，5 反相。
  const frames = 12000;
  const info = FORMAT_INFO.s16;
  const data = Buffer.alloc(frames * 6 * 2);
  for (let f = 0; f < frames; f += 1) {
    const base = 0.5 * Math.sin((2 * Math.PI * 440 * f) / SAMPLE_RATE);
    const values = [0.3 * base, 0.3 * base, 0, 0, base, -base];
    for (let ch = 0; ch < 6; ch += 1) {
      encodeSample(values[ch], 's16').copy(data, (f * 6 + ch) * 2);
    }
  }
  const path = join(workDir, 'polarity.wav');
  await writeWav(path, {
    data, numChannels: 6, sampleRate: SAMPLE_RATE,
    bitsPerSample: 16, formatTag: WAVE_FORMAT_PCM, channelMask: null,
  });
  const result = analyze(await readWav(path));
  const pair = result.correlations.find((c) => c.a === 4 && c.b === 5);
  assert.ok(pair.r <= -0.99, `反相对 r=${pair.r} 应接近 -1`);
  assert.match(pair.hint, /反相/);
  const positive = result.correlations.find((c) => c.a === 0 && c.b === 1);
  assert.ok(positive.r >= 0.99);
  assert.match(positive.hint, /强正相关|线索/);
});

test('无能量声道的相关系数为 null 而不是乱猜', async () => {
  const path = await makeSyntheticWav('silent-lfe.wav', { silence: new Set([3]) });
  const result = analyze(await readWav(path));
  const withSilent = result.correlations.filter((c) => c.a === 3 || c.b === 3);
  assert.ok(withSilent.every((c) => c.r === null));
  assert.ok(result.channels[3].fullySilent);
});

// ---- 4. 静音声道不会被自动认定为低音 ----

test('静音声道只报告静音与电平，布局身份保持未知', async () => {
  const path = await makeSyntheticWav('silent-unlabeled.wav', {
    silence: new Set([2]), channelMask: null,
  });
  const wav = await readWav(path);
  const layout = interpretDeclaredLayout(6, wav.channelMask);
  assert.equal(layout.status, 'UNKNOWN');
  const result = analyze(wav);
  assert.equal(result.channels[2].peak, 0);
  assert.equal(result.channels[2].peakDb, -Infinity);
  // 分析结果里没有任何字段把声道 2 称为 LFE。
  assert.doesNotMatch(JSON.stringify(result), /LFE/);

  const { stdout } = await cli('analyze', path);
  assert.match(stdout, /全轨静音/);
  assert.match(stdout, /不能据此认定它是 LFE/);
});

test('长静音区段被定位（中段静音）', async () => {
  const frames = SAMPLE_RATE; // 1s
  const info = FORMAT_INFO.s16;
  const data = Buffer.alloc(frames * 2 * 2);
  for (let f = 0; f < frames; f += 1) {
    // 留 500 帧保护带，避免窗口边缘的小振幅 sin 被 16-bit 量化为 0。
    const v = f >= 10500 && f < 39500 ? 0 : 0.5 * Math.sin((2 * Math.PI * 300 * f) / SAMPLE_RATE);
    for (let ch = 0; ch < 2; ch += 1) {
      encodeSample(v, 's16').copy(data, (f * 2 + ch) * 2);
    }
  }
  const path = join(workDir, 'mid-silence.wav');
  await writeWav(path, {
    data, numChannels: 2, sampleRate: SAMPLE_RATE,
    bitsPerSample: 16, formatTag: WAVE_FORMAT_PCM, channelMask: null,
  });
  const result = analyze(await readWav(path), { minSilenceSec: 0.3 });
  const run = result.channels[0].silenceRuns[0];
  assert.ok(run);
  assert.equal(run.startFrame, 10500);
  // endFrame 为排他边界：静音区间是 [10500, 39500)。
  assert.equal(run.endFrame, 39500);
  assert.equal(run.durationSec, (39500 - 10500) / SAMPLE_RATE);
});

// ---- 5. 映射错误：越界 / 重复 / 漏声道 ----

test('--map 越界、重复、漏声道分别给出明确报错', async () => {
  const wav = await readWav(await makeSyntheticWav('err.wav', { channelMask: null }));
  const layout = interpretDeclaredLayout(6, wav.channelMask ?? null);
  // 注意此文件无掩码
  assert.equal(layout.status, 'UNKNOWN');

  assert.throws(
    () => buildRemapPlan(wav, layout, { map: parseMap('6=FL'), target: '5.1' }),
    /越界/,
  );
  assert.throws(
    () => buildRemapPlan(wav, layout, {
      map: parseMap('0=FL,1=FL,2=FC,3=LFE,4=BL,5=BR'), target: '5.1',
    }),
    /重复/,
  );
  assert.throws(
    () => buildRemapPlan(wav, layout, {
      map: parseMap('0=FL,1=FR,2=FC,4=BL,5=BR'), target: '5.1', // 漏 LFE
    }),
    /漏声道/,
  );
});

test('--order 与文件声道数不符被拒绝', () => {
  const order = parseOrder('FL,FR'); // 合法解析，只含两个位置
  assert.deepEqual(order, ['FL', 'FR']);
  assert.throws(
    () => buildRemapPlan(
      { numChannels: 6 },
      interpretDeclaredLayout(6, null),
      { order, map: null, target: 'stereo' },
    ),
    /目标布局 stereo 有 2 个声道，与文件 6 个声道不符/,
  );
  assert.throws(
    () => buildRemapPlan(
      { numChannels: 6 },
      interpretDeclaredLayout(6, null),
      { order, map: null, target: '5.1' },
    ),
    /--order 声明 2 个声道，但文件有 6 个/,
  );
});

// ---- 6. 原文件不变（哈希）与格式保留 ----

test('整轨导出前后源文件 sha256 不变，且各采样格式逐字节保留', async (t) => {
  for (const format of ['u8', 's16', 's24', 's32', 'f32']) {
    await t.test(format, async () => {
      const path = await makeSyntheticWav(`roundtrip-${format}.wav`, { format });
      const before = await hashFile(path);
      const wav = await readWav(path);
      const order = NAMED_LAYOUTS['5.1'];
      const plan = buildRemapPlan(
        wav,
        interpretDeclaredLayout(6, wav.channelMask),
        { order, map: null, target: '5.1' },
      );
      const out = join(workDir, `roundtrip-out-${format}.wav`);
      await exportRemap(wav, plan, out);
      const after = await hashFile(path);
      assert.equal(after, before, '源文件哈希必须不变');

      const outWav = await readWav(out);
      assert.equal(outWav.numFrames, wav.numFrames);
      assert.equal(outWav.bitsPerSample, FORMAT_INFO[format].bitsPerSample);
      assert.equal(outWav.formatTag, FORMAT_INFO[format].code);
      // 恒等映射：data 区逐字节一致。
      assert.ok(outWav.data.equals(wav.data), '恒等重排的 data 应逐字节相同');
    });
  }
});

test('CLI 拒绝输出覆盖源文件', async () => {
  const path = await makeSyntheticWav('self.wav', {
    channelMask: maskOfOrder(NAMED_LAYOUTS['5.1']),
  });
  await assert.rejects(
    cli('export', path, path),
    (err) => err.code === 2 && /禁止覆盖原文件/.test(err.stderr),
  );
});

test('已存在的输出默认拒绝覆盖，--force 放行', async () => {
  const path = await makeSyntheticWav('exist-src.wav', {
    channelMask: maskOfOrder(NAMED_LAYOUTS['5.1']),
  });
  const out = join(workDir, 'exist-out.wav');
  await cli('tone', out, '--channels', '6'); // 先占用输出路径
  await assert.rejects(
    cli('export', path, out),
    (err) => err.code === 2 && /输出文件已存在/.test(err.stderr),
  );
  const { stdout } = await cli('export', path, out, '--force');
  assert.match(stdout, /整轨导出/);
});

test('CLI 全链路：无标签交换文件 --order 导出后物理声道归位，且源文件哈希不变', async () => {
  const path = await makeSyntheticWav('cli-swap.wav', { swap: [0, 1], channelMask: null });
  const hashBefore = await hashFile(path);
  const out = join(workDir, 'cli-swap-fixed.wav');
  const { stdout } = await cli(
    'export', path, out,
    '--order', 'FR,FL,FC,LFE,BL,BR', '--target', '5.1',
  );
  assert.match(stdout, /输出\[0\] FL\s+← 源\[1\]/);
  assert.equal(await hashFile(path), hashBefore);

  const wav = await readWav(path);
  const fixed = await readWav(out);
  assert.equal(fixed.numFrames, wav.numFrames);
  // 输出 FL（ch0）应等于源 ch1 的原始字节，输出 FR（ch1）等于源 ch0。
  const bps = wav.bytesPerSample;
  for (const f of [0, 7, 1234, wav.numFrames - 1]) {
    assert.ok(
      fixed.data.subarray((f * 6) * bps, (f * 6 + 1) * bps)
        .equals(wav.data.subarray((f * 6 + 1) * bps, (f * 6 + 2) * bps)),
    );
    assert.ok(
      fixed.data.subarray((f * 6 + 1) * bps, (f * 6 + 2) * bps)
        .equals(wav.data.subarray((f * 6) * bps, (f * 6 + 1) * bps)),
    );
  }
});

// ---- 7. 预听短段 ----

test('--duration 只导出短预听段，帧数精确且内容对应源区间', async () => {
  const path = await makeSyntheticWav('preview-src.wav', {
    channelMask: maskOfOrder(NAMED_LAYOUTS['5.1']),
  });
  const wav = await readWav(path);
  const out = join(workDir, 'preview-seg.wav');
  const start = 4800; // 0.1s
  const duration = 2400; // 0.05s
  await cli('export', path, out, '--start', '0.1', '--duration', '0.05');
  const seg = await readWav(out);
  assert.equal(seg.numFrames, duration);
  const expected = remapData(
    wav,
    buildRemapPlan(wav, interpretDeclaredLayout(6, wav.channelMask), { target: '5.1' }).assignment,
    { startFrame: start, frameCount: duration },
  );
  assert.ok(seg.data.equals(expected));
});

test('--frames 与 Nf 长度语法等价', async () => {
  const path = await makeSyntheticWav('preview-src2.wav', {
    channelMask: maskOfOrder(NAMED_LAYOUTS['5.1']),
  });
  const out1 = join(workDir, 'seg1.wav');
  const out2 = join(workDir, 'seg2.wav');
  await cli('export', path, out1, '--frames', '100f');
  await cli('export', path, out2, '--duration', '100f');
  const a = await readFile(out1);
  const b = await readFile(out2);
  assert.ok(a.equals(b));
});

// ---- 8. 内置测试音 ----

test('tone 生成每声道可辨认的独立测试音，其余声道在该时段为零', async () => {
  const out = join(workDir, 'tone.wav');
  const { stdout } = await cli('tone', out, '--channels', '6', '--layout', '5.1', '--seconds', '0.5');
  const wav = await readWav(out);
  assert.equal(wav.numChannels, 6);
  assert.equal(wav.channelMask, maskOfOrder(NAMED_LAYOUTS['5.1']));
  assert.equal(wav.numFrames, Math.round(0.5 * SAMPLE_RATE) * 6);
  assert.match(stdout, /声道\[3\] 位置 LFE/);

  const perChannel = Math.round(0.5 * SAMPLE_RATE);
  // 声道 2 发声窗口的前 1/4 处（远离淡入淡出）：声道 2 有能量，其它声道严格为 0。
  const f = 2 * perChannel + Math.floor(perChannel / 4);
  for (let ch = 0; ch < 6; ch += 1) {
    const v = decodeSample(wav.data, (f * 6 + ch) * 2, 16, WAVE_FORMAT_PCM);
    if (ch === 2) assert.ok(Math.abs(v) > 0.1);
    else assert.equal(v, 0);
  }
});

test('tone 无 --layout 时不写掩码（保持未知标签纪律）', async () => {
  const out = join(workDir, 'tone-nomask.wav');
  await cli('tone', out, '--channels', '6');
  const wav = await readWav(out);
  assert.equal(wav.channelMask, null);
});

test('buildToneData 支持 float32 与多格式', () => {
  const built = buildToneData({ numChannels: 6, sampleRate: 48000, format: 'f32' });
  assert.equal(built.formatTag, WAVE_FORMAT_IEEE_FLOAT);
  assert.equal(built.bitsPerSample, 32);
  assert.equal(built.schedule.length, 6);
});

// ---- 9. WAV 解析健壮性 ----

test('损坏/不支持文件报 WavError 而不是崩溃', async () => {
  const bad = join(workDir, 'bad.wav');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(bad, Buffer.from('NOTWAV1234567890'));
  await assert.rejects(() => readWav(bad), WavError);
});

test('RF64 被明确拒绝', async () => {
  const rf64 = join(workDir, 'rf64.wav');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(rf64, Buffer.concat([
    Buffer.from('RF64', 'latin1'),
    Buffer.alloc(20),
  ]));
  await assert.rejects(() => readWav(rf64), /RF64/);
});

test('analyze JSON 模式输出可解析且含布局与电平字段', async () => {
  const path = await makeSyntheticWav('json.wav', { channelMask: null });
  const { stdout } = await cli('analyze', path, '--json');
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.analysis.numChannels, 6);
  assert.ok(Array.isArray(parsed.analysis.channels));
  assert.equal(parsed.layout.status, 'UNKNOWN');
  assert.ok(Number.isFinite(parsed.analysis.channels[0].rmsDb));
});

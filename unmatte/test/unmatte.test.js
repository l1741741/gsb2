// node --test 单元测试：覆盖 PNG 往返、反解数学、置信度、硬停止、稳色与 CLI 集成。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { decodePng, encodePng } from '../src/png.js';
import { srgbToLinear, linearToSrgb, parseColor, compositeRgb } from '../src/color.js';
import {
  recover, recomposeAndMeasure, IndistinctBackgroundError, REASON, CONFIDENCE,
} from '../src/recover.js';
import { makeDefaultAsset, perturb, FCanvas, quantizeRgba, compositeToBytes } from '../src/synthetic.js';
import { mulberry32, labelComponents, nearestSourceFill } from '../src/mathutil.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'src', 'cli.js');

// ------------------------------------------------------------- PNG 编解码
test('PNG: RGBA8 往返零字节误差（含随机数据触发全部滤波器）', () => {
  const rand = mulberry32(7);
  const w = 37, h = 23, n = w * h;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (rand() * 256) | 0;
  const back = decodePng(encodePng(rgba, w, h));
  assert.equal(back.width, w);
  assert.equal(back.height, h);
  assert.deepEqual(Array.from(back.data), Array.from(rgba));
});

test('PNG: 拒绝 16-bit 与 Adam7（明确报错而非静默出错）', () => {
  const asset = makeDefaultAsset('srgb');
  const good = encodePng(asset.truthRgba, asset.width, asset.height);
  // 篡改 IHDR：bitDepth 8->16
  const bad16 = Buffer.from(good);
  bad16[8 + 8 + 8] = 16;
  assert.throws(() => decodePng(bad16), /bitDepth=16/);
  const badAdam = Buffer.from(good);
  badAdam[8 + 8 + 12] = 1; // interlace method
  assert.throws(() => decodePng(badAdam), /Adam7/);
});

test('PNG: 非 PNG 签名报错', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /签名/);
});

// ------------------------------------------------------------- 颜色
test('color: sRGB 传递函数端点与互逆', () => {
  assert.equal(srgbToLinear(0), 0);
  assert.ok(Math.abs(linearToSrgb(srgbToLinear(0.73)) - 0.73) < 1e-12);
  assert.ok(Math.abs(srgbToLinear(linearToSrgb(0.41)) - 0.41) < 1e-12);
});

test('color: parseColor 支持 hex/逗号/名称', () => {
  assert.deepEqual(parseColor('#fff'), [255, 255, 255]);
  assert.deepEqual(parseColor('#102030'), [16, 32, 48]);
  assert.deepEqual(parseColor('10, 20, 30'), [10, 20, 30]);
  assert.deepEqual(parseColor('black'), [0, 0, 0]);
  assert.throws(() => parseColor('nope'), /无法解析/);
});

test('color: over 复合满足端值（α=0 得底色，α=1 得前景色）', () => {
  assert.deepEqual(compositeRgb([0.2, 0.4, 0.6], 0, [0.9, 0.9, 0.9]), [0.9, 0.9, 0.9]);
  assert.deepEqual(compositeRgb([0.2, 0.4, 0.6], 1, [0.9, 0.9, 0.9]), [0.2, 0.4, 0.6]);
});

// ------------------------------------------------------------- 反解数学
test('recover: 干净量化输入精确还原 α 与直色（srgb 模型）', () => {
  const a = makeDefaultAsset('srgb');
  const rec = recover(a.comp1, a.comp2, a.width, a.height, a.bg1, a.bg2);
  let alphaErr = 0, rgbErr = 0, rgbN = 0;
  for (let i = 0; i < a.width * a.height; i++) {
    alphaErr += Math.abs(a.canvas.alpha[i] - rec.alphaF[i]);
    if (a.canvas.alpha[i] > 0) {
      for (let c = 0; c < 3; c++) rgbErr += Math.abs(a.canvas.rgb[i * 3 + c] - rec.fRgb[i * 3 + c]);
      rgbN += 3;
    }
  }
  assert.ok(alphaErr / (a.width * a.height) < 0.01);
  assert.ok(rgbErr / rgbN < 0.02);
});

test('recover: 不把叠图值当原色——半透明像素 F≠C', () => {
  const a = makeDefaultAsset('srgb');
  const rec = recover(a.comp1, a.comp2, a.width, a.height, a.bg1, a.bg2);
  // 找一个 0.2<α<0.8 的像素，验证恢复直色与浅底叠图值明显不同
  let found = false;
  for (let i = 0; i < a.width * a.height; i++) {
    if (rec.alphaF[i] > 0.2 && rec.alphaF[i] < 0.8) {
      for (let c = 0; c < 3; c++) {
        const composite = a.comp1[i * 4 + c] / 255;
        assert.ok(Math.abs(rec.fRgb[i * 3 + c] - composite) > 1e-6
          || rec.alphaF[i] > 0.999, '半透明像素直色不应等于叠图值');
      }
      found = true;
      break;
    }
  }
  assert.ok(found, '素材中应存在半透明像素');
});

test('recover: linear 模型同样收敛', () => {
  const a = makeDefaultAsset('linear');
  const rec = recover(a.comp1, a.comp2, a.width, a.height, a.bg1, a.bg2, { mode: 'linear' });
  const m = recomposeAndMeasure(rec, a.comp1, a.comp2);
  assert.ok(m.stats.rmsLsb < 1.2);
});

test('recover: 底色不可区分时硬停止（退出语义）', () => {
  const a = makeDefaultAsset('srgb');
  assert.throws(
    () => recover(a.comp1, a.comp2, a.width, a.height, [128, 128, 128], [129, 128, 128]),
    (e) => e instanceof IndistinctBackgroundError && /无法区分/.test(e.message),
  );
  // 显式放行时不抛
  assert.doesNotThrow(() => recover(
    a.comp1, a.comp2, a.width, a.height, [128, 128, 128], [129, 128, 128],
    { allowIndistinct: true },
  ));
});

test('recover: 矛盾块被标记为低置信度且命中原因位', () => {
  const a = makeDefaultAsset('srgb');
  const p1 = perturb(a.comp1, a.width, a.height, 1, {
    patch: { x: 24, y: 18, w: 14, h: 12, shift: [8, -6, 4] },
  });
  const rec = recover(p1, a.comp2, a.width, a.height, a.bg1, a.bg2);
  let lowInPatch = 0;
  for (let y = 18; y < 30; y++) for (let x = 24; x < 38; x++) {
    const i = y * a.width + x;
    if (rec.confidence[i] === CONFIDENCE.LOW) lowInPatch++;
  }
  assert.ok(lowInPatch > 0, '矛盾块内应有低置信像素');
  const total = rec.reasons.reduce((s, r) => s + (r & (REASON.ALPHA_RANGE | REASON.ALPHA_DISAGREE | REASON.RESIDUAL) ? 1 : 0), 0);
  assert.ok(total > 0);
});

test('recover: 全透明输入输出 α=0 且 RGB=0（无彩边）', () => {
  const w = 16, h = 12;
  const i1 = new Uint8Array(w * h * 4).fill(255);
  const i2 = new Uint8Array(w * h * 4).fill(255);
  for (let i = 0; i < w * h; i++) {
    i1[i * 4] = 245; i1[i * 4 + 1] = 246; i1[i * 4 + 2] = 248;
    i2[i * 4] = 24; i2[i * 4 + 1] = 26; i2[i * 4 + 2] = 32;
  }
  const rec = recover(i1, i2, w, h, [245, 246, 248], [24, 26, 32]);
  assert.ok(rec.alphaF.every((v) => v === 0));
  for (let i = 0; i < w * h; i++) {
    assert.equal(rec.outRgba[i * 4], 0);
    assert.equal(rec.outRgba[i * 4 + 1], 0);
    assert.equal(rec.outRgba[i * 4 + 2], 0);
    assert.equal(rec.outRgba[i * 4 + 3], 0);
  }
});

test('recover: 全透明真值处 premultiplied 能量为 0', () => {
  const a = makeDefaultAsset('srgb');
  const rec = recover(a.comp1, a.comp2, a.width, a.height, a.bg1, a.bg2);
  let energy = 0;
  for (let i = 0; i < a.width * a.height; i++) {
    if (a.canvas.alpha[i] === 0) {
      for (let c = 0; c < 3; c++) energy += rec.alphaF[i] * rec.fRgb[i * 3 + c];
    }
  }
  assert.equal(energy, 0);
});

test('recover: 复合回检误差统计与最差像素可定位', () => {
  const a = makeDefaultAsset('srgb');
  const rec = recover(a.comp1, a.comp2, a.width, a.height, a.bg1, a.bg2);
  const m = recomposeAndMeasure(rec, a.comp1, a.comp2);
  assert.ok(m.stats.rmsLsb <= 1);
  assert.ok(Array.isArray(m.stats.errorRegions));
  assert.ok(m.stats.worstPixels[0].maxAbs >= m.stats.worstPixels.at(-1).maxAbs);
  for (const p of m.stats.worstPixels.slice(0, 3)) {
    assert.ok(p.x >= 0 && p.x < a.width && p.y >= 0 && p.y < a.height);
  }
});

test('recover: 压色（banding）输入产生置信度标记且 α 仍稳定', () => {
  const a = makeDefaultAsset('srgb');
  const p1 = perturb(a.comp1, a.width, a.height, 11, { banding: 4 });
  const p2 = perturb(a.comp2, a.width, a.height, 12, { banding: 4 });
  const rec = recover(p1, p2, a.width, a.height, a.bg1, a.bg2);
  const flagged = rec.reasons.reduce((s, r) => s + (r !== 0 ? 1 : 0), 0);
  assert.ok(flagged > 0);
  let alphaErr = 0;
  for (let i = 0; i < a.width * a.height; i++) {
    alphaErr += Math.abs(a.canvas.alpha[i] - rec.alphaF[i]);
  }
  assert.ok(alphaErr / (a.width * a.height) < 0.05);
});

// ------------------------------------------------------------- 形态工具
test('mathutil: labelComponents + nearestSourceFill 标签偏移不产生 0 号源', () => {
  // 3x1：源-填充-源
  const mask = new Uint8Array([1, 0, 1]);
  const { labels } = labelComponents(mask, 3, 1);
  const needFill = new Uint8Array([0, 1, 0]);
  const assigned = nearestSourceFill(needFill, labels, 3, 1);
  assert.notEqual(assigned[1], 0, '填充像素必须拿到真实源标签（偏移后 >0），不能是背景 0');
  assert.ok(assigned[1] > 0);
});

test('mathutil: 被填充环包围的孤岛经距离场仍可获得源颜色', () => {
  // 5x5：中心是填充孤岛，外围一圈填充，再外圈是源
  const w = 5, h = 5;
  const needFill = new Uint8Array(w * h);
  const source = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1) source[i] = 1;
    else needFill[i] = 1;
  }
  const { labels } = labelComponents(source, w, h);
  const assigned = nearestSourceFill(needFill, labels, w, h);
  assert.ok(assigned[12] > 0, '中心孤岛应通过距离场拿到源标签');
});

// ------------------------------------------------------------- CLI 集成
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'unmatte-test-'));
}

test('CLI selftest: 全断言通过并产出报告文件', () => {
  const dir = tmpDir();
  const out = execFileSync(process.execPath, [cli, 'selftest', '--out', dir, '--seed', '45212'], { encoding: 'utf8' });
  assert.match(out, /自测 19\/19 通过/);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'selftest-report.json'), 'utf8'));
  assert.ok(report.results.length >= 8);
  const checks = JSON.parse(fs.readFileSync(path.join(dir, 'selftest-checks.json'), 'utf8'));
  assert.equal(checks.passed, checks.total);
  // 产物齐全
  for (const f of ['01-clean-srgb/recovered.png', '01-clean-srgb/confidence.png',
    '01-clean-srgb/error-bg1.png', '04-conflict-patch/input-bg1.png', '01-clean-srgb/truth.png']) {
    assert.ok(fs.existsSync(path.join(dir, f)), `缺少产物 ${f}`);
  }
});

test('CLI recover: 端到端恢复并输出全部辅助图与 JSON', () => {
  const dir = tmpDir();
  const a = makeDefaultAsset('srgb');
  const i1 = path.join(dir, 'in1.png');
  const i2 = path.join(dir, 'in2.png');
  const out = path.join(dir, 'rec.png');
  fs.writeFileSync(i1, encodePng(a.comp1, a.width, a.height));
  fs.writeFileSync(i2, encodePng(a.comp2, a.width, a.height));
  execFileSync(process.execPath,
    [cli, 'recover', i1, i2, out, '--bg1', '#f5f6f8', '--bg2', '#181a20'], { encoding: 'utf8' });
  assert.ok(fs.existsSync(out));
  const decoded = decodePng(fs.readFileSync(out));
  assert.equal(decoded.width, a.width);
  for (const f of ['rec.confidence.png', 'rec.uncertainty.png', 'rec.error-bg1.png',
    'rec.error-bg2.png', 'rec.recomposed-bg1.png', 'rec.recomposed-bg2.png', 'rec.report.json']) {
    assert.ok(fs.existsSync(path.join(dir, f)), `缺少输出 ${f}`);
  }
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'rec.report.json'), 'utf8'));
  assert.ok(report.recomposition.rmsLsb <= 1);
  assert.ok(report.assumptions.observationModel.includes('alpha*F'));
});

test('CLI recover: 不可区分底色以退出码 2 停止', () => {
  const dir = tmpDir();
  const a = makeDefaultAsset('srgb');
  const i1 = path.join(dir, 'in1.png');
  const i2 = path.join(dir, 'in2.png');
  fs.writeFileSync(i1, encodePng(a.comp1, a.width, a.height));
  fs.writeFileSync(i2, encodePng(a.comp2, a.width, a.height));
  let code = 0;
  try {
    execFileSync(process.execPath,
      [cli, 'recover', i1, i2, path.join(dir, 'x.png'), '--bg1', '128,128,128', '--bg2', '129,128,128'],
      { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) { code = e.status; }
  assert.equal(code, 2);
});

test('CLI recover: 尺寸不一致报错', () => {
  const dir = tmpDir();
  const a = makeDefaultAsset('srgb');
  const small = makeDefaultAsset('srgb', 48, 36);
  const i1 = path.join(dir, 'in1.png');
  const i2 = path.join(dir, 'in2.png');
  fs.writeFileSync(i1, encodePng(a.comp1, a.width, a.height));
  fs.writeFileSync(i2, encodePng(small.comp1, small.width, small.height));
  assert.throws(() => execFileSync(process.execPath,
    [cli, 'recover', i1, i2, path.join(dir, 'x.png'), '--bg1', '#fff', '--bg2', '#000'],
    { encoding: 'utf8', stdio: 'pipe' }), /尺寸不一致/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { michelson, michelsonValues, patchMean } from '../src/metrics.js';
import { simulateMatrix, matrixTable } from '../src/contrast-model.js';
import { renderPatternPixels } from '../src/pattern-data.js';
import { encodePNG } from '../tools/png.js';
import { PATTERN, MATERIALS, DEVICE_PROFILES, measureLayout, profileBuffer } from '../src/spec.js';

test('Michelson 对比度基本定义', () => {
  assert.ok(Math.abs(michelson(255, 0) - 1) < 1e-6);
  assert.ok(Math.abs(michelson(128, 128)) < 1e-9);
  assert.ok(Math.abs(michelsonValues([0, 255]) - 1) < 1e-6);
  assert.ok(Math.abs(michelson(200, 100) - 1 / 3) < 1e-9);
});

test('patchMean 按左下原点行序正确取样', () => {
  // 8×8 缓冲（readPixels 行序：y=0 为底部）：底部 4 行红，顶部 4 行蓝
  const W = 8, H = 8;
  const buf = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (y < 4) { buf[i] = 255; buf[i + 1] = 0; buf[i + 2] = 0; }
      else { buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 255; }
      buf[i + 3] = 255;
    }
  }
  // v=0.25 → cy=2（底部红区内部）
  const bottom = patchMean(buf, W, H, 0.5, 0.25, 1);
  assert.equal(bottom.r, 255);
  assert.equal(bottom.b, 0);
  // v=0.75 → cy=6（顶部蓝区内部）
  const top = patchMean(buf, W, H, 0.5, 0.75, 1);
  assert.equal(top.b, 255);
  assert.equal(top.r, 0);
});

test('测试图案规格自洽：棋盘交替且全部落在画布内', () => {
  const p = renderPatternPixels();
  assert.equal(p.width, PATTERN.width);
  assert.equal(p.height, PATTERN.height);
  assert.equal(p.data.length, PATTERN.width * PATTERN.height * 4);
  const ck = PATTERN.checker;
  const right = ck.x + ck.cols * ck.cellW;
  const bottom = ck.y + ck.rows * ck.cellH;
  assert.ok(right <= PATTERN.width);
  assert.ok(bottom <= PATTERN.height);
  // 棋盘首格应为白（(0+0)%2==0 → 白），次格黑
  const px = (x, y) => {
    const i = (y * PATTERN.width + x) * 4;
    return [p.data[i], p.data[i + 1], p.data[i + 2]];
  };
  const c00 = px(Math.round(ck.x + ck.cellW / 2), Math.round(ck.y + ck.cellH / 2));
  const c01 = px(Math.round(ck.x + 1.5 * ck.cellW), Math.round(ck.y + ck.cellH / 2));
  assert.deepEqual(c00, [255, 255, 255]);
  assert.deepEqual(c01, [0, 0, 0]);
});

test('PNG 编码器产出合法签名与 IHDR 尺寸', () => {
  const png = encodePNG(2, 1, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 1);
  assert.ok(png.length > 40);
  assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND');
});

test('测量布局：contain 后测试板矩形不超出缓冲且比例正确', () => {
  for (const prof of DEVICE_PROFILES) {
    const { w, h } = profileBuffer(prof);
    const lay = measureLayout(w, h);
    assert.ok(lay.rect.w <= w + 1 && lay.rect.h <= h + 1);
    const boardAspect = PATTERN.width / PATTERN.height;
    const rectAspect = lay.rect.w / lay.rect.h;
    assert.ok(Math.abs(rectAspect - boardAspect) < 0.02, `${prof.id} aspect ${rectAspect}`);
  }
});

test('Node 参考模型：每个分辨率下材质对比度单调分离', () => {
  const rows = simulateMatrix();
  assert.equal(rows.length, MATERIALS.length * DEVICE_PROFILES.length);
  const { table, profiles, materials } = matrixTable(rows);
  assert.deepEqual(profiles, DEVICE_PROFILES.map((p) => p.id));
  assert.deepEqual(materials, MATERIALS.map((m) => m.id));

  for (const p of profiles) {
    const bw = MATERIALS.map((m) => table[p][m.id]);
    // 关玻璃/透明最高，浓雾最低；允许 GPU/模型近似带来的小抖动
    assert.ok(bw[0] > 0.9, `${p}: none bw=${bw[0]}`);
    assert.ok(bw[5] < bw[2], `${p}: frost4(${bw[5]}) 应低于 frost1(${bw[2]})`);
    assert.ok(bw[2] - bw[5] > 0.25, `${p}: 细砂→浓雾分离不足 ${bw[2] - bw[5]}`);
    for (let i = 1; i < bw.length; i++) {
      assert.ok(bw[i - 1] >= bw[i] - 0.03, `${p}: 档位 ${MATERIALS[i].id} 破坏单调 ${bw[i - 1]} -> ${bw[i]}`);
    }
  }

  // 桌面档四档磨砂（frost1..frost4）应能明确区分；none 与 clear 物理上接近，不参与间隔断言
  const desk = MATERIALS.map((m) => table.desktop[m.id]);
  const frost = desk.slice(2); // 细砂 / 中砂 / 粗砂 / 浓雾
  const frostGaps = frost.slice(1).map((v, i) => frost[i] - v); // 相邻档对比度差
  assert.ok(Math.min(...frostGaps) > 0.04, `desktop 磨砂相邻档最小间隔过小: ${frostGaps.map((g) => g.toFixed(3))}`);
  assert.ok(frost[0] - frost[3] > 0.3, `desktop 细砂→浓雾分离不足: ${(frost[0] - frost[3]).toFixed(3)}`);
});

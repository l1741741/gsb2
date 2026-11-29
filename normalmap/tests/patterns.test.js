import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHeightfield } from '../src/heightfield.js';
import { computeNormals, EDGE_TILE, EDGE_CLAMP } from '../src/normalmap.js';
import { planePattern, rampPattern, wavePattern } from '../src/patterns.js';

test('平面验证图：所有内部格解析梯度为 0，两种边界模式都得到竖直法线', () => {
  const pattern = planePattern({ width: 12, height: 10 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  for (const edgeMode of [EDGE_TILE, EDGE_CLAMP]) {
    const normals = computeNormals(field, {
      physicalSize: pattern.physicalSize,
      edgeMode,
    });
    for (let i = 0; i < field.width * field.height; i += 1) {
      const analytic = pattern.derivativeAt(i % field.width, Math.floor(i / field.width));
      assert.ok(Math.abs(normals.gradients[i * 2] - analytic.dhdx) < 1e-12);
      assert.ok(Math.abs(normals.gradients[i * 2 + 1] - analytic.dhdyImage) < 1e-12);
      assert.ok(Math.abs(normals.nz[i] - 1) < 1e-12);
    }
  }
});

test('斜坡验证图：内部梯度与解析导数一致，误差只来自 8 位量化', () => {
  const pattern = rampPattern({ width: 40, height: 20 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  // 8 位灰度每一级对应 span/255 的高度量化；Sobel 跨两个像素间距，
  // 实测内部格误差约为“单级高度/像素间距”的 3 倍，取 4 倍作为容差。
  const perPixelLevel = (pattern.heightRange[1] - pattern.heightRange[0]) / 255
    / (pattern.physicalSize.width / pattern.width);
  const tolerance = perPixelLevel * 4;
  let worst = 0;
  for (let y = 1; y < pattern.height - 1; y += 1) {
    for (let x = 1; x < pattern.width - 1; x += 1) {
      const i = y * pattern.width + x;
      const analytic = pattern.derivativeAt(x, y);
      worst = Math.max(
        worst,
        Math.abs(normals.gradients[i * 2] - analytic.dhdx),
        Math.abs(normals.gradients[i * 2 + 1] - analytic.dhdyImage),
      );
    }
  }
  assert.ok(worst < tolerance, `斜坡梯度误差 ${worst} 超过容差 ${tolerance}`);
});

test('跨缝波形验证图：tile 模式全列（含接缝列）匹配解析导数', () => {
  const pattern = wavePattern({ width: 64, height: 8, cycles: 4 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const tile = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  const clamp = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  const perPixelLevel = (pattern.heightRange[1] - pattern.heightRange[0]) / 255
    / (pattern.physicalSize.width / pattern.width);
  for (let x = 0; x < pattern.width; x += 1) {
    const i = 4 * pattern.width + x;
    const analytic = pattern.derivativeAt(x);
    // tile 模式连 x=0 的接缝列都匹配解析值，误差仅来自 8 位量化。
    assert.ok(Math.abs(tile.gradients[i * 2] - analytic.dhdx) < perPixelLevel * 2,
      `tile 列 ${x} 梯度 ${tile.gradients[i * 2]} 与解析值 ${analytic.dhdx} 不符`);
  }
  // clamp 模式接缝列偏离解析值，证明两种边界处理确实不同。
  const seamIndex = 4 * pattern.width;
  const analyticSeam = pattern.derivativeAt(0);
  assert.ok(
    Math.abs(clamp.gradients[seamIndex * 2] - analyticSeam.dhdx)
      > Math.abs(tile.gradients[seamIndex * 2] - analyticSeam.dhdx) * 10,
  );
});

test('波形高度在整数周期下左右边界闭合（接缝处无高度跳变）', () => {
  const pattern = wavePattern({ width: 32, height: 4, cycles: 2 });
  assert.ok(Math.abs(pattern.heightAt(0) - pattern.heightAt(pattern.width)) < 1e-9);
  // 相邻边界点的高度差与图内任意相邻点同量级，不存在沟槽式跳变。
  const seamStep = Math.abs(pattern.heightAt(pattern.width - 1) - pattern.heightAt(0));
  let innerMax = 0;
  for (let x = 1; x < pattern.width; x += 1) {
    innerMax = Math.max(innerMax, Math.abs(pattern.heightAt(x) - pattern.heightAt(x - 1)));
  }
  assert.ok(seamStep <= innerMax + 1e-9);
});

test('非整数周期被拒绝，避免生成假周期图形', () => {
  assert.throws(() => wavePattern({ cycles: 2.5 }), /正整数/);
  assert.throws(() => wavePattern({ cycles: 0 }), /正整数/);
});

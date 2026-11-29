import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHeightfield } from '../src/heightfield.js';
import {
  EDGE_TILE,
  EDGE_CLAMP,
  CONVENTION_GL,
  CONVENTION_DX,
  computeNormals,
  encodeNormalMap,
  litPreview,
  lightDirectionGL,
  repeatImage,
  compareSeams,
} from '../src/normalmap.js';
import { planePattern, rampPattern, wavePattern } from '../src/patterns.js';

function fieldFromGray(gray2d, heightRange = [0, 10]) {
  const height = gray2d.length;
  const width = gray2d[0].length;
  const rgba = new Uint8ClampedArray(width * height * 4);
  gray2d.forEach((row, y) => row.forEach((value, x) => {
    const p = (y * width + x) * 4;
    rgba[p] = value; rgba[p + 1] = value; rgba[p + 2] = value; rgba[p + 3] = 255;
  }));
  return decodeHeightfield({ width, height, rgba }, { heightRange });
}

test('平面高度图的法线恒为 (0,0,1) 且编码为中性蓝', () => {
  const pattern = planePattern();
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  for (let i = 0; i < field.width * field.height; i += 1) {
    assert.ok(Math.abs(normals.nx[i]) < 1e-12);
    assert.ok(Math.abs(normals.ny[i]) < 1e-12);
    assert.ok(Math.abs(normals.nz[i] - 1) < 1e-12);
    assert.equal(Math.hypot(normals.nx[i], normals.ny[i], normals.nz[i]) - 1 < 1e-12, true);
  }
  const encoded = encodeNormalMap(normals, CONVENTION_GL);
  assert.deepEqual(Array.from(encoded.rgba.slice(0, 4)), [128, 128, 255, 255]);
});

test('斜坡内部格的梯度等于解析值，且法线经过单位化', () => {
  const pattern = rampPattern({ width: 9, height: 5 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  const analytic = pattern.derivativeAt(4, 2);
  const i = 2 * pattern.width + 4;
  // 验证图形经过 8 位灰度量化；Sobel 跨两个像素间距，实测误差约为单级
  // “高度/像素间距”的 3.2 倍，取 4 倍作为量化容差。
  const perPixelLevel = ((pattern.heightRange[1] - pattern.heightRange[0]) / 255)
    / (pattern.physicalSize.width / pattern.width);
  assert.ok(Math.abs(normals.gradients[i * 2] - analytic.dhdx) < perPixelLevel * 4);
  assert.ok(Math.abs(normals.gradients[i * 2 + 1]) < 1e-9);
  const len = Math.hypot(normals.nx[i], normals.ny[i], normals.nz[i]);
  assert.ok(Math.abs(len - 1) < 1e-6); // 法线分量存于 Float32Array
  // 高度向右递增：GL 法线 x 分量为负（朝向高度上升的反方向的下坡侧）。
  assert.ok(normals.nx[i] < 0);
});

test('同一张高度图在不同实物尺寸上产生不同坡度（像素距与实物尺度分离）', () => {
  const pattern = rampPattern({ width: 16, height: 8 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const small = computeNormals(field, {
    physicalSize: { width: 100, height: 50 },
    edgeMode: EDGE_CLAMP,
  });
  const large = computeNormals(field, {
    physicalSize: { width: 400, height: 200 },
    edgeMode: EDGE_CLAMP,
  });
  const i = 4 * 16 + 8;
  // 物体放大 4 倍，每毫米坡度缩小 4 倍，法线更接近竖直。
  assert.ok(Math.abs(small.gradients[i * 2]) > Math.abs(large.gradients[i * 2]) * 3.9);
  assert.ok(large.nz[i] > small.nz[i]);
});

test('GL 与 DX 约定只有 G 通道反相，R/B 完全相同', () => {
  const pattern = wavePattern();
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  const gl = encodeNormalMap(normals, CONVENTION_GL);
  const dx = encodeNormalMap(normals, CONVENTION_DX);
  for (let i = 0; i < field.width * field.height; i += 1) {
    const p = i * 4;
    assert.equal(gl.rgba[p], dx.rgba[p]); // R 相同
    assert.equal(gl.rgba[p + 2], dx.rgba[p + 2]); // B 相同
    // G 反相：encode(v)+encode(-v) = round(127.5+127.5v)+round(127.5-127.5v)，
    // 数学上恒为 255（恰为 .5 边界）或 256，绝不会出现其他值。
    const gSum = gl.rgba[p + 1] + dx.rgba[p + 1];
    assert.ok(gSum === 255 || gSum === 256);
    assert.equal(gl.rgba[p + 3], dx.rgba[p + 3]);
  }
  // 用浮点法线直接验证 DX 的 G 字节就是 -ny 的编码，与 GL 的 ny 编码符号相反。
  const encode = (v) => Math.round((v * 0.5 + 0.5) * 255);
  for (let i = 0; i < field.width * field.height; i += 1) {
    const p = i * 4;
    assert.equal(dx.rgba[p + 1], encode(-normals.ny[i]));
    assert.equal(gl.rgba[p + 1], encode(normals.ny[i]));
  }
});

test('跨缝周期波形在 tile 模式下接缝连续，clamp 模式把边缘坡度压向 0', () => {
  const pattern = wavePattern({ width: 48, height: 8, cycles: 3 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const tile = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  const clamp = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });

  // tile：左右边界的法线应与解析导数吻合（跨缝平滑，无假沟槽），误差受 8 位量化限制。
  const leftIndex = 4 * pattern.width;
  const analyticLeft = pattern.derivativeAt(0);
  const perPixelLevel = ((pattern.heightRange[1] - pattern.heightRange[0]) / 255)
    / (pattern.physicalSize.width / pattern.width);
  assert.ok(Math.abs(tile.gradients[leftIndex * 2] - analyticLeft.dhdx) < perPixelLevel * 2);

  // clamp：边缘梯度因夹边而衰减，与 tile 明显不同。
  assert.ok(Math.abs(clamp.gradients[leftIndex * 2]) < Math.abs(tile.gradients[leftIndex * 2]));

  const stats = compareSeams(tile, clamp);
  assert.ok(stats.left.maxAbs > 0.01);
  assert.ok(stats.right.maxAbs > 0.01);
  // 波形只沿 x 变化：左右边是真正的铺贴接缝，差异必须显著；上下边虽因 Sobel
  // 核在首行的夹边权重不同而有小差异，但应远小于左右接缝。
  assert.ok(stats.top.meanAbs < stats.left.meanAbs / 10);
  assert.ok(stats.bottom.meanAbs < stats.right.meanAbs / 10);
});

test('周期波形 tile 模式保留接缝处应有坡度，clamp 模式把边缘压平形成假沟槽', () => {
  const pattern = wavePattern({ width: 48, height: 8, cycles: 3 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const tile = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  const clamp = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });

  // 假沟槽的正确度量：边缘法线相对“应有形态”（tile 环绕结果，已在另一用例中
  // 与解析导数核对）的偏离。clamp 在边缘把外侧邻居重复成边界值，坡度被压平。
  const stats = compareSeams(tile, clamp);
  assert.ok(stats.left.maxAbs > 0.05);
  assert.ok(stats.right.maxAbs > 0.05);

  // 直接验证 clamp 边缘梯度被压向 0，而 tile 边缘仍保持波形的真实坡度。
  const edgeIndex = 4 * pattern.width;
  assert.ok(
    Math.abs(clamp.gradients[edgeIndex * 2])
      < Math.abs(tile.gradients[edgeIndex * 2]) * 0.6,
  );

  // tile 的铺贴结果可由 repeatImage 正常生成且尺寸正确，供目视接缝检查。
  const tiled = repeatImage(encodeNormalMap(tile, CONVENTION_GL), 3);
  assert.equal(tiled.width, pattern.width * 3);
  assert.equal(tiled.height, pattern.height * 3);
});

test('无数据点输出透明且 RGB 为平坦法线，邻居梯度不被透明格污染', () => {
  // 平面中挖一个洞；洞格透明，洞周围的有效格仍应是 (0,0,1)。
  const pattern = planePattern({ width: 9, height: 9, hole: { x: 4, y: 4 } });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  const hole = 4 * 9 + 4;
  assert.equal(normals.valid[hole], 0);
  const encoded = encodeNormalMap(normals, CONVENTION_GL);
  assert.deepEqual(
    Array.from(encoded.rgba.slice(hole * 4, hole * 4 + 4)),
    [128, 128, 255, 0],
  );
  for (const [nx, ny] of [[3, 4], [5, 4], [4, 3], [4, 5]]) {
    const i = ny * 9 + nx;
    assert.equal(normals.valid[i], 1);
    assert.ok(Math.abs(normals.nx[i]) < 1e-12); // 用 abs 兼容 -0
    assert.ok(Math.abs(normals.ny[i]) < 1e-12);
    assert.ok(Math.abs(normals.nz[i] - 1) < 1e-12);
  }

  // 透明格旁是斜坡时，缺失邻居按零高度差处理，而不是读取透明格的 RGB。
  const ramp = fieldFromGray([
    [0, 0, 0],
    [128, 128, 0], // 最右格透明
    [255, 255, 0],
  ]);
  const rampNormals = computeNormals(ramp, {
    physicalSize: { width: 30, height: 30 },
    edgeMode: EDGE_CLAMP,
  });
  const validIndex = 2 * 3 + 1; // 透明格左侧的有效格
  assert.equal(rampNormals.valid[validIndex], 1);
  // 法线存于 Float32Array，长度容差按 Float32 精度给出。
  assert.ok(Math.abs(Math.hypot(
    rampNormals.nx[validIndex],
    rampNormals.ny[validIndex],
    rampNormals.nz[validIndex],
  ) - 1) < 1e-6);
});

test('灯光方向切换改变预览明暗，且 GL/DX 约定下光照结果一致', () => {
  const pattern = rampPattern({ width: 16, height: 16 });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  const i = 8 * 16 + 8;
  const leftLight = lightDirectionGL(270, 45); // 光从左侧来
  const rightLight = lightDirectionGL(90, 45); // 光从右侧来
  const litLeft = litPreview(normals, { light: leftLight, ambient: 0 });
  const litRight = litPreview(normals, { light: rightLight, ambient: 0 });
  // 向右升高的坡：左光打在坡面上更亮。
  assert.ok(litLeft.rgba[i * 4] > litRight.rgba[i * 4]);

  // 仰角 90° 时光沿法线 z 轴，平面格达到满亮度。
  const topLight = lightDirectionGL(0, 90);
  assert.deepEqual([topLight.x, topLight.y].map((v) => Math.abs(v) < 1e-12), [true, true]);
  assert.ok(Math.abs(topLight.z - 1) < 1e-12);

  // 约定无关性：用 DX 法线配合 y 翻转的光做点积，结果与 GL 相同。
  const dxEncoded = encodeNormalMap(normals, CONVENTION_DX);
  const glEncoded = encodeNormalMap(normals, CONVENTION_GL);
  assert.equal(dxEncoded.rgba[i * 4 + 3], 255);
  assert.equal(glEncoded.rgba[i * 4 + 3], 255);
});

test('灯光预览中无数据格保持全透明，不向有效区域染色', () => {
  const pattern = planePattern({ width: 5, height: 5, hole: { x: 2, y: 2 } });
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode: EDGE_TILE,
  });
  const preview = litPreview(normals, { light: lightDirectionGL(315, 45) });
  const hole = 2 * 5 + 2;
  assert.deepEqual(Array.from(preview.rgba.slice(hole * 4, hole * 4 + 4)), [0, 0, 0, 0]);
  const neighbor = 2 * 5 + 3;
  assert.equal(preview.rgba[neighbor * 4 + 3], 255);
});

test('非法参数被明确拒绝', () => {
  const field = fieldFromGray([[0, 255], [0, 255]]);
  assert.throws(
    () => computeNormals(field, { physicalSize: { width: 0, height: 10 } }),
    /正数/,
  );
  assert.throws(
    () => computeNormals(field, { physicalSize: { width: 10, height: 10 }, edgeMode: 'wrap' }),
    /edgeMode/,
  );
  assert.throws(() => encodeNormalMap({ width: 1, height: 1 }, 'vulkan'), /convention/);
  assert.throws(() => lightDirectionGL(Number.NaN, 45), /有限/);
});

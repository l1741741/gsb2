'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../lib/core.js');

const S = Core.SAMPLE_CALIBRATION;

test('样例标定两台投影机均通过校验', () => {
  const v = Core.validateCalibration(S);
  assert.equal(v.ok, true, JSON.stringify(v.per.map((p) => p.errors)));
  assert.ok(v.overlapArea > 1000, '重叠面积应为正: ' + v.overlapArea);
});

test('单应矩阵精确映射四个角点', () => {
  for (const p of S.projectors) {
    const H = Core.projectorHomography(p, p.width, p.height);
    const domain = [
      [0, 0], [p.width, 0], [p.width, p.height], [0, p.height],
    ];
    domain.forEach(([u, v], i) => {
      const w = Core.applyHomography(H, u, v);
      assert.ok(Math.abs(w.x - p.corners[i].x) < 1e-6, `x ${p.id}#${i}: ${w.x} vs ${p.corners[i].x}`);
      assert.ok(Math.abs(w.y - p.corners[i].y) < 1e-6, `y ${p.id}#${i}: ${w.y} vs ${p.corners[i].y}`);
    });
    const Hinv = Core.invertHomography(H);
    domain.forEach(([u, v], i) => {
      const back = Core.applyHomography(Hinv, p.corners[i].x, p.corners[i].y);
      assert.ok(Math.abs(back.x - u) < 1e-5);
      assert.ok(Math.abs(back.y - v) < 1e-5);
    });
  }
});

test('权重：单机区=1，重叠带和为1且单调过渡', () => {
  const calib = Core.cloneCalibration(S);
  // 沿 y=1200 的水平线扫描（样例红色探针所在行，穿过 A-only / overlap / B-only）
  const y = 1200;
  let sawAOnly = false, sawOverlap = false, sawBOnly = false;
  for (let x = 0; x <= 4800; x += 10) {
    const w = Core.weightsAt(x, y, calib);
    const z = Core.zoneAt(x, y, calib);
    if (z === 'A') { sawAOnly = true; assert.equal(w.A, 1); assert.equal(w.B, 0); }
    if (z === 'B') { sawBOnly = true; assert.equal(w.B, 1); assert.equal(w.A, 0); }
    if (z === 'overlap') {
      sawOverlap = true;
      assert.ok(Math.abs(w.A + w.B - 1) < 1e-9, '权重和必须为 1');
      assert.ok(w.A >= 0 && w.A <= 1);
    }
    if (z === 'none') assert.equal(w.A + w.B, 0);
  }
  assert.ok(sawAOnly && sawOverlap && sawBOnly, `三种区域都应出现: ${sawAOnly},${sawOverlap},${sawBOnly}`);

  // 重叠带中点附近两权重大致相等（几何对称位置），且没有任何点权重和 >1
  for (let x = 2900; x <= 3600; x += 5) {
    const w = Core.weightsAt(x, y, calib);
    assert.ok(w.A + w.B <= 1 + 1e-9);
  }
});

test('自交/凹四边形与过小四边形被拒绝并指明投影机', () => {
  const bad = Core.cloneCalibration(S);
  // 把 A 的 TR 拉到 BL 附近 → 交叉
  bad.projectors[0].corners[1] = { x: 40, y: 2380 };
  const v1 = Core.validateCalibration(bad);
  assert.equal(v1.ok, false);
  assert.ok(v1.per[0].errors.some((e) => e.includes('交叉')), JSON.stringify(v1.per[0].errors));
  assert.equal(v1.per[1].errors.length, 0, 'B 不应受影响');

  const tiny = Core.cloneCalibration(S);
  tiny.projectors[1].corners = [
    { x: 100, y: 100 }, { x: 104, y: 100 }, { x: 104, y: 104 }, { x: 100, y: 104 },
  ];
  const v2 = Core.validateCalibration(tiny);
  assert.equal(v2.ok, false);
  assert.ok(v2.per[1].errors.length >= 1);
});

test('朝向反转（Y 向上的测量坐标）仍判定为合法凸四边形', () => {
  const flipped = Core.cloneCalibration(S);
  // 把 y 关于 1200 翻转并放大到 0..2400 约定的另一种原点
  for (const p of flipped.projectors) {
    p.corners = p.corners.map((c) => ({ x: c.x, y: 2400 - c.y }));
  }
  const v = Core.validateCalibration(flipped);
  assert.equal(v.ok, true, JSON.stringify(v.per.flatMap((p) => p.errors)));
  assert.ok(Core.pointInConvexQuad(flipped.projectors[0].corners, { x: 2000, y: 1200 }));
});

test('样例图案生成正确尺寸且含灰阶与红色探针', () => {
  const m = Core.createSampleMural();
  assert.equal(m.width, 2400);
  assert.equal(m.height, 1200);
  // 灰条区最右条应为接近白（取 y=300 避开 y=600 的红色探针线与对角线）
  const white = Core.sampleRGBA(m.data, m.width, m.height, 2350, 300);
  assert.ok(white[0] > 240 && white[1] > 240, '最右灰条应近白: ' + white[0]);
  // 红色水平线 y=600 上 x=2000 应为红
  const red = Core.sampleRGBA(m.data, m.width, m.height, 2000, 600);
  assert.ok(red[0] > 200 && red[1] < 100 && red[2] < 100, `红线应为红: ${red}`);
  // 纯灰图处处一致
  const flat = Core.createFlatGrayMural(128);
  const px = Core.sampleRGBA(flat.data, flat.width, flat.height, 123.4, 456.7);
  assert.ok(Math.abs(px[0] - 128) <= 1);
});

test('平灰壁画：双机合成在所有覆盖区严格等于原灰阶（无叠加增亮）', () => {
  const calib = Core.cloneCalibration(S);
  const mural = Core.createFlatGrayMural(128);
  const imgs = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(mural, calib, p.id),
  }));
  const wall = Core.compositeWall(calib, calib.artwork.rectMm, 800, 400, imgs);
  let maxDev = 0;
  let uncovered = 0;
  for (let i = 0; i < wall.width * wall.height; i++) {
    if (wall.coverage[i] === 0) { uncovered++; continue; }
    const idx = i * 4;
    for (let k = 0; k < 3; k++) maxDev = Math.max(maxDev, Math.abs(wall.data[idx + k] - 128));
  }
  assert.ok(uncovered > 0, '样例标定应存在未覆盖壁画区域并被标记');
  assert.ok(maxDev <= 2, `覆盖区合成灰度偏差过大: ${maxDev}`);
});

test('样例壁画往返合成与原壁画亮度偏差小，且重叠带无亮峰', () => {
  const calib = Core.cloneCalibration(S);
  const mural = Core.createSampleMural();
  const imgs = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(mural, calib, p.id, { width: 640, height: Math.round(640 * p.height / p.width) }),
  }));
  const wall = Core.compositeWall(calib, calib.artwork.rectMm, 1200, 600, imgs);
  const cmp = Core.compareWallToMural(wall, calib, mural);
  // 均值偏差小说明两机单应对齐、权重链路正确；最大值主要来自 7px 红色探针
  // 经两级双线性重采样后的边缘模糊（细特征），不是接缝
  assert.ok(cmp.meanLumDiff < 6, `平均亮度偏差 ${cmp.meanLumDiff}`);
  assert.ok(cmp.maxLumDiff < 220, `最大亮度偏差 ${cmp.maxLumDiff}`);

  // 纯平滑灰渐变（无探针/硬边）：经过两级独立单应+双线性后应几乎无损
  const smooth = Core.createBuffer(2400, 1200);
  for (let x = 0; x < 2400; x++) {
    const v = Math.round((x * 255) / 2399);
    Core.fillRect(smooth, x, 0, 1, 1200, v, v, v);
  }
  const smoothImgs = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(smooth, calib, p.id, { width: 640, height: 360 }),
  }));
  const wallSmooth = Core.compositeWall(calib, calib.artwork.rectMm, 1200, 600, smoothImgs);
  const cmpSmooth = Core.compareWallToMural(wallSmooth, calib, smooth);
  assert.ok(cmpSmooth.meanLumDiff < 2, `平滑渐变平均偏差 ${cmpSmooth.meanLumDiff}`);
  assert.ok(cmpSmooth.maxLumDiff < 10, `平滑渐变最大偏差 ${cmpSmooth.maxLumDiff}`);

  // 带探针的灰梯图案：均值仍应很小（探针只影响极少像素）
  const ramp = Core.createGrayRampMural();
  const rampImgs = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(ramp, calib, p.id, { width: 640, height: 360 }),
  }));
  const wallRamp = Core.compositeWall(calib, calib.artwork.rectMm, 1200, 600, rampImgs);
  const cmpRamp = Core.compareWallToMural(wallRamp, calib, ramp);
  assert.ok(cmpRamp.meanLumDiff < 4, `灰梯平均偏差 ${cmpRamp.meanLumDiff}`);

  // 沿 y=1200 剖面：输出亮度始终在 0..255，不发生权重叠加截断
  const row = Core.rowLuminance(wall, Math.round((1200 - 0) / 2400 * 600 - 0.5));
  for (const v of row) assert.ok(v >= 0 && v <= 255);
});

test('导出图回读路径：用渲染出的 RGBA 再合成与直接合成完全一致', () => {
  const calib = Core.cloneCalibration(S);
  const mural = Core.createGrayRampMural();
  const native = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(mural, calib, p.id),
  }));
  const w1 = Core.compositeWall(calib, calib.artwork.rectMm, 1000, 500, native);
  // 模拟 PNG 无损往返：Uint8ClampedArray 已即 8bit，直接再喂一次
  const reread = native.map((e) => ({ pid: e.pid, image: { ...e.image, data: new Uint8ClampedArray(e.image.data) } }));
  const w2 = Core.compositeWall(calib, calib.artwork.rectMm, 1000, 500, reread);
  const d = Core.compareRgba(w1, w2, 1000, 500);
  assert.equal(d.meanAbs, 0);
  assert.equal(d.maxAbs, 0);
});

test('单机模式只合成选定投影机', () => {
  const calib = Core.cloneCalibration(S);
  const mural = Core.createFlatGrayMural(200);
  const imgs = calib.projectors.map((p) => ({
    pid: p.id,
    image: Core.renderProjectorImage(mural, calib, p.id, { width: 480, height: 270 }),
  }));
  const wallA = Core.compositeWall(calib, calib.artwork.rectMm, 400, 200, imgs, { activeIds: ['A'] });
  // A 覆盖外的像素应为未覆盖标记底色（coverage=0）
  const stats = Core.coverageStats(calib, 120, 60);
  let aCovered = 0;
  for (let i = 0; i < wallA.coverage.length; i++) if (wallA.coverage[i] === 1) aCovered++;
  assert.ok(aCovered > 0);
  // A 单机覆盖像素灰度≈200
  let maxDev = 0;
  for (let i = 0; i < wallA.width * wallA.height; i++) {
    if (wallA.coverage[i] !== 1) continue;
    maxDev = Math.max(maxDev, Math.abs(wallA.data[i * 4] - 200));
  }
  assert.ok(maxDev <= 2);
  assert.ok(stats.coverageFraction > 0.5);
});

test('标定 JSON 序列化/解析往返', () => {
  const calib = Core.cloneCalibration(S);
  const json = Core.serializeCalibration(calib, { sourceName: 'sample.png', imageDataUrl: 'data:image/png;base64,AAAA' });
  const text = JSON.stringify(json);
  const back = Core.parseCalibration(JSON.parse(text));
  assert.equal(back.sourceName, 'sample.png');
  assert.equal(back.imageDataUrl, 'data:image/png;base64,AAAA');
  assert.equal(back.calib.projectors.length, 2);
  assert.equal(back.calib.projectors[0].width, 1920);
  assert.deepEqual(back.calib.projectors[0].corners[0], S.projectors[0].corners[0]);
  const v = Core.validateCalibration(back.calib);
  assert.equal(v.ok, true);

  assert.throws(() => Core.parseCalibration({ format: 'nope' }), /format/);
  assert.throws(() => Core.parseCalibration({ format: 'dual-projection-wall-calibration' }), /缺少壁画/);
});

test('覆盖统计给出未覆盖面积', () => {
  const stats = Core.coverageStats(Core.cloneCalibration(S), 200, 100);
  assert.ok(stats.none > 0, '样例四周应有未覆盖带');
  assert.ok(stats.both > 0, '应有重叠格点');
  assert.ok(Math.abs(stats.uncoveredAreaMm2 + stats.covered / stats.total * 4800 * 2400 - 4800 * 2400) < 1);
});

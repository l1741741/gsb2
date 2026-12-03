import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInput, normalizeConfig, InputError, DEFAULT_CONFIG } from '../src/schema.js';
import { packInstances, orientationOptions } from '../src/packer.js';
import { makeRaw, runSample } from './helpers.js';

test('最小合法输入归一化并构造整数纹素岛', () => {
  const v = validateInput(makeRaw());
  assert.equal(v.issues.length, 0);
  const mod = v.modules[0];
  assert.equal(mod.valid, true);
  // 1m × 64 tpm = 64×64 整数盒
  assert.equal(mod.island.contentWidth, 64);
  assert.equal(mod.island.contentHeight, 64);
  assert.equal(mod.island.scaleK, 64);
  assert.equal(mod.island.canonicalPoints.length, 4);
});

test('config 缺省补默认值；非法值收集错误', () => {
  const { config, issues } = normalizeConfig({ texelsPerMeter: -1, atlasWidth: 12.5 });
  assert.equal(config.texelsPerMeter, DEFAULT_CONFIG.texelsPerMeter);
  assert.ok(issues.some((i) => i.code === 'bad-config' && i.target === 'config.texelsPerMeter'));
  assert.ok(issues.some((i) => i.code === 'config-not-integer'));
  assert.equal(config.atlasWidth, 13); // 12.5 四舍五入
  assert.throws(() => validateInput(null), /根节点/);
  assert.throws(() => validateInput({ modules: [] }), /instances/);
  // maxSheets=1、padding=0 是合法边界，不应报 config 错误
  const boundary = validateInput(makeRaw({ config: { ...makeRaw().config, maxSheets: 1, paddingTexels: 0, densityTolerance: 0 } }));
  assert.equal(boundary.issues.filter((i) => i.code === 'bad-config').length, 0);
});

test('零面积轮廓被标明原因且模块无效', () => {
  const raw = makeRaw();
  raw.modules[0].outline = [
    { vertex: 'v0', p: [0, 0] },
    { vertex: 'v1', p: [1, 0] },
    { vertex: 'v2', p: [2, 0] },
    { vertex: 'v3', p: [1, 0] },
  ];
  raw.modules[0].sizeMeters = { width: 2, height: 0.5 };
  const v = validateInput(raw);
  const codes = v.issues.map((i) => i.code);
  assert.ok(codes.includes('zero-area'));
  const zero = v.issues.find((i) => i.code === 'zero-area');
  assert.match(zero.message, /面积为 0/);
  assert.ok(zero.suggestion);
  assert.equal(v.modules[0].valid, false);
});

test('轮廓引用缺失顶点 → unresolved-vertex（对应关系不全）', () => {
  const raw = makeRaw();
  raw.modules[0].outline[3] = { vertex: 'v-missing', p: [0, 1] };
  const v = validateInput(raw);
  const issue = v.issues.find((i) => i.code === 'unresolved-vertex');
  assert.ok(issue);
  assert.equal(issue.vertexRef, 'v-missing');
  assert.equal(issue.nodeIndex, 3);
  assert.match(issue.message, /对应关系不全/);
});

test('顶点缺少原始 UV、未知模块、重复 id 都被报告', () => {
  const raw = makeRaw();
  raw.modules[0].vertices[1].uv = null;
  raw.instances.push({ id: 'i2', moduleId: 'ghost' });
  raw.instances.push({ id: 'i1', moduleId: 'm1' }); // 重复实例 id
  const v = validateInput(raw);
  const codes = v.issues.map((i) => i.code);
  assert.ok(codes.includes('missing-uv'));
  assert.ok(codes.includes('unknown-module'));
  assert.ok(codes.includes('duplicate-instance-id'));
});

test('示例输入包含全部预期问题代码', async () => {
  const result = await runSample();
  const codes = result.issues.map((i) => i.code);
  assert.ok(codes.includes('zero-area'));
  assert.ok(codes.includes('unresolved-vertex'));
  assert.ok(codes.filter((c) => c === 'module-invalid').length === 2);
  // 坏模块的两个实例被阻断，不出现在排样结果中
  assert.equal(result.summary.blockedCount, 2);
  assert.equal(result.summary.errorIssueCount, 4);
});

// ---------- 排样器 ----------

function fakeEntry(id, w, h) {
  return {
    instance: { id },
    module: { id: `m-${id}` },
    island: { contentWidth: w, contentHeight: h, canonicalPoints: [] },
  };
}

const CFG = {
  atlasWidth: 256, atlasHeight: 256, maxSheets: 1, paddingTexels: 4, allowRotation: true,
};

test('间隔与边距：两个 100×100 岛按 P=4 净距排放', () => {
  const { sheets, unplaced } = packInstances([fakeEntry('a', 100, 100), fakeEntry('b', 100, 100)], CFG);
  assert.equal(unplaced.length, 0);
  const [p1, p2] = sheets[0].placements;
  assert.deepEqual({ x: p1.x, y: p1.y, w: p1.width, h: p1.height }, { x: 4, y: 4, w: 100, h: 100 });
  assert.equal(p2.x - (p1.x + p1.width), 4); // 净间隔 = padding
  assert.equal(p2.y, 4);
  assert.ok(p2.x + p2.width <= 256 - 4); // 右边缘距图幅 ≥ P
});

test('张数上限：256 图幅单张排 5 个 100² → 4 排下、1 个 sheet-capacity', () => {
  const entries = ['a', 'b', 'c', 'd', 'e'].map((id) => fakeEntry(id, 100, 100));
  const { sheets, unplaced } = packInstances(entries, CFG);
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].placements.length, 4);
  assert.equal(unplaced.length, 1);
  assert.equal(unplaced[0].instanceId, 'e');
  assert.equal(unplaced[0].reason, 'sheet-capacity');
});

test('超过 maxSheets 时跨图幅分配且超出部分列明', () => {
  const cfg = { ...CFG, maxSheets: 2 };
  const entries = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((id) => fakeEntry(id, 100, 100));
  const { sheets, unplaced } = packInstances(entries, cfg);
  assert.equal(sheets.length, 2);
  assert.equal(sheets.reduce((n, s) => n + s.placements.length, 0), 8);
  assert.equal(unplaced.length, 1);
  assert.equal(unplaced[0].reason, 'sheet-capacity');
});

test('超大岛判定 too-large-for-atlas 且不消耗图幅', () => {
  const { sheets, unplaced } = packInstances([fakeEntry('big', 300, 100)], CFG);
  assert.equal(sheets.length, 0);
  assert.equal(unplaced.length, 1);
  assert.equal(unplaced[0].reason, 'too-large-for-atlas');
  assert.match(unplaced[0].detail, /超过图幅可用区/);
});

test('新高货架为高瘦岛选择 90° 旋转（矮方向优先）', () => {
  const { sheets } = packInstances([fakeEntry('tall', 40, 200)], CFG);
  const p = sheets[0].placements[0];
  assert.equal(p.packRotationDeg, 90);
  assert.equal(p.width, 200);
  assert.equal(p.height, 40);
  assert.equal(p.x, 4);
  assert.equal(p.y, 4);
});

test('orientationOptions 正方形不提供旋转', () => {
  const opts = orientationOptions({ contentWidth: 64, contentHeight: 64 }, CFG);
  assert.equal(opts.length, 1);
  const opts2 = orientationOptions({ contentWidth: 64, contentHeight: 128 }, CFG);
  assert.equal(opts2.length, 2);
});

test('排样确定性：同样输入两次结果完全一致（与传入顺序无关）', () => {
  const entries = [fakeEntry('a', 192, 96), fakeEntry('b', 51, 154), fakeEntry('c', 102, 102)];
  const r1 = packInstances(entries, CFG);
  const r2 = packInstances([...entries].reverse(), CFG);
  assert.deepEqual(
    r1.sheets.map((s) => s.placements.map((p) => [p.instanceId, p.x, p.y, p.width, p.height, p.packRotationDeg])),
    r2.sheets.map((s) => s.placements.map((p) => [p.instanceId, p.x, p.y, p.width, p.height, p.packRotationDeg])),
  );
});

test('所有排下矩形满足边距且两两不重叠', async () => {
  const result = await runSample();
  for (const sheet of result.sheets) {
    const rects = sheet.islands.map((i) => i.contentRect);
    for (const r of rects) {
      assert.ok(r.x >= 4 - 1e-9 && r.y >= 4 - 1e-9, '左边距');
      assert.ok(r.x + r.width <= 1024 - 4 + 1e-9, '右边距');
      assert.ok(r.y + r.height <= 1024 - 4 + 1e-9, '下边距');
    }
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i];
        const b = rects[j];
        const overlap =
          a.x < b.x + b.width - 1e-9 && b.x < a.x + a.width - 1e-9 &&
          a.y < b.y + b.height - 1e-9 && b.y < a.y + a.height - 1e-9;
        assert.equal(overlap, false, `矩形重叠: ${sheet.islands[i].instanceId} vs ${sheet.islands[j].instanceId}`);
      }
    }
  }
});

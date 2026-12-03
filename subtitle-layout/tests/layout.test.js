import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmMeasurer } from '../src/metrics.js';
import { frameAt, layoutCues } from '../src/layout.js';
import { intersects } from '../src/geometry.js';
import { isActive } from '../src/time.js';

function makeAspect(overrides = {}) {
  return {
    width: 400,
    height: 300,
    safe: { x: 20, y: 20, width: 360, height: 260 },
    font: { family: 'sans-serif', weight: 400, fontPx: 20, lineHeight: 1.3 },
    boxPaddingX: 24,
    boxPaddingY: 12,
    lineGap: 4,
    cueGap: 16,
    zones: [],
    ...overrides,
  };
}

const measure = createEmMeasurer({ fontPx: 20 });

function cue(index, start, end, hardLines) {
  return { index, start, end, hardLines: Array.isArray(hardLines) ? hardLines : [hardLines] };
}

test('字幕跨过禁放区变更时优先选择全段合法位置并保持稳定', () => {
  // 默认底部居中位置会在 [2000,4000) 被手语窗挡住，
  // 但顶部居中在整段 [1000,5000) 都合法 → 全段不动。
  const aspect = makeAspect({
    zones: [
      { id: 'sign', label: '手语窗', start: 2000, end: 4000,
        rect: { x: 120, y: 200, width: 160, height: 80 } },
    ],
  });
  const { results } = layoutCues([cue(1, 1000, 5000, '测试')], aspect, measure);
  const result = results[0];
  assert.equal(result.stable, true);
  assert.equal(result.placements.length, 1);
  assert.deepEqual(result.placements[0].start, 1000);
  assert.deepEqual(result.placements[0].end, 5000);
  // 稳定位置在任何时刻都不与禁放区相交。
  const rect = result.placements[0].rect;
  assert.equal(intersects(rect, aspect.zones[0].rect), false);
});

test('不存在全段合法位置时退化为分段放置，并标出受影响时间段', () => {
  const aspect = makeAspect({
    zones: [
      { id: 'top-block', label: '顶部禁放', start: 1000, end: 2000,
        rect: { x: 20, y: 20, width: 360, height: 130 } },
      { id: 'bottom-block', label: '底部禁放', start: 4000, end: 5000,
        rect: { x: 20, y: 150, width: 360, height: 130 } },
    ],
  });
  const { results } = layoutCues([cue(1, 1000, 5000, '测试')], aspect, measure);
  const result = results[0];
  assert.equal(result.stable, false);
  assert.ok(result.placements.length >= 2);
  // 每一段都必须有矩形且时间连续覆盖整段字幕区间。
  let cursor = 1000;
  for (const placement of result.placements) {
    assert.equal(placement.start, cursor);
    assert.notEqual(placement.rect, null);
    cursor = placement.end;
  }
  assert.equal(cursor, 5000);
  // 前段在底部、末段被底部禁放区逼到顶部。
  assert.ok(result.placements[0].rect.y >= 150);
  assert.ok(result.placements.at(-1).rect.y < 150);
});

test('同屏两条字幕空间充足时各自放置，矩形互不相交且保持间距', () => {
  const aspect = makeAspect();
  const cues = [
    cue(1, 1000, 5000, '第一条字幕'),
    cue(2, 2000, 4000, '第二条字幕'),
  ];
  const { results } = layoutCues(cues, aspect, measure);
  const r1 = results[0].placements[0].rect;
  const r2 = results[1].placements[0].rect;
  assert.equal(intersects(r1, r2), false);
  // cueGap 间距：外扩 cueGap 后仍不应相交。
  const gap = aspect.cueGap;
  const inflated = { x: r1.x - gap, y: r1.y - gap,
    width: r1.width + gap * 2, height: r1.height + gap * 2 };
  assert.equal(intersects(inflated, r2), false);
});

test('空间确实不足时上报冲突对象（禁放区 + 先占位字幕），不缩字号硬塞', () => {
  const aspect = makeAspect({
    width: 90,
    height: 80,
    safe: { x: 0, y: 0, width: 90, height: 80 },
    cueGap: 6,
    zones: [
      { id: 'banner', label: '片名条', start: 0, end: null,
        rect: { x: 0, y: 0, width: 90, height: 12 } },
    ],
  });
  const smallMeasure = createEmMeasurer({ fontPx: 16 });
  const cues = [cue(1, 1000, 5000, '甲'), cue(2, 1000, 5000, '乙')];
  const { results } = layoutCues(cues, aspect, smallMeasure);

  const unresolved = results.flatMap((r) => r.placements.filter((p) => p.rect === null));
  assert.ok(unresolved.length > 0, '至少一条字幕存在无可用位置的时间段');
  const allConflicts = unresolved.flatMap((p) => p.conflicts);
  assert.ok(allConflicts.some((c) => c.kind === 'zone' && c.label === '片名条'));
  // 后放的字幕还应报告与先占位字幕的冲突。
  const second = results[1];
  const secondConflicts = second.placements.flatMap((p) => p.conflicts ?? []);
  assert.ok(secondConflicts.some((c) => c.kind === 'cue' && c.index === 1));
});

test('无禁放区但两条字幕无法保持间距时，冲突对象指向另一条字幕', () => {
  const aspect = makeAspect({
    width: 200,
    height: 100,
    safe: { x: 0, y: 0, width: 200, height: 100 },
  });
  const smallMeasure = createEmMeasurer({ fontPx: 16 });
  const { results } = layoutCues([
    cue(1, 1000, 5000, '甲'),
    cue(2, 1000, 5000, '乙'),
  ], aspect, smallMeasure);
  const conflicts = results[1].placements.flatMap((p) => p.conflicts ?? []);
  assert.ok(conflicts.some((c) => c.kind === 'cue' && c.index === 1));
  assert.equal(results[0].placements.every((p) => p.rect !== null), true);
});

test('禁放区在字幕开始的同一毫秒结束时，字幕按无禁放处理（半开端点不占帧）', () => {
  const aspect = makeAspect({
    zones: [
      { id: 'sign', label: '手语窗', start: 0, end: 2000,
        rect: { x: 120, y: 200, width: 160, height: 80 } },
    ],
  });
  const { results } = layoutCues([cue(1, 2000, 4000, '测试')], aspect, measure);
  const result = results[0];
  assert.equal(result.stable, true);
  // 底部居中是首选锚点，手语窗已失效就不会把字幕挤走。
  assert.equal(result.placements[0].rect.y, 20 + 260 - result.box.height);
  assert.equal(isActive(aspect.zones[0], 2000), false);
});

test('frameAt 在 start 可见、end 不可见，并返回当前禁放区与所用矩形', () => {
  const aspect = makeAspect({
    zones: [
      { id: 'sign', label: '手语窗', start: 2000, end: 4000,
        rect: { x: 0, y: 0, width: 10, height: 10 } },
    ],
  });
  const layout = layoutCues([cue(1, 1000, 5000, '测试')], aspect, measure);
  assert.equal(frameAt(layout, aspect.zones, 999).visible.length, 0);
  const atStart = frameAt(layout, aspect.zones, 1000);
  assert.equal(atStart.visible.length, 1);
  assert.notEqual(atStart.visible[0].rect, null);
  assert.equal(frameAt(layout, aspect.zones, 5000).visible.length, 0);

  assert.equal(frameAt(layout, aspect.zones, 1999).activeZones.length, 0);
  assert.equal(frameAt(layout, aspect.zones, 2000).activeZones.length, 1);
  assert.equal(frameAt(layout, aspect.zones, 4000).activeZones.length, 0);
});

test('所有已放置矩形始终落在安全区内', () => {
  const aspect = makeAspect({
    zones: [
      { id: 'sign', label: '手语窗', start: 2000, end: 4000,
        rect: { x: 280, y: 200, width: 100, height: 80 } },
      { id: 'label', label: '标签', start: 3000, end: null,
        rect: { x: 20, y: 250, width: 200, height: 30 } },
    ],
  });
  const { results } = layoutCues([
    cue(1, 1000, 6000, '稍长一些的字幕内容用于折行测试'),
    cue(2, 3500, 5500, '同屏第二条'),
  ], aspect, measure);
  for (const result of results) {
    for (const placement of result.placements) {
      if (placement.rect === null) continue;
      const r = placement.rect;
      assert.ok(r.x >= aspect.safe.x && r.y >= aspect.safe.y);
      assert.ok(r.x + r.width <= aspect.safe.x + aspect.safe.width);
      assert.ok(r.y + r.height <= aspect.safe.y + aspect.safe.height);
    }
  }
});

test('配置校验拒绝安全区越界与非法时间', () => {
  assert.throws(() => layoutCues(
    [cue(1, 0, 1000, 'x')],
    makeAspect({ safe: { x: -1, y: 0, width: 10, height: 10 } }),
    measure,
  ), /安全区/);
  assert.throws(() => layoutCues(
    [cue(1, 0, 1000, 'x')],
    makeAspect({ zones: [{ id: 'z', label: '坏区间', start: 500, end: 400,
      rect: { x: 0, y: 0, width: 1, height: 1 } }] }),
    measure,
  ), /end/);
});

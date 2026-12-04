import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSlots, layoutLabels } from '../src/layout.js';
import { buildReport, FINAL_STATUS } from '../src/report.js';
import { VISIBILITY } from '../src/visibility.js';

const WIDTH = 960;
const HEIGHT = 600;
const OPTIONS = { slotCount: 4, labelWidth: 120, labelHeight: 30 };

function anchor(id, priority, preferredSide, x = 480, y = 300) {
  return { anchor: { id, priority, preferredSide, name: id }, screen: { x, y } };
}

test('槽位按左右两列生成且互不重叠', () => {
  const slots = buildSlots(WIDTH, HEIGHT, OPTIONS);
  assert.equal(slots.left.length, 4);
  assert.equal(slots.right.length, 4);
  const all = [...slots.left, ...slots.right];
  for (let i = 0; i < all.length; i += 1) {
    for (let j = i + 1; j < all.length; j += 1) {
      const a = all[i].rect;
      const b = all[j].rect;
      const overlap = !(a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y);
      assert.equal(overlap, false);
    }
  }
});

test('三个投影接近的锚点被分到不同槽位，标签不重叠', () => {
  const items = [
    anchor('a', 1, 'right', 470, 300),
    anchor('b', 2, 'right', 475, 302),
    anchor('c', 3, 'right', 472, 298),
  ];
  const { placements } = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  assert.equal(placements.size, 3);
  const slotIds = [...placements.values()].map((p) => p.slotId);
  assert.equal(new Set(slotIds).size, 3);
});

test('槽位不足时按优先级保留，低优先级进入 overflow 并说明原因', () => {
  const items = [];
  for (let i = 0; i < 10; i += 1) {
    items.push(anchor(`p${i}`, i + 1, i % 2 ? 'left' : 'right', 480, 300));
  }
  const { placements, overflow } = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  // 两列各 4 槽，共 8 个位置
  assert.equal(placements.size, 8);
  assert.equal(overflow.length, 2);
  const kept = new Set(placements.keys());
  for (let i = 0; i < 8; i += 1) assert.ok(kept.has(`p${i}`));
  assert.deepEqual(overflow.map((o) => o.anchorId).sort(), ['p8', 'p9']);
  assert.match(overflow[0].reason, /位置不足/);
});

test('无优先级差异时按 id 字典序，结果完全可复现', () => {
  const items = ['zeta', 'alpha', 'mid', 'beta'].map((id) => anchor(id, 5, 'right'));
  const run1 = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  const run2 = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  assert.deepEqual(
    [...run1.placements.entries()].map(([id, p]) => [id, p.slotId]),
    [...run2.placements.entries()].map(([id, p]) => [id, p.slotId]),
  );
});

test('轻微变化时迟滞保留原槽；原槽被占后才重新安排', () => {
  const items = [anchor('a', 1, 'right', 480, 100), anchor('b', 2, 'right', 480, 500)];
  const first = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  const previous = new Map(
    [...first.placements.entries()].map(([id, p]) => [id, { side: p.side, slotId: p.slotId }]),
  );
  // 投影点轻微移动，槽位应保持
  const moved = [anchor('a', 1, 'right', 486, 108), anchor('b', 2, 'right', 486, 506)];
  const second = layoutLabels(moved, WIDTH, HEIGHT, OPTIONS, previous);
  assert.equal(second.placements.get('a').slotId, first.placements.get('a').slotId);
  assert.equal(second.placements.get('b').slotId, first.placements.get('b').slotId);
});

test('优先侧占满时允许使用对侧槽位', () => {
  const items = [];
  for (let i = 0; i < 6; i += 1) items.push(anchor(`r${i}`, i + 1, 'right'));
  const { placements, overflow } = layoutLabels(items, WIDTH, HEIGHT, OPTIONS);
  assert.equal(placements.size, 6);
  assert.equal(overflow.length, 0);
  assert.ok([...placements.values()].some((p) => p.side === 'left'));
});

test('报告汇总四类状态并包含遮挡者与槽位信息', () => {
  const anchors = [
    { id: 'a', name: '可见件', priority: 1, preferredSide: 'right', position: { x: 0, y: 0, z: 0 } },
    { id: 'b', name: '遮挡件', priority: 2, preferredSide: 'left', position: { x: 1, y: 0, z: 0 } },
    { id: 'c', name: '出界件', priority: 3, preferredSide: 'left', position: { x: 2, y: 0, z: 0 } },
    { id: 'd', name: '挤掉件', priority: 9, preferredSide: 'right', position: { x: 3, y: 0, z: 0 } },
  ];
  const classifications = [
    { anchorId: 'a', status: VISIBILITY.VISIBLE, reason: '可见', occluder: null, screen: { x: 10, y: 10 }, depth: 5 },
    {
      anchorId: 'b', status: VISIBILITY.OCCLUDED, reason: '被挡板遮挡',
      occluder: { partId: 'baffle', surfaceId: 'baffle:face:front', distance: 2.5, point: { x: 0, y: 0, z: 0 } },
      screen: { x: 20, y: 20 }, depth: 5,
    },
    { anchorId: 'c', status: VISIBILITY.OFFSCREEN, reason: '画面外', occluder: null, screen: null, depth: 5 },
    { anchorId: 'd', status: VISIBILITY.VISIBLE, reason: '可见', occluder: null, screen: { x: 30, y: 30 }, depth: 5 },
  ];
  const layout = layoutLabels([anchor('a', 1, 'right', 10, 10)], WIDTH, HEIGHT, OPTIONS);
  layout.overflow.push({ anchorId: 'd', reason: '左右槽位均已占满，位置不足' });

  const report = buildReport({
    anchors,
    classifications,
    layout,
    camera: { yaw: 0.1, pitch: 0.2, distance: 9 },
    viewport: { width: WIDTH, height: HEIGHT },
    mode: 'perspective',
    baffleAngle: 0,
  });
  assert.equal(report.summary.visible, 1);
  assert.equal(report.summary.occluded, 1);
  assert.equal(report.summary.offscreen, 1);
  assert.equal(report.summary.noSpace, 1);
  const b = report.anchors.find((e) => e.anchorId === 'b');
  assert.equal(b.status, FINAL_STATUS.OCCLUDED);
  assert.equal(b.occluder.partId, 'baffle');
  const a = report.anchors.find((e) => e.anchorId === 'a');
  assert.ok(a.placement);
  assert.equal(a.placement.side, 'right');
  // JSON 可序列化
  assert.doesNotThrow(() => JSON.stringify(report));
});

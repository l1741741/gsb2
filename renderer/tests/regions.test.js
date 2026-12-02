import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REGION_SCHEMA,
  REGION_TYPES,
  normalizeRegion,
  normalizeRegions,
  serializeRegions,
  parseRegionsJSON,
  coverageAt,
  resolvePoint,
  findOverlaps,
  compositeOrder,
  defaultFeather,
} from '../src/regions.js';

test('三种区域类型有明确的默认优先级 keep > photo > text', () => {
  assert.equal(REGION_TYPES.text.priority, 1);
  assert.equal(REGION_TYPES.photo.priority, 2);
  assert.equal(REGION_TYPES.keep.priority, 3);
});

test('normalizeRegion 补齐缺省字段并拒绝非法输入', () => {
  const r = normalizeRegion({ type: 'text', x: 10, y: 20, width: 100, height: 50 }, { imageWidth: 1000, imageHeight: 1000 });
  assert.match(r.id, /^t/);
  assert.equal(r.priority, 1);
  assert.ok(r.feather > 0);
  assert.equal(defaultFeather(1000, 1400), 6);

  assert.throws(() => normalizeRegion({ type: 'banner', width: 1, height: 1 }), /类型非法/);
  assert.throws(() => normalizeRegion({ type: 'text', width: 0, height: 1 }), /正数/);
  assert.throws(() => normalizeRegion({ type: 'text', x: -1, width: 1, height: 1 }), /不能为负/);
  assert.throws(
    () => normalizeRegion({ type: 'text', x: 900, y: 0, width: 200, height: 10 }, { imageWidth: 1000, imageHeight: 1000 }),
    /超出图像范围/,
  );
  // feather 超界时收敛到合法范围（导入 JSON 更宽容），非数字才报错
  assert.equal(normalizeRegion({ type: 'text', width: 1, height: 1, feather: 999 }).feather, 200);
  assert.equal(normalizeRegion({ type: 'text', width: 1, height: 1, feather: -5 }).feather, 0);
  assert.throws(() => normalizeRegion({ type: 'text', width: 1, height: 1, feather: 'wide' }), /feather/);
});

test('自定义 priority 可覆盖类型默认值', () => {
  const r = normalizeRegion({ type: 'text', width: 10, height: 10, priority: 9 });
  assert.equal(r.priority, 9);
  const r2 = normalizeRegion({ type: 'text', width: 10, height: 10, priority: '' });
  assert.equal(r2.priority, 1);
});

test('区域 JSON 保存/解析往返，且校验 schema 与尺寸', () => {
  const regions = [
    { id: 'a', type: 'text', x: 1, y: 2, width: 30, height: 40, feather: 8, priority: 1, label: '正文' },
    { id: 'b', type: 'photo', x: 10, y: 10, width: 20, height: 20, feather: 6 },
  ];
  const json = serializeRegions({ imageName: 'page.png', width: 100, height: 200, regions, settings: { boost: 0.7 } });
  const doc = JSON.parse(json);
  assert.equal(doc.schema, REGION_SCHEMA);
  assert.equal(doc.image.name, 'page.png');
  assert.equal(doc.settings.boost, 0.7);

  const parsed = parseRegionsJSON(json);
  assert.equal(parsed.regions.length, 2);
  assert.deepEqual(
    parsed.regions.map((r) => [r.id, r.type, r.x, r.y, r.width, r.height, r.feather, r.priority]),
    [['a', 'text', 1, 2, 30, 40, 8, 1], ['b', 'photo', 10, 10, 20, 20, 6, 2]],
  );

  assert.throws(() => parseRegionsJSON(JSON.stringify({ schema: 'wrong', regions: [] })), /schema/);
  assert.throws(() => parseRegionsJSON('{not json'), /合法 JSON/);
  assert.throws(
    () => parseRegionsJSON(serializeRegions({ width: 100, height: 100, regions: [{ type: 'text', x: 99, width: 10, height: 10 }] })),
    /超出图像范围/,
  );
});

test('羽化覆盖权重：内部为 1、远处为 0、边界带平滑过渡', () => {
  const region = { id: 'r', type: 'text', x: 100, y: 100, width: 200, height: 100, feather: 10, priority: 1 };
  assert.equal(coverageAt(region, 200, 150), 1);   // 中心
  assert.equal(coverageAt(region, 0, 0), 0);        // 远处
  assert.equal(coverageAt(region, 99, 150), 0);     // 框外恒为 0（内羽化不泄漏）
  const atEdge = coverageAt(region, 104, 150);      // 羽化带中部
  assert.ok(atEdge > 0.2 && atEdge < 0.8, `羽化带权重应在中间，实际 ${atEdge}`);
  // 单调：从边界向内部权重不减
  let prev = -1;
  for (let x = 100; x <= 112; x += 1) {
    const m = coverageAt(region, x, 150);
    assert.ok(m >= prev - 1e-9, `x=${x} 权重不单调: ${m} < ${prev}`);
    prev = m;
  }
  // feather=0 退化为硬矩形
  const hard = { ...region, feather: 0 };
  assert.equal(coverageAt(hard, 99, 150), 0);
  assert.equal(coverageAt(hard, 100, 150), 1);
});

test('resolvePoint 按优先级返回覆盖链，交叉时 keep 胜 photo 胜 text', () => {
  const regions = normalizeRegions([
    { id: 't', type: 'text', x: 0, y: 0, width: 100, height: 100, feather: 0 },
    { id: 'p', type: 'photo', x: 50, y: 50, width: 100, height: 100, feather: 0 },
    { id: 'k', type: 'keep', x: 70, y: 70, width: 60, height: 60, feather: 0 },
  ]);
  const atTriple = resolvePoint(regions, 80, 80);
  assert.equal(atTriple[0].region.id, 'k');
  assert.equal(atTriple[1].region.id, 'p');
  assert.equal(atTriple[2].region.id, 't');
  const onlyText = resolvePoint(regions, 10, 10);
  assert.equal(onlyText.length, 1);
  assert.equal(onlyText[0].region.id, 't');
});

test('同优先级按数组顺序后者优先（合成次序稳定）', () => {
  const regions = normalizeRegions([
    { id: 'a', type: 'text', x: 0, y: 0, width: 10, height: 10 },
    { id: 'b', type: 'text', x: 0, y: 0, width: 10, height: 10 },
  ]);
  const order = compositeOrder(regions);
  assert.deepEqual(order, [0, 1]); // 同优先级升序处理，b 后画覆盖 a
  const hits = resolvePoint(regions, 5, 5);
  assert.equal(hits[0].region.id, 'b');
});

test('findOverlaps 给出交集矩形与明确胜者和规则说明', () => {
  const regions = normalizeRegions([
    { id: 't', type: 'text', x: 0, y: 0, width: 100, height: 100 },
    { id: 'k', type: 'keep', x: 80, y: 80, width: 40, height: 40 },
    { id: 'z', type: 'text', x: 200, y: 200, width: 10, height: 10 },
  ]);
  const overlaps = findOverlaps(regions);
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].winnerId, 'k');
  assert.deepEqual(overlaps[0].rect, { x: 80, y: 80, width: 20, height: 20 });
  assert.match(overlaps[0].rule, /不转换/);
});

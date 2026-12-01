import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeDataset } from '../src/dataset.js';
import { analyze } from '../src/analysis.js';
import { recommendStyles } from '../src/styles.js';
import {
  buildSheetModel, serializeSheet, serializeComparisonSheet,
  COMPARISON_VIEWS, COMPARISON_LAYOUT, renderNode,
} from '../src/sheet.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');

function sample(file) {
  return normalizeDataset(JSON.parse(readFileSync(join(dataDir, file), 'utf8')));
}

// 极简 XML 标签配平检查（本模块序列化产物不含注释/CDATA，属性值不含裸 >）
function assertXmlBalanced(xml, label) {
  const token = /<\/?[A-Za-z][\w.-]*(?:\s[^<>]*?)?\/?>/g;
  const stack = [];
  let match;
  while ((match = token.exec(xml)) !== null) {
    const tag = match[0];
    if (tag.startsWith('<?')) continue;
    const selfClosing = tag.endsWith('/>');
    const nameMatch = tag.match(/^<\/?([A-Za-z][\w.-]*)/);
    const name = nameMatch[1];
    if (tag.startsWith('</')) {
      const top = stack.pop();
      assert.equal(top, name, `${label}: 标签不匹配 </${name}>，栈顶 <${top}>`);
    } else if (!selfClosing) {
      stack.push(name);
    }
  }
  assert.equal(stack.length, 0, `${label}: 存在未闭合标签 ${stack.join(',')}`);
}

test('serializeSheet 产出结构完整、标签配平的 SVG，含几何/颜色/图例', () => {
  const ds = sample('four-seasons.json');
  const styles = recommendStyles(ds);
  const state = { background: 'day', sim: 'normal', lanes: true, halos: true, overlays: true, legend: true, labels: true, styles };
  const report = analyze(ds, state);
  const model = buildSheetModel(ds, state, report, { uid: 'test' });
  const svg = serializeSheet(model);

  assert.ok(svg.startsWith('<?xml version="1.0"'));
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 1200 800"/);
  assertXmlBalanced(svg, 'four-seasons day');
  // 四条路线的受保护原色都出现在矢量描边中
  for (const color of ['#27a35b', '#d83a34', '#e8910c', '#2f6fd0']) {
    assert.ok(svg.includes(`stroke="${color}"`), `缺少路线颜色 ${color}`);
  }
  // 推荐方案中 summer 为长虚线、autumn 为点划线 → dasharray 进入 SVG
  assert.ok(svg.includes('stroke-dasharray="15 8"'));
  assert.ok(svg.includes('stroke-dasharray="17 6 2.5 6"'));
  // 图例与标注
  assert.ok(svg.includes('图例 · 当前方案'));
  assert.ok(svg.includes('共享路段 340 单位'));
  assert.ok(svg.includes('春 · 樱道线'));
  assert.ok(!svg.includes('undefined'));
});

test('夜里背景使用夜底色且正常模拟不带 CVD 滤镜', () => {
  const ds = sample('four-seasons.json');
  const state = { background: 'night', sim: 'normal', styles: recommendStyles(ds) };
  const report = analyze(ds, state);
  const svg = serializeSheet(buildSheetModel(ds, state, report, { uid: 'test-night' }));
  assert.ok(svg.includes('fill="#0d1a25"'));
  assert.ok(!svg.includes('feColorMatrix'));
  assertXmlBalanced(svg, 'four-seasons night');
});

test('色觉模拟把 Machado 矩阵写成 SVG filter 并包裹内容组', () => {
  const ds = sample('close-pair.json');
  const state = { background: 'day', sim: 'deuteranopia', styles: recommendStyles(ds) };
  const report = analyze(ds, state);
  const model = buildSheetModel(ds, state, report, { uid: 'test-cvd' });
  assert.equal(model.filterId, 'cvd-deuteranopia-test-cvd');
  assert.ok(model.filterValues.split(' ').length === 20);
  const svg = serializeSheet(model);
  assert.ok(svg.includes('<feColorMatrix type="matrix" values="'));
  assert.ok(svg.includes('filter="url(#cvd-deuteranopia-test-cvd)"'));
  assertXmlBalanced(svg, 'cvd');
});

test('车道化显示路径确实把共享两线在走廊段横向错开', () => {
  const ds = sample('shared-split.json');
  const state = { background: 'day', sim: 'normal', styles: recommendStyles(ds) };
  const report = analyze(ds, state);
  const model = buildSheetModel(ds, state, report, { uid: 'test-lanes' });
  const svg = serializeSheet(model);
  // 走廊 y=300；车道偏移 ±6：两条路线的显示 d 中应出现 y≈294 与 y≈306 的平行段
  assert.ok(/L 400?\.?\d* 29[34]/.test(svg) || svg.includes('294'));
  assert.ok(svg.includes('306'));
  assertXmlBalanced(svg, 'lanes');
});

test('2×2 对照页包含四个嵌套 SVG、四个标题与各自模拟/背景', () => {
  const ds = sample('four-seasons.json');
  const panels = COMPARISON_VIEWS.map((view, i) => {
    const state = { background: view.background, sim: view.sim, styles: recommendStyles(ds) };
    const report = analyze(ds, state);
    const model = buildSheetModel(ds, state, report, { uid: `cmp-test-${i}` });
    const slot = COMPARISON_LAYOUT.panels[i];
    return { model, caption: view.caption, x: slot.x, y: slot.y, w: slot.w, h: slot.h };
  });
  const sheet = serializeComparisonSheet({ title: '对照测试', subtitle: '副标题', panels, layout: COMPARISON_LAYOUT });
  assert.ok(sheet.includes('对照测试'));
  assert.equal((sheet.match(/<svg /g) ?? []).length + (sheet.match(/<svg>/g) ?? []).length, 5); // 外层 1 + 嵌套 4
  for (const view of COMPARISON_VIEWS) assert.ok(sheet.includes(view.caption));
  assert.ok(sheet.includes('feColorMatrix')); // 两个色盲面板
  assertXmlBalanced(sheet, 'comparison');
});

test('图例锚点可由样例 meta.legendPosition 配置且 normalize 保留该字段', () => {
  const main = sample('four-seasons.json');
  assert.equal(main.meta.legendPosition, 'top-center');
  const state = { background: 'day', sim: 'normal', styles: recommendStyles(main) };
  const svg = serializeSheet(buildSheetModel(main, state, analyze(main, state), { uid: 'anchor' }));
  assert.ok(svg.includes('<rect x="441" y="22" width="318"'), '综合样例图例应居中顶部');

  const split = sample('shared-split.json');
  assert.equal(split.meta.legendPosition, 'top-left');
  const state2 = { background: 'day', sim: 'normal', styles: recommendStyles(split) };
  const svg2 = serializeSheet(buildSheetModel(split, state2, analyze(split, state2), { uid: 'anchor2' }));
  assert.ok(svg2.includes('<rect x="22" y="22" width="318"'), '共享样例图例应在左上');

  const close = sample('close-pair.json');
  assert.equal(close.meta.legendPosition, undefined); // 默认右上
  const state3 = { background: 'day', sim: 'normal', styles: recommendStyles(close) };
  const svg3 = serializeSheet(buildSheetModel(close, state3, analyze(close, state3), { uid: 'anchor3' }));
  assert.ok(svg3.includes('<rect x="560" y="22" width="318"'), '900 宽样例默认右上 x=900-318-22=560');
});

test('renderNode 转义文本与属性中的特殊字符', () => {
  const node = { tag: 'text', attrs: { x: 1, 'data-x': 'a"b' }, text: '<x> & co' };
  const markup = renderNode(node);
  assert.ok(markup.includes('&lt;x&gt; &amp; co'));
  assert.ok(markup.includes('data-x="a&quot;b"'));
});

test('关闭图例/标签/高亮开关后对应节点不出现', () => {
  const ds = sample('close-pair.json');
  const state = {
    background: 'day', sim: 'normal', styles: recommendStyles(ds),
    legend: false, labels: false, overlays: false, halos: false,
  };
  const report = analyze(ds, state);
  const svg = serializeSheet(buildSheetModel(ds, state, report, { uid: 'test-off' }));
  assert.ok(!svg.includes('图例 · 当前方案'));
  assert.ok(!svg.includes('横穿丙 · 紫红')); // 路线标签被关
  assert.ok(!svg.includes('data-crossing-id')); // 重叠高亮环被关
  assertXmlBalanced(svg, 'toggles-off');
});

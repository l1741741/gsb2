import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { layoutCues, frameAt } from '../src/layout.js';
import { createEmMeasurer } from '../src/metrics.js';
import {
  buildSheet,
  frameFromSheet,
  mergeAspect,
  parseSheet,
  serializeSheet,
} from '../src/sheet.js';
import { parseSrt } from '../src/srt.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function buildFromSamples() {
  const cues = parseSrt(readFileSync(join(root, 'samples/demo.srt'), 'utf8'));
  const config = loadConfig(JSON.parse(
    readFileSync(join(root, 'samples/zones.config.json'), 'utf8'),
  ));
  const layouts = {};
  for (const [name, aspect] of Object.entries(config.aspects)) {
    layouts[name] = {
      aspect,
      layout: layoutCues(cues, aspect, createEmMeasurer(aspect.font), { duration: config.duration }),
    };
  }
  return { cues, config, layouts };
}

test('位置单记录序号、有效区间、画幅、矩形与分行结果', () => {
  const { config, layouts } = buildFromSamples();
  const sheet = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  });
  assert.equal(sheet.schemaVersion, 1);
  assert.deepEqual(Object.keys(sheet.aspects).sort(), ['landscape', 'portrait']);
  for (const [name, block] of Object.entries(sheet.aspects)) {
    assert.deepEqual(block.canvas, {
      width: config.aspects[name].width,
      height: config.aspects[name].height,
    });
    const entry = block.entries[0];
    assert.equal(typeof entry.cueIndex, 'number');
    assert.match(entry.startTc, /^\d{2}:\d{2}:\d{2},\d{3}$/);
    assert.ok(Array.isArray(entry.displayLines) && entry.displayLines.length > 0);
    assert.ok(entry.placements[0].rect.width > 0);
  }
  // 坐标口径写入位置单，作为后期对接契约。
  assert.match(sheet.coordinateSystem.rectCoverage, /half-open/);
  assert.match(sheet.coordinateSystem.timeCoverage, /half-open/);
});

test('位置单序列化-解析往返后数据不变', () => {
  const { config, layouts } = buildFromSamples();
  const sheet = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  });
  const reparsed = parseSheet(serializeSheet(sheet));
  assert.deepEqual(reparsed, sheet);
});

test('回读位置单重画与内存排版结果在任一时间点一致', () => {
  const { config, layouts } = buildFromSamples();
  const sheet = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  });
  for (const [name, data] of Object.entries(layouts)) {
    for (let t = 0; t <= 26_000; t += 250) {
      const live = frameAt(data.layout, data.aspect.zones, t);
      const fromSheet = frameFromSheet(sheet, name, t);
      assert.equal(fromSheet.visible.length, live.visible.length);
      for (let i = 0; i < live.visible.length; i += 1) {
        assert.equal(fromSheet.visible[i].index, live.visible[i].index);
        assert.deepEqual(fromSheet.visible[i].rect, live.visible[i].rect);
        assert.deepEqual(fromSheet.visible[i].displayLines, live.visible[i].displayLines);
      }
      assert.deepEqual(
        fromSheet.activeZones.map((z) => z.id).sort(),
        live.activeZones.map((z) => z.id).sort(),
      );
    }
  }
});

test('只更新横屏时竖屏结果原样保留（横屏改动不覆盖竖屏）', () => {
  const { config, layouts } = buildFromSamples();
  const sheet = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  });
  const portraitBefore = structuredClone(sheet.aspects.portrait);

  // 用改了安全区的横屏配置重新计算横屏。
  const changedAspect = {
    ...config.aspects.landscape,
    safe: { x: 120, y: 100, width: 1680, height: 880 },
  };
  const cues = parseSrt(readFileSync(join(root, 'samples/demo.srt'), 'utf8'));
  const changedLayout = layoutCues(cues, changedAspect, createEmMeasurer(changedAspect.font),
    { duration: config.duration });
  const rebuilt = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts: { landscape: { aspect: changedAspect, layout: changedLayout } },
  });
  const merged = mergeAspect(sheet, 'landscape', rebuilt.aspects.landscape);

  assert.deepEqual(merged.aspects.portrait, portraitBefore);
  assert.notDeepEqual(merged.aspects.landscape, sheet.aspects.landscape);
  // 原 sheet 本身不被就地修改。
  assert.deepEqual(sheet.aspects.landscape, buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  }).aspects.landscape);
});

test('损坏的位置单被拒绝：版本不符、缺分行、时间码不一致', () => {
  const { config, layouts } = buildFromSamples();
  const sheet = buildSheet({
    source: { srtFile: 'demo.srt', configFile: 'zones.config.json' },
    config,
    layouts,
  });
  const badVersion = { ...sheet, schemaVersion: 999 };
  assert.throws(() => parseSheet(JSON.stringify(badVersion)), /schemaVersion/);

  const badTime = structuredClone(sheet);
  badTime.aspects.landscape.entries[0].placements[0].startTc = '00:00:00,001';
  assert.throws(() => parseSheet(JSON.stringify(badTime)), /时间码/);

  const missingLines = structuredClone(sheet);
  missingLines.aspects.portrait.entries[0].displayLines = [];
  assert.throws(() => parseSheet(JSON.stringify(missingLines)), /displayLines/);
});

test('配置加载接受时间码字符串并归一为整数毫秒，end 可缺省为 null', () => {
  const config = loadConfig(JSON.parse(
    readFileSync(join(root, 'samples/zones.config.json'), 'utf8'),
  ));
  const sign = config.aspects.landscape.zones.find((z) => z.label === '手语窗');
  assert.equal(sign.start, 5000);
  assert.equal(sign.end, 11_000);
  const label = config.aspects.landscape.zones.find((z) => z.label === '展品标签');
  assert.equal(label.end, null);
});

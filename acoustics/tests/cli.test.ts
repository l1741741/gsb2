import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulate } from '../src/engine.js';
import { renderPlanView, renderTables } from '../src/render.js';
import { renderReport, exportReplayJson } from '../src/report.js';
import { loadScene } from './scene.test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, '..', 'src', 'cli.js');
const dataDir = resolve(here, '..', '..', 'data');

function runCli(args: string[]): string {
  return execFileSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
  });
}

test('CLI plan 输出平面示意、坐标表与门事件', () => {
  const out = runCli(['plan', resolve(dataDir, 'scene-patrol.json')]);
  assert.ok(out.includes('平面示意'));
  assert.ok(out.includes('[store]'));
  assert.ok(out.includes('dHeavy'));
  assert.ok(out.includes('近路重门'));
  assert.ok(out.includes('巡逻员'));
});

test('CLI plan --at 显示门在指定时刻的开闭', () => {
  const before = runCli(['plan', resolve(dataDir, 'scene-patrol.json'), '--at', '1499']);
  assert.ok(before.includes('t=1499 时: 开'));
  const after = runCli(['plan', resolve(dataDir, 'scene-patrol.json'), '--at', '1500']);
  assert.ok(after.includes('t=1500 时: 关'));
});

test('CLI validate 对坏数据返回非零退出码', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acoustics-'));
  const badPath = join(dir, 'bad.json');
  const bad = JSON.parse(JSON.stringify(loadScene('scene-patrol.json')));
  bad.edges[0].delay = -3;
  writeFileSync(badPath, JSON.stringify(bad));
  assert.throws(
    () => runCli(['validate', badPath]),
    (err: unknown) => (err as { status?: number }).status === 1,
  );
});

test('CLI report 包含每条听见依据、路线与未越阈解释', () => {
  const out = runCli(['report', resolve(dataDir, 'scene-patrol.json')]);
  assert.ok(out.includes('听觉推演报告'));
  assert.ok(out.includes('听见'));
  assert.ok(out.includes('dLight'));
  assert.ok(out.includes('未越阈'));
  assert.ok(out.includes('关门阻断'));
  assert.ok(out.includes('dHeavy'));
});

test('CLI timeline --sound 列出门序列与监听员轨迹', () => {
  const out = runCli([
    'timeline',
    resolve(dataDir, 'scene-patrol.json'),
    '--sound',
    'box',
  ]);
  assert.ok(out.includes('时间轴'));
  assert.ok(out.includes('进入门'));
  assert.ok(out.includes('监听员位置'));
  assert.ok(out.includes('t=1000@store') || out.includes('store'));
});

test('CLI export 写出可解析、含场景与全部波前的复算 JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acoustics-'));
  const outPath = join(dir, 'replay.json');
  runCli(['export', resolve(dataDir, 'scene-patrol.json'), '-o', outPath]);
  const payload = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(payload.schemaVersion, 1);
  assert.ok(Array.isArray(payload.scene.rooms));
  assert.ok(payload.result.wavefronts.length > 0);
  assert.ok(Array.isArray(payload.result.suppressed));
  assert.ok(typeof payload.replayRule === 'string');

  // 手工复算第一条带跳的波前：box 经 dLight，1000+60=1060，70-10=60
  const light = payload.result.wavefronts.find(
    (w: { soundId: string; room: string; hops: unknown[] }) =>
      w.soundId === 'box' && w.room === 'lounge' && w.hops.length === 1,
  );
  assert.ok(light !== undefined);
  assert.equal(light.arrivalTime, 1060);
  assert.equal(light.level.low, 60);
  assert.equal(light.hops[0].enterAt, 1000);
});

test('渲染模块：平面图与报告对互换场景正常生成', () => {
  const scene = loadScene('scene-swap.json');
  const plan = renderPlanView(scene);
  assert.ok(plan.includes('单向') || plan.includes('->'));
  const result = simulate(scene);
  const report = renderReport(scene, result);
  assert.ok(report.includes('监听员甲'));
  const json = exportReplayJson(scene, result);
  assert.equal(JSON.parse(json).sceneName ?? JSON.parse(json).scene.name, scene.name);
  assert.ok(renderTables(scene, 1000).includes('t=1000'));
});

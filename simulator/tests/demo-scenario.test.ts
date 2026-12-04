import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulate } from '../src/engine.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const demoConfig = JSON.parse(readFileSync(join(root, 'configs', 'demo.json'), 'utf8'));

test('demo 配置：两条路线先后封闭、开放节拍多敌人同时到期、部分延期请求过期', () => {
  const result = simulate(demoConfig);

  // 情形 1：两条路线都有封闭区间，且开始时间不同（先后封闭/开放）。
  const closureStarts = demoConfig.routes.map((route) => route.closures[0]?.from);
  assert.equal(new Set(closureStarts).size, 2, '两条路线的封闭开始节拍应不同');
  assert.ok(result.events.some((e) => e.kind === 'defer' && e.reason?.code === 'route-closed'));

  // 情形 2：至少一个节拍有 >=2 个敌人同时到期（释放容量先于刷怪的前提）。
  const expireCountByTick = new Map<number, number>();
  for (const event of result.events.filter((e) => e.kind === 'expire')) {
    expireCountByTick.set(event.tick, (expireCountByTick.get(event.tick) ?? 0) + 1);
  }
  assert.ok([...expireCountByTick.values()].some((count) => count >= 2));

  // 情形 3：存在因超过最长等待时间而放弃的请求，且它们此前都延期过。
  const abandons = result.events.filter((e) => e.kind === 'abandon');
  assert.ok(abandons.length > 0);
  assert.ok(abandons.every((e) => e.reason?.code === 'max-wait-exceeded'));
  assert.ok(abandons.every((e) => e.deferCount > 0));
  // 同时仍有请求成功刷出，说明是“部分”过期而不是全部失败。
  assert.ok(result.stats.spawned > 0);

  // 每个 defer/abandon 都带原因，每个 spawn 都带原计划时间与限制快照。
  assert.ok(result.events
    .filter((e) => e.kind === 'defer' || e.kind === 'abandon')
    .every((e) => e.reason !== null));
  assert.ok(result.events
    .filter((e) => e.kind === 'spawn')
    .every((e) => e.limits.length === 3 && Number.isInteger(e.plannedTick)));
});

test('demo 配置结果稳定：事件总数与关键统计可作为回归基线', () => {
  const first = simulate(demoConfig);
  const second = simulate(structuredClone(demoConfig));
  assert.deepEqual(first.events, second.events);
  assert.ok(first.stats.abandoned >= 3);
  assert.ok(first.stats.deferred >= 10);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, ConfigValidationError, assertValidConfig } from '../src/validate.ts';
import { simulate } from '../src/engine.ts';

function validConfig(): Record<string, unknown> {
  return {
    seed: 0,
    horizon: 10,
    globalCapacity: 5,
    maxSpawnsPerTickPerRoute: 2,
    enemyTypes: [{ id: 'grunt', capacity: 1, lifespan: 3 }],
    routes: [{ id: 'r1', capacity: 4, closures: [] }],
    candidates: [{ id: 'c1', weight: 1, members: { grunt: 1 } }],
    windows: [{ id: 'w1', from: 0, to: 4, routeId: 'r1', candidates: ['c1'] }],
    deferPolicy: { retryDelay: 2, maxWait: 6 },
  };
}

test('合法配置通过校验', () => {
  assert.deepEqual(validateConfig(validConfig()), []);
  assert.doesNotThrow(() => assertValidConfig(validConfig()));
});

test('非法持续时间、权重与不存在的引用都带具体配置项路径', () => {
  const config = validConfig();
  config.horizon = 0;
  (config.routes as unknown[])[0] = {
    id: 'r1', capacity: 4, closures: [{ from: 9, to: 4 }],
  };
  (config.candidates as unknown[])[0] = {
    id: 'c1', weight: -3, members: { ghost: 2 },
  };
  config.windows = [{ id: 'w1', from: 5, to: 2, routeId: 'missing-route', candidates: ['nope'] }];

  const errors = validateConfig(config);
  const byPath = new Map(errors.map((error) => [error.path, error.message]));
  assert.match(byPath.get('horizon') ?? '', /整数/);
  assert.match(byPath.get('routes[0].closures[0]') ?? '', /非法持续时间/);
  assert.match(byPath.get('candidates[0].weight') ?? '', /整数/);
  assert.match(byPath.get('candidates[0].members["ghost"]') ?? '', /不存在的敌人类型/);
  assert.match(byPath.get('windows[0]') ?? '', /非法持续时间/);
  assert.match(byPath.get('windows[0].routeId') ?? '', /不存在的路线/);
  assert.match(byPath.get('windows[0].candidates[0]') ?? '', /不存在的候选组合/);
});

test('一次性收集全部错误，ConfigValidationError 携带结构化 errors', () => {
  const config = validConfig();
  config.deferPolicy = { retryDelay: 0, maxWait: -1 };
  try {
    simulate(config as never);
    assert.fail('应当抛出 ConfigValidationError');
  } catch (error) {
    assert.ok(error instanceof ConfigValidationError);
    const paths = error.errors.map((e) => e.path);
    assert.ok(paths.includes('deferPolicy.retryDelay'));
    assert.ok(paths.includes('deferPolicy.maxWait'));
    assert.match(error.message, /配置校验失败/);
  }
});

test('重复 id、空候选列表与同路线时间段重叠都会报错', () => {
  const config = validConfig();
  config.routes = [
    { id: 'r1', capacity: 4, closures: [] },
    { id: 'r1', capacity: 4, closures: [] },
  ];
  config.windows = [
    { id: 'w1', from: 0, to: 3, routeId: 'r1', candidates: ['c1'] },
    { id: 'w2', from: 3, to: 5, routeId: 'r1', candidates: [] },
  ];
  const paths = validateConfig(config).map((e) => e.path);
  assert.ok(paths.includes('routes[1].id'));
  assert.ok(paths.includes('windows[1].candidates'));
  assert.ok(paths.some((path) => path === 'windows'));
});

test('非对象与缺失字段返回错误而不是抛异常', () => {
  assert.ok(validateConfig(null).length > 0);
  assert.ok(validateConfig('nope').length > 0);
  const partial = validConfig();
  delete (partial as Partial<unknown>).routes;
  assert.ok(validateConfig(partial).some((e) => e.path === 'routes'));
});

test('零权重合法、容量 0 的路线合法但任何候选都无法在其上刷出', () => {
  const config = validConfig();
  config.candidates = [{ id: 'c1', weight: 0, members: { grunt: 1 } }];
  config.routes = [{ id: 'r1', capacity: 0, closures: [] }];
  assert.deepEqual(validateConfig(config), []);
  const result = simulate(config as never);
  assert.ok(result.events.every((e) => e.kind !== 'spawn'));
});

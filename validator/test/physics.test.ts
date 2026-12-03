import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeLevel } from './helpers.js';
import { resolveLevel } from '../src/level.js';
import { initialState, transition, segmentEntersOpenRect, replay, stateKey } from '../src/physics.js';
import type { Action, LevelFile, SimState } from '../src/types.js';

const WAIT: Action = { dir: 0, jump: 0 };
const RIGHT: Action = { dir: 1, jump: 0 };

test('固定步长确定性：相同输入两次转移结果逐位一致', () => {
  const input = resolveLevel(makeLevel());
  const s0 = initialState(input);
  const a: Action = { dir: 1, jump: 1 };
  const r1 = transition(input, s0, a);
  const r2 = transition(input, s0, a);
  assert.ok(r1.ok && r2.ok);
  if (r1.ok && r2.ok) assert.equal(stateKey(r1.state), stateKey(r2.state));
});

test('站在垂直升降台上原地等待：角色随台面一起移动且保持支撑', () => {
  const level = makeLevel({
    entrance: { x: 120, y: 300 },
    exit: { x: 700, y: 268, w: 60, h: 32 },
    platforms: [
      { id: 'lift', x: 80, y: 300, w: 140, h: 20, motion: { axis: 'y', range: [200, 300], period: 4, phase: 0, mode: 'sine' } },
    ],
  });
  const input = resolveLevel(level);
  let s = initialState(input);
  assert.equal(s.grounded, true);
  assert.equal(s.support, 'lift');
  const lift = input.platforms[0]!;
  for (let k = 0; k < 20; k++) {
    const r = transition(input, s, WAIT);
    assert.ok(r.ok, `第 ${k} 步不应被挡`);
    if (!r.ok) throw new Error('unreachable');
    s = r.state;
    assert.equal(s.tick, k + 1);
    assert.equal(s.grounded, true);
    assert.equal(s.support, 'lift');
    // 角色脚底精确贴合该 tick 台面顶边（随动 + 落地 snap 一致）
    const top = lift.rects[s.tick]!.y;
    assert.equal(s.y + input.character.h, top);
  }
  // 台面确实动过（不是静态）
  const y0 = lift.rects[0]!.y;
  const y20 = lift.rects[20]!.y;
  assert.notEqual(y0, y20);
});

test('台面换向时随动与贴合保持一致（正弦越过极值）', () => {
  const level = makeLevel({
    entrance: { x: 120, y: 300 },
    exit: { x: 700, y: 268, w: 60, h: 32 },
    platforms: [
      { id: 'lift', x: 80, y: 300, w: 140, h: 20, motion: { axis: 'y', range: [200, 300], period: 4, phase: 0, mode: 'sine' } },
    ],
  });
  const input = resolveLevel(level);
  let s = initialState(input);
  const lift = input.platforms[0]!;
  let sawUp = false;
  let sawDown = false;
  let prevY = lift.rects[0]!.y;
  for (let k = 0; k < 90; k++) {
    const r = transition(input, s, WAIT);
    assert.ok(r.ok);
    if (!r.ok) throw new Error('blocked');
    s = r.state;
    const top = lift.rects[s.tick]!.y;
    assert.equal(s.y + input.character.h, top, `tick ${s.tick} 脚底必须贴合台面顶`);
    if (top < prevY) sawUp = true;
    if (top > prevY) sawDown = true;
    prevY = top;
  }
  assert.ok(sawUp && sawDown, '一个周期内应观察到上升与下降（换向）');
});

test('水平移动台面：原地等待时角色 x 随台面平移且相对位置不变', () => {
  const level = makeLevel({
    entrance: { x: 200, y: 560 },
    platforms: [
      { id: 'slider', x: 100, y: 560, w: 140, h: 20, motion: { axis: 'x', range: [100, 320], period: 6, phase: 3, mode: 'sine' } },
    ],
  });
  const input = resolveLevel(level);
  const plat = input.platforms[0]!;
  let s = initialState(input);
  assert.equal(s.support, 'slider');
  const x0 = s.x;
  const platX0 = plat.rects[0]!.x;
  for (let k = 1; k <= 30; k++) {
    const r = transition(input, s, WAIT);
    assert.ok(r.ok);
    if (!r.ok) throw new Error('blocked');
    s = r.state;
    const expectedX = x0 + (plat.rects[s.tick]!.x - platX0);
    assert.equal(s.x, expectedX, `tick ${s.tick} 应随水平台面平移`);
    assert.equal(s.y + input.character.h, plat.rects[s.tick]!.y);
  }
});

test('沿台面边缘水平移动：恰好贴合不产生侧撞，位移等于输入步长', () => {
  const level = makeLevel({
    platforms: [{ id: 'ground', x: 0, y: 560, w: 800, h: 40 }],
    entrance: { x: 60, y: 560 },
  });
  const input = resolveLevel(level);
  const s0 = initialState(input);
  const r = transition(input, s0, RIGHT);
  assert.ok(r.ok);
  if (!r.ok) throw new Error('blocked');
  // 无移动平台随动；水平位移恰好 moveDx
  assert.equal(r.state.x - s0.x, input.character.moveDx);
  assert.equal(r.state.y + input.character.h, input.platforms[0]!.rects[1]!.y);
});

test('扫掠判定：穿入扩张矩形为 true，贴边/沿边滑动为 false', () => {
  const r = { x: 100, y: 90, w: 20, h: 20 };
  // 水平穿过
  assert.equal(segmentEntersOpenRect(0, 100, 200, 100, r), true);
  // 起点已在内部
  assert.equal(segmentEntersOpenRect(105, 95, 120, 100, r), true);
  // 恰好沿上边界滑动（y = r.y）
  assert.equal(segmentEntersOpenRect(0, 90, 200, 90, r), false);
  // 只在角点接触
  assert.equal(segmentEntersOpenRect(0, 90, 100, 90, r), false);
  // 完全不相交
  assert.equal(segmentEntersOpenRect(0, 0, 50, 0, r), false);
});

test('启用中的挡板硬阻挡：走向挡板的动作被拒并带回挡板 id 与路段', () => {
  const level: LevelFile = makeLevel({
    timeLimit: 3,
    barriers: [
      {
        id: 'gate', x: 400, y: 300, w: 24, h: 260,
        schedule: { period: 10, phase: 0, activeWindows: [{ start: 0, end: 10 }] },
      },
    ],
  });
  const input = resolveLevel(level);
  // 把角色直接放在挡板左侧接触附近（Q 坐标）
  const cw = input.character.w;
  const s: ReturnType<typeof initialState> = {
    tick: 0,
    x: 400 * 1000 - cw - 4 * 1000, // 距扩张左边 4px
    y: 560 * 1000 - input.character.h,
    vy: 0,
    grounded: true,
    support: 'ground',
  };
  const r = transition(input, s, RIGHT);
  assert.equal(r.ok, false);
  if (r.ok) throw new Error('should block');
  assert.equal(r.reason, 'barrier');
  assert.equal(r.barrierId, 'gate');
  assert.ok(r.segment.x1 > r.segment.x0);
});

test('挡板收回时同一动作可以通过', () => {
  const level: LevelFile = makeLevel({
    timeLimit: 3,
    barriers: [
      {
        id: 'gate', x: 400, y: 300, w: 24, h: 260,
        schedule: { period: 10, phase: 0, activeWindows: [{ start: 9, end: 10 }] },
      },
    ],
  });
  const input = resolveLevel(level);
  const cw = input.character.w;
  const s = {
    tick: 0,
    x: 400 * 1000 - cw - 4 * 1000,
    y: 560 * 1000 - input.character.h,
    vy: 0,
    grounded: true,
    support: 'ground',
  };
  const r = transition(input, s, RIGHT);
  assert.ok(r.ok, '窗口外（t=0 不在 [9,10)）不应阻挡');
});

test('从空中落到台面会正确着陆并绑定支撑', () => {
  const input = resolveLevel(makeLevel());
  const s: SimState = {
    tick: 0,
    x: 100 * 1000,
    y: 400 * 1000, // 台面顶 560，角色在上方
    vy: 10000,
    grounded: false,
    support: null,
  };
  let cur: SimState = s;
  let landed = false;
  for (let i = 0; i < 60; i++) {
    const r = transition(input, cur, WAIT);
    assert.ok(r.ok);
    if (!r.ok) throw new Error('blocked unexpectedly');
    cur = r.state;
    if (cur.grounded && cur.support === 'ground') {
      landed = true;
      assert.equal(cur.y + input.character.h, 560 * 1000);
      break;
    }
  }
  assert.ok(landed, '应当落到地面');
});

test('replay 与搜索转移同一函数：合法序列产出逐帧状态且不抛错', () => {
  const input = resolveLevel(makeLevel());
  const actions: Action[] = [];
  for (let i = 0; i < 30; i++) actions.push(i % 8 === 0 ? { dir: 1, jump: 1 } : RIGHT);
  const frames = replay(input, actions);
  assert.equal(frames.length, actions.length + 1);
  assert.equal(frames.at(-1)!.tick, actions.length);
});

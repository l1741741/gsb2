import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GameState, StaticLevel, Direction } from '../src/types.ts';
import { Tile, Direction as Dir } from '../src/types.ts';
import { parseLevel, LEVELS } from '../src/levels.ts';
import {
  advanceTurn,
  createInitialState,
  replayTurn,
  refreshMechanisms,
  boxAt,
} from '../src/engine.ts';
import { GameSession } from '../src/game.ts';

const DIRS = [Dir.Up, Dir.Down, Dir.Left, Dir.Right];

function level(index: number): StaticLevel {
  return parseLevel(LEVELS[index]);
}

function findDoorId(lv: StaticLevel): string {
  return [...lv.doors.keys()][0];
}

function plateGroup(lv: StaticLevel): string {
  return [...lv.plates.keys()][0];
}

/** 回放轨迹，逐步校验玩家与任何箱子都不共格 */
function assertNoOverlapAtEveryStep(trace: { kind: string; actorId: string; to: { x: number; y: number } }[]): void {
  const player = { x: -1, y: -1 };
  const boxes = new Map<string, { x: number; y: number }>();
  for (const step of trace) {
    if (step.kind !== 'move') continue;
    if (step.actorId === 'player') {
      player.x = step.to.x;
      player.y = step.to.y;
    } else {
      boxes.set(step.actorId, { x: step.to.x, y: step.to.y });
    }
    for (const b of boxes.values()) {
      assert.ok(
        !(b.x === player.x && b.y === player.y),
        `轨迹中出现共格：玩家 (${player.x},${player.y}) 与箱子 (${b.x},${b.y})`,
      );
    }
  }
}

test('关卡解析：尺寸、目标与初始布局正确', () => {
  const lv = level(0);
  assert.equal(lv.width, 9);
  assert.equal(lv.height, 8);
  assert.equal(lv.goals.length, 1);
  assert.equal(lv.boxStarts.length, 1);
  assert.equal(lv.tiles[4][3], Tile.Ice);
  assert.equal(lv.tiles[3][6], Tile.Bumper);
});

test('规则1：撞墙不动，不产生位移，角色与墙/箱子不共格', () => {
  const lv = level(0);
  const s0 = createInitialState(lv);
  // 玩家在 (2,4)，左边 (1,4) 是冰、再左 (0,4) 是墙
  const r = advanceTurn(lv, s0, Dir.Left);
  assert.equal(r.moved, true);
  assert.equal(r.state.player.x, 1); // 滑到冰上后下一步撞墙，停在 (1,4)
  assert.equal(r.state.player.y, 4);
  for (const b of r.state.boxes) {
    assert.ok(!(b.x === r.state.player.x && b.y === r.state.player.y));
  }
  assertNoOverlapAtEveryStep(r.trace);
});

test('规则1：普通地面上推箱只推一格即停，玩家不进入箱子格', () => {
  const lv = level(0);
  const s0 = createInitialState(lv);
  // 玩家 (2,4)，箱子 (4,4) 普通地面：人 (2)->(3)冰，推箱 (4)->(5)普通地，人停 (4)
  const r = advanceTurn(lv, s0, Dir.Right);
  const box = r.state.boxes[0];
  assert.equal(box.x, 5);
  assert.equal(box.y, 4);
  assert.equal(r.state.player.x, 4);
  assertNoOverlapAtEveryStep(r.trace);
});

test('规则1：冰面上推箱，整条链沿冰一起滑行直到挡板停住', () => {
  // 玩家与箱子都在冰上起步，右侧挡板；挡板是可进入的停止格。
  // X/P 所在格解析后默认是地板，这里显式覆盖为冰以构造“全冰道”。
  const lv = parseLevel({
    id: 'ice-chain',
    name: 't',
    rows: ['##########', '#..P~~X~^#', '#.......G#'],
  });
  lv.tiles[1][3] = Tile.Ice; // 玩家起点冰
  lv.tiles[1][6] = Tile.Ice; // 箱子起点冰
  const s0 = createInitialState(lv);
  const r = advanceTurn(lv, s0, Dir.Right);
  // 箱：(6)冰->(7)冰->(8)挡板停；玩家沿冰跟随，最终停 (7)
  assert.equal(r.state.boxes[0].x, 8);
  assert.equal(r.state.boxes[0].y, 1);
  assert.equal(r.state.player.x, 7);
  assert.equal(r.state.player.y, 1);
  assertNoOverlapAtEveryStep(r.trace);
  // 挡板可进入、不是墙
  assert.equal(lv.tiles[1][8], Tile.Bumper);
});

test('规则1：滑行经过普通地面即停，冰面续滑，挡板停滑（规则一致）', () => {
  const lv = level(0);
  const s0 = createInitialState(lv);
  // 向上：(2,4) 冰 -> (2,3) 冰 -> (2,2) 普通地面，停
  const r = advanceTurn(lv, s0, Dir.Up);
  assert.equal(r.state.player.x, 2);
  assert.equal(r.state.player.y, 2);
  assert.equal(r.trace.at(-1)!.kind, 'stop');
  // 所有移动步逐格发生，没有跳跃
  for (const step of r.trace.filter((t) => t.kind === 'move')) {
    assert.ok(Math.abs(step.to.x - step.from.x) + Math.abs(step.to.y - step.from.y) === 1);
  }
});

test('规则1：被箱子正面挡住且箱子无路可走时整回合不动', () => {
  // 玩家、箱子在同一行，箱子右侧紧邻墙（列 3 是墙）；G 放在第二行不影响推动
  const lv = parseLevel({
    id: 't-block',
    name: 't',
    rows: ['######', '#PX###', '#...G#', '######'],
  });
  const s0 = createInitialState(lv);
  const r = advanceTurn(lv, s0, Dir.Right);
  assert.equal(r.moved, false);
  assert.deepEqual({ x: r.state.player.x, y: r.state.player.y }, { x: 1, y: 1 });
  assert.deepEqual({ x: r.state.boxes[0].x, y: r.state.boxes[0].y }, { x: 2, y: 1 });
});

test('规则2：开关由重量触发，箱子离板且无人时立即松开', () => {
  const lv = level(1);
  let s = createInitialState(lv);
  const g = plateGroup(lv);
  const doorId = findDoorId(lv);
  assert.equal(s.platesActive[g], false);
  assert.equal(s.doorsOpen[doorId], false);

  // 第一次右：沿冰滑行，把箱从 (7,6) 推到 (8,6)，玩家停 (7,6)
  s = advanceTurn(lv, s, Dir.Right).state;
  assert.equal(s.platesActive[g], false);
  // 第二次右：箱 (8)->(9) 开关板，玩家 (7)->(8)，板被箱占用 -> 激活、门开
  s = advanceTurn(lv, s, Dir.Right).state;
  assert.equal(s.platesActive[g], true);
  assert.equal(s.doorsOpen[doorId], true);
  const plateCell = lv.plates.get(g)![0];
  assert.ok(s.boxes.some((b) => b.x === plateCell.x && b.y === plateCell.y), '箱子应压在开关板上');

  // 玩家向上离开 (8,6)，箱仍在板 (9,6)，门保持开
  s = advanceTurn(lv, s, Dir.Up).state;
  assert.equal(s.platesActive[g], true, '箱仍压着板');
  assert.equal(s.doorsOpen[doorId], true);
});

test('规则2：把箱子推离开关后，开关松开且无人门格时门关闭', () => {
  const lv = level(1);
  let s = createInitialState(lv);
  const g = plateGroup(lv);
  const doorId = findDoorId(lv);
  s = advanceTurn(lv, s, Dir.Right).state;
  s = advanceTurn(lv, s, Dir.Right).state; // 箱上板，门开
  assert.equal(s.doorsOpen[doorId], true);
  // 玩家绕到箱子左侧 (8,6)：先上再左再下
  s = advanceTurn(lv, s, Dir.Up).state; // (8,5)
  s = advanceTurn(lv, s, Dir.Right).state; // (9,5)
  s = advanceTurn(lv, s, Dir.Down).state; // 玩家 (9,6) 推箱：箱 (9,6)->(9,7)普通地
  // 板 (9,6) 此刻被玩家占用 -> 仍激活
  assert.equal(s.platesActive[g], true, '玩家接替箱子压在板上');
  // 玩家再离开板格
  s = advanceTurn(lv, s, Dir.Up).state; // (9,5)
  assert.equal(s.platesActive[g], false, '板上已无对象，开关松开');
  assert.equal(s.doorsOpen[doorId], false, '门格无人，门正常关闭');
});

test('规则2：门要关但仍被占用时让开，绝不把对象夹进墙', () => {
  // 专用布局：板 (2,2)、门 (4,2)；G 仅满足解析器
  const lv = parseLevel({
    id: 't-crush',
    name: 't',
    rows: [
      '#########',
      '#......G#',
      '#.1.a...#',
      '#...X...#',
      '#...P...#',
      '#########',
    ],
  });
  let s = createInitialState(lv);
  const doorId = findDoorId(lv);
  const group = plateGroup(lv);

  // 阶段一：箱子压在板 (2,2)，门打开
  s.boxes[0].x = 2;
  s.boxes[0].y = 2;
  s.player.x = 4;
  s.player.y = 2; // 玩家站在门格
  refreshMechanisms(lv, s);
  assert.equal(s.platesActive[group], true);
  assert.equal(s.doorsOpen[doorId], true);

  // 阶段二：箱子被挪走、板已松开，但玩家仍占着门格 -> 门必须让开
  s.boxes[0].x = 2;
  s.boxes[0].y = 1; // 箱离板
  refreshMechanisms(lv, s);
  assert.equal(s.platesActive[group], false, '箱子离板，开关松开');
  assert.equal(s.doorsOpen[doorId], true, '玩家仍在门格，门让开不夹人');
  assert.notEqual(lv.tiles[s.player.y][s.player.x], Tile.Wall);

  // 阶段三：玩家离开门格后刷新，门正常关闭
  s.player.x = 4;
  s.player.y = 3;
  refreshMechanisms(lv, s);
  assert.equal(s.doorsOpen[doorId], false, '门格已空，门正常关闭');

  // 阶段四：箱子占门格时同理让开（不能把箱子夹进墙）
  s.boxes[0].x = 4;
  s.boxes[0].y = 2;
  refreshMechanisms(lv, s);
  assert.equal(s.doorsOpen[doorId], true, '箱子占门格，门同样让开');
  s.boxes[0].x = 4;
  s.boxes[0].y = 3;
  refreshMechanisms(lv, s);
  assert.equal(s.doorsOpen[doorId], false, '箱子离开后门关闭');
});

test('规则2：门关闭时与墙等价，玩家无法穿过', () => {
  const lv = level(1);
  const s0 = createInitialState(lv);
  const doorId = findDoorId(lv);
  assert.equal(s0.doorsOpen[doorId], false);
  // 门在 (5,4)，把玩家放到门正下方 (5,5)
  s0.player.x = 5;
  s0.player.y = 5;
  const r = advanceTurn(lv, s0, Dir.Up);
  assert.equal(r.moved, false, '关门等同墙，回合无位移');
  assert.equal(r.state.player.y, 5);
});

test('规则3：一次按键一个回合，停稳前的轨迹完整记录', () => {
  const session = new GameSession(LEVELS[0]);
  const record = session.press(Dir.Up);
  assert.equal(session.state.turnCount, 1);
  assert.equal(record.before.turnCount, 0);
  assert.equal(record.after.turnCount, 1);
  assert.ok(record.trace.length >= 3); // 至少 2 次 move + stop
});

test('规则3：撤销回到动作前的完整状态，含门与开关', () => {
  const session = new GameSession(LEVELS[1]);
  const before = structuredClone(session.state);
  session.press(Dir.Right); // 箱子上板，门打开
  assert.notDeepEqual(session.state, before);
  session.undo();
  assert.deepEqual(session.state, before);
  assert.equal(session.state.turnCount, 0);
  assert.equal(session.canUndo, false);
});

test('规则3：连续撤销可回到开局，撤销后可重新走出不同路线', () => {
  const session = new GameSession(LEVELS[0]);
  session.press(Dir.Up);
  session.press(Dir.Left);
  session.undo();
  session.undo();
  const fresh = createInitialState(session.level);
  assert.deepEqual(session.state, fresh);
  const again = session.press(Dir.Right);
  assert.equal(again.before.turnCount, 0);
});

test('规则4：重开清空历史与胜利状态', () => {
  const lv = level(0);
  const session = new GameSession(LEVELS[0]);
  // BFS 最短解为两回合“右、右”：先把箱推到 (5,4)，再沿冰续推到目标 (7,4)
  session.press(Dir.Right);
  session.press(Dir.Right);
  assert.equal(session.state.won, true);
  session.restart();
  assert.equal(session.state.won, false);
  assert.equal(session.state.turnCount, 0);
  assert.equal(session.canUndo, false);
  assert.deepEqual(session.state, createInitialState(lv));
});

test('规则4：replayTurn 逐格重放与现场推进的最终状态完全一致', () => {
  const lv = level(1);
  const inputs: Direction[] = [Dir.Right, Dir.Up, Dir.Up, Dir.Left, Dir.Up, Dir.Right, Dir.Down];
  let live = createInitialState(lv);
  let replay = createInitialState(lv);
  for (const d of inputs) {
    const result = advanceTurn(lv, live, d);
    replay = replayTurn(lv, replay, result.trace);
    live = result.state;
    assert.deepEqual(replay, live, `方向 ${d} 后重放与现场状态不一致`);
  }
});

test('规则4：会话回放帧序列最终状态等于当前状态，且门/开关中途状态被保留', () => {
  const session = new GameSession(LEVELS[1]);
  session.press(Dir.Right);
  session.press(Dir.Right); // 第二次把箱顶上板，门打开
  const frames = session.replayFrames();
  const doorId = findDoorId(session.level);
  assert.ok(frames.some((f) => f.state.doorsOpen[doorId] === true), '回放中应出现门打开的帧');
  const last = frames.at(-1)!.state;
  assert.deepEqual(last, session.state);
});

test('规则4：完整通关后的回放全程状态合法，且末帧与现场逐格一致', () => {
  const lv = level(1);
  const session = new GameSession(LEVELS[1]);
  // 沿 BFS 风格路线推进，制造包含开门、压板、穿越门格的完整历史
  const inputs: Direction[] = [
    Dir.Right, Dir.Right, Dir.Up, Dir.Up, Dir.Up, Dir.Up, Dir.Up,
    Dir.Left, Dir.Up, Dir.Right, Dir.Right,
  ];
  for (const d of inputs) session.press(d);
  const frames = session.replayFrames();

  // 每一帧都满足：玩家与箱子不共格、实体在可通行格上、末帧等于现场
  for (const f of frames) {
    for (const b of f.state.boxes) {
      assert.ok(!(b.x === f.state.player.x && b.y === f.state.player.y), '回放帧出现共格');
      const tile = lv.tiles[b.y][b.x];
      assert.notEqual(tile, Tile.Wall, '箱子被回放进墙');
    }
    const pt = lv.tiles[f.state.player.y][f.state.player.x];
    assert.notEqual(pt, Tile.Wall, '玩家被回放进墙');
  }
  assert.deepEqual(frames.at(-1)!.state, session.state);
  // 回放是纯函数：再生成一次必须逐帧完全相同（不依赖时间/帧率）
  const again = session.replayFrames();
  assert.equal(again.length, frames.length);
  for (let i = 0; i < frames.length; i += 1) {
    assert.deepEqual(again[i].state, frames[i].state);
  }
});

test('规则4：逐步回放对任意随机输入序列都与现场逐格一致', () => {
  const lv = level(1);
  // 固定伪随机序列，保证可复现
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let live = createInitialState(lv);
  let replay = createInitialState(lv);
  for (let i = 0; i < 30; i += 1) {
    const d = DIRS[Math.floor(rand() * DIRS.length)];
    const result = advanceTurn(lv, live, d);
    replay = replayTurn(lv, replay, result.trace);
    live = result.state;
    assert.deepEqual(replay, live);
    assertNoOverlapAtEveryStep(result.trace);
  }
});

test('成功判定：所有停靠格被箱子覆盖才胜利，玩家停靠不算', () => {
  const lv = parseLevel({
    id: 't-win',
    name: 't',
    rows: ['#####', '#GXP#', '#####'],
  });
  let s = createInitialState(lv);
  assert.equal(s.won, false);
  s = advanceTurn(lv, s, Dir.Left).state; // 向左推箱上 G
  assert.equal(s.won, true);
  // 玩家站在原箱位 (2,1)，并未占 G，胜利只由箱子决定
  assert.equal(s.player.x, 2);
});

test('成功判定：多个停靠格只覆盖一个时不胜利', () => {
  const lv = parseLevel({
    id: 't-win2',
    name: 't',
    rows: [
      '#######',
      '#P.X.G#',
      '#..X.G#',
      '#######',
    ],
  });
  const s0 = createInitialState(lv);
  const r = advanceTurn(lv, s0, Dir.Right); // 只推了上面的箱子
  assert.equal(r.won, false);
  assert.equal(r.state.boxes.length, 2);
});

test('关卡合法性：未知字符、缺起点、箱少于点、有板无门都会报错', () => {
  assert.throws(() => parseLevel({ id: 'bad', name: 'b', rows: ['###', '#X#', '###'] }));
  assert.throws(() => parseLevel({ id: 'bad', name: 'b', rows: ['###', '#P#', '###'] }));
  assert.throws(() =>
    parseLevel({ id: 'bad', name: 'b', rows: ['#####', '#PX?#', '#####'] }),
  );
  assert.throws(() =>
    parseLevel({ id: 'bad', name: 'b', rows: ['######', '#PX1G#', '######'] }),
  );
});

/** BFS 求解器：枚举回合方向，返回通关输入序列；找不到返回 null */
function solve(lv: StaticLevel, cap = 200_000): Direction[] | null {
  const start = createInitialState(lv);
  const key = (s: GameState): string =>
    `${s.player.x},${s.player.y}|${s.boxes
      .map((b) => `${b.x},${b.y}`)
      .sort()
      .join(';')}|${Object.values(s.doorsOpen).map(Number).join('')}`;
  const queue: { state: GameState; path: Direction[] }[] = [{ state: start, path: [] }];
  const seen = new Set<string>([key(start)]);
  let processed = 0;
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.state.won) return node.path;
    if (processed++ > cap) return null;
    for (const d of DIRS) {
      const r = advanceTurn(lv, node.state, d);
      if (!r.moved) continue;
      const k = key(r.state);
      if (seen.has(k)) continue;
      seen.add(k);
      queue.push({ state: r.state, path: [...node.path, d] });
    }
  }
  return null;
}

test('关卡一可通关（BFS 自动求解）', () => {
  const lv = level(0);
  const path = solve(lv);
  assert.ok(path, '关卡一应存在通关路线');
  let s = createInitialState(lv);
  for (const d of path!) s = advanceTurn(lv, s, d).state;
  assert.equal(s.won, true);
});

test('关卡二可通关，且必须靠箱子持续压住开关保持门开启', () => {
  const lv = level(1);
  const path = solve(lv);
  assert.ok(path, '关卡二应存在通关路线');
  let s = createInitialState(lv);
  const group = plateGroup(lv);
  const doorId = findDoorId(lv);
  const doorAt = lv.doors.get(doorId)!;
  let everHeldByBox = false;
  let passedDoorCell = false;
  for (const d of path!) {
    s = advanceTurn(lv, s, d).state;
    const plateCell = lv.plates.get(group)![0];
    const boxOnPlate = s.boxes.some((b) => b.x === plateCell.x && b.y === plateCell.y);
    if (boxOnPlate && s.doorsOpen[doorId]) everHeldByBox = true;
    if (s.player.x === doorAt.x && s.player.y === doorAt.y) passedDoorCell = true;
  }
  assert.equal(s.won, true);
  assert.equal(everHeldByBox, true, '通关过程中必须有箱子压开关保持门开');
  assert.equal(passedDoorCell, true, '通关路线必须穿过门格，门是必经通道');

  // 强性质：若门被强制永远关闭（开关失效），BFS 应找不到任何通关路线
  const start = createInitialState(lv);
  for (const id of lv.doors.keys()) start.doorsOpen[id] = false;
  const fkey = (x: GameState): string =>
    `${x.player.x},${x.player.y}|${x.boxes.map((b) => `${b.x},${b.y}`).sort().join(';')}`;
  const fq: GameState[] = [start];
  const fseen = new Set<string>([fkey(start)]);
  let forcedWin = false;
  let guard = 0;
  while (fq.length > 0 && guard++ < 400_000) {
    const st = fq.shift()!;
    if (st.won) { forcedWin = true; break; }
    for (const d of DIRS) {
      const r = advanceTurn(lv, st, d);
      for (const id of lv.doors.keys()) r.state.doorsOpen[id] = false; // 强制关门
      if (!r.moved) continue;
      const k = fkey(r.state);
      if (fseen.has(k)) continue;
      fseen.add(k);
      fq.push(r.state);
    }
  }
  assert.equal(forcedWin, false, '门永远关闭时关卡二应无解，证明门必须被箱子保持开启');
});

test('箱子不能被推到玩家所在格（无共格不变量）', () => {
  const lv = parseLevel({
    id: 't-inv',
    name: 't',
    rows: [
      '#####',
      '#..G#',
      '#.X.#',
      '#.P.#',
      '#####',
    ],
  });
  let s = createInitialState(lv);
  for (const d of DIRS) {
    const r = advanceTurn(lv, s, d);
    for (const b of r.state.boxes) {
      assert.ok(!(b.x === r.state.player.x && b.y === r.state.player.y), `方向 ${d} 后出现共格`);
    }
  }
  const seq: Direction[] = [Dir.Up, Dir.Right, Dir.Up, Dir.Left, Dir.Down, Dir.Left];
  s = createInitialState(lv);
  for (const d of seq) {
    s = advanceTurn(lv, s, d).state;
    for (const b of s.boxes) {
      assert.ok(!(b.x === s.player.x && b.y === s.player.y));
    }
    assert.ok(!boxAt(s, s.player.x, s.player.y), '玩家格上永远没有箱子');
  }
});

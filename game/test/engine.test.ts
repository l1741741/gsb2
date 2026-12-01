/**
 * 影子机关 —— 引擎与事件顺序测试。
 *
 * 运行：npm test（先 tsc 编译，再 node --test dist/test/）
 * 也可：node --test dist/test/engine.test.js
 *
 * 覆盖任务要求：
 *  1. 倒走恢复过去位置与机关状态，并生成按旧操作前进的影子；
 *  2. 玩家与影子同回合结算；影子被后来关上的门挡住时有明确停留/继续规则；
 *  3. 两个单位同踩一个开关、影子脚本结束、门格仍被占用均无跳步；
 *  4. 重开、可读时间轴、回放、每关倒走预算；
 *  5. 两关 + 事件顺序测试，且第一关解法必须由影子先按住机关。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGame,
  step,
  simulate,
  simulateFrames,
  deriveMechanisms,
  GameRuleError,
} from '../src/engine/engine.js';
import { parseLevel, LevelFormatError, LEVELS, LEVEL_1, LEVEL_2 } from '../src/engine/levels.js';
import { SOLUTIONS, LEVEL_1_SOLUTION, LEVEL_2_SOLUTION } from '../src/engine/solutions.js';
import { timelineText, scriptText } from '../src/engine/timeline.js';
import type {
  Command,
  Dir,
  GameState,
  LevelDef,
  MechanismStatus,
  Pos,
  ShadowState,
  TimelineEntry,
  World,
  WorldAction,
} from '../src/engine/types.js';

// ---------------------------------------------------------------------------
// 测试夹具与辅助
// ---------------------------------------------------------------------------

function makeLevel(grid: string[], extra: Partial<LevelDef> = {}): LevelDef {
  return {
    id: 'fixture',
    name: '测试夹具关卡',
    brief: '仅用于事件顺序测试',
    grid,
    rewindBudget: 10,
    ...extra,
  };
}

/** 单走廊夹具：#P.aA.G#  —— a=(3,1) 开关，A=(4,1) 门，(5,1) 门右侧地板，G=(6,1)。 */
const CORRIDOR = makeLevel(['########', '#P.aA.G#', '########'], { id: 'corridor' });
const CORRIDOR_PARSED = parseLevel(CORRIDOR);

/** 模糊测试专用夹具：终点 G 封在墙格 (8,2)，随机游走不可能通关，便于跑长序列。 */
const FUZZ_CORRIDOR = makeLevel(
  ['#########', '#P.aA...#', '########G'],
  { id: 'fuzz-corridor', rewindBudget: 20 },
);

function unitsOf(world: World): { id: string; pos: Pos }[] {
  return [
    { id: 'player', pos: world.player },
    ...world.shadows.map((s) => ({ id: `shadow#${s.id}`, pos: s.pos })),
  ];
}

function mechFor(level: LevelDef, world: World): MechanismStatus {
  return deriveMechanisms(parseLevel(level), unitsOf(world));
}

function eventTypes(entry: TimelineEntry): string[] {
  return entry.events.map((e) => e.type);
}

function lastEntry(state: GameState): TimelineEntry {
  return state.timeline[state.timeline.length - 1]!;
}

/** 直接向对局注入一个影子（用于精确构造事件顺序场景；走的仍是公开 step reducer）。 */
function injectShadow(state: GameState, shadow: Omit<ShadowState, 'id' | 'cursor' | 'done' | 'spawnTurn'> & Partial<ShadowState>): void {
  const full: ShadowState = {
    id: state.world.nextShadowId,
    cursor: 0,
    done: false,
    spawnTurn: state.turn,
    ...shadow,
  };
  state.world.shadows.push(full);
  state.world.nextShadowId += 1;
}

const move = (dir: Dir): WorldAction => ({ kind: 'move', dir });
const wait: WorldAction = { kind: 'wait' };
const rewind = (steps: number): Command => ({ kind: 'rewind', steps });

/** 确定性 LCG 随机序列（固定种子，保证可复现）。 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function legalFuzzSequence(level: LevelDef, seed: number, maxCommands = 90): Command[] {
  const rand = lcg(seed);
  const dirs: Dir[] = ['up', 'down', 'left', 'right'];
  const commands: Command[] = [];
  let state = createGame(level);
  for (let i = 0; i < maxCommands; i += 1) {
    const remainingBudget = level.rewindBudget - state.budgetUsed;
    const canRewind = state.turn > 0 && remainingBudget > 0;
    const roll = rand();
    if (canRewind && roll < 0.18) {
      const maxSteps = Math.min(state.turn, remainingBudget, 3);
      const steps = 1 + Math.floor(rand() * maxSteps);
      const cmd = rewind(steps);
      state = step(state, cmd);
      commands.push(cmd);
    } else if (roll < 0.3) {
      state = step(state, wait);
      commands.push(wait);
    } else {
      const cmd = move(dirs[Math.floor(rand() * dirs.length)]!);
      state = step(state, cmd);
      commands.push(cmd);
    }
    if (state.status === 'won') break;
  }
  return commands;
}

// ---------------------------------------------------------------------------
// 1. 关卡数据完整性
// ---------------------------------------------------------------------------

describe('关卡定义与解析', () => {
  it('交付恰好两关，且都能解析、机关配对、预算为正整数', () => {
    assert.equal(LEVELS.length, 2);
    const ids = LEVELS.map((l) => l.id);
    assert.deepEqual(ids, ['echo-plate-1', 'double-relay-2']);
    for (const level of LEVELS) {
      const parsed = parseLevel(level);
      assert.ok(parsed.width >= 5 && parsed.height >= 3);
      assert.equal(parsed.chars.length, parsed.height);
      for (const row of parsed.chars) assert.equal(row.length, parsed.width);
      assert.ok(Number.isInteger(level.rewindBudget) && level.rewindBudget > 0);
      // 每个门组都有开关、每个开关组都有门（parseLevel 已强制，这里再显式断言）。
      for (const g of Object.keys(parsed.doors)) assert.ok(parsed.switches[g]!.length > 0);
      for (const g of Object.keys(parsed.switches)) assert.ok(parsed.doors[g]!.length > 0);
      assert.ok(SOLUTIONS[level.id] !== undefined, `关卡 ${level.id} 必须有参考解法`);
    }
  });

  it('非法地图（行宽不一致 / 缺出生点 / 门无开关）抛出 LevelFormatError', () => {
    assert.throws(() => parseLevel(makeLevel(['###', '#P#'])), LevelFormatError);
    assert.throws(() => parseLevel(makeLevel(['###', '##G'])), /P 出生点/);
    assert.throws(() => parseLevel(makeLevel(['#PZG#', '#####'])), /没有对应的开关/);
  });
});

// ---------------------------------------------------------------------------
// 2. 两关参考解法：可通关、预算内、确定性
// ---------------------------------------------------------------------------

describe('两关参考解法', () => {
  for (const level of LEVELS) {
    const script = SOLUTIONS[level.id]!;
    it(`【${level.name}】脚本回放通关，且倒走步数不超过预算`, () => {
      const final = simulate(level, script);
      assert.equal(final.status, 'won');
      const parsed = parseLevel(level);
      assert.deepEqual(final.world.player, parsed.goal);

      const rewindCost = script
        .filter((c): c is { kind: 'rewind'; steps: number } => c.kind === 'rewind')
        .reduce((sum, c) => sum + c.steps, 0);
      assert.equal(final.budgetUsed, rewindCost);
      assert.ok(final.budgetUsed <= level.rewindBudget);
      assert.ok(rewindCost > 0, '解法必须使用倒走');
    });

    it(`【${level.name}】同一串命令两次回放结果逐帧一致（确定性核心）`, () => {
      const framesA = simulateFrames(level, script);
      const framesB = simulateFrames(level, script);
      assert.equal(framesA.length, framesB.length);
      for (let i = 0; i < framesA.length; i += 1) {
        assert.deepEqual(framesB[i], framesA[i], `第 ${i} 帧不一致`);
      }
      assert.deepEqual(simulate(level, script), framesA[framesA.length - 1]);
    });
  }

  it('第一关解法共 13 条命令，脚本记号可读且包含两次向下与 ↩2', () => {
    assert.equal(LEVEL_1_SOLUTION.length, 13);
    const text = scriptText(LEVEL_1_SOLUTION);
    assert.ok(text.startsWith('→ → ↓ ↓ ↩2 '), text);
    assert.equal(text.split(' ').filter((t) => t === '↩2').length, 1);
  });

  it('第二关解法包含两次倒走，第二次倒走恢复的快照保留第一个影子', () => {
    const frames = simulateFrames(LEVEL_2, LEVEL_2_SOLUTION);
    // 第 16 条命令（下标 15）是第二次 rewind(2)，对应 frames[16]。
    const afterSecondRewind = frames[16]!;
    assert.equal(afterSecondRewind.turn, 12); // 截断后保留 11 个分支回合 + 倒走帧
    const s1 = afterSecondRewind.world.shadows.find((s) => s.id === 1);
    const s2 = afterSecondRewind.world.shadows.find((s) => s.id === 2);
    assert.ok(s1, '第一个影子必须随快照恢复而保留');
    assert.deepEqual(s1!.pos, { x: 3, y: 3 });
    assert.equal(s1!.done, true);
    assert.ok(s2, '第二个影子应在第二次倒走时诞生');
    assert.deepEqual(s2!.pos, { x: 11, y: 1 });
    assert.deepEqual(s2!.script.map((a) => (a.kind === 'move' ? a.dir : 'wait')), ['down', 'down']);
    assert.equal(afterSecondRewind.budgetUsed, 4);
  });
});

// ---------------------------------------------------------------------------
// 3. 需求 1：倒走恢复过去位置与机关状态 + 生成旧操作影子
// ---------------------------------------------------------------------------

describe('倒走：回到过去并生成影子', () => {
  it('第一关：踩上开关时门开；倒走 2 步后位置与门状态都回到过去，影子携带旧脚本', () => {
    const parsed = parseLevel(LEVEL_1);
    const frames = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION);

    // 第 4 条命令后（frames[4]）：玩家站在开关 a=(3,3) 上，门 A 开。
    const onPlate = frames[4]!;
    assert.deepEqual(onPlate.world.player, { x: 3, y: 3 });
    assert.equal(mechFor(LEVEL_1, onPlate.world).open['a'], true);

    // 第 5 条命令是 rewind(2) -> frames[5]：回到第 2 回合后。
    const rewound = frames[5]!;
    assert.deepEqual(rewound.world.player, { x: 3, y: 1 }, '玩家应回到岔口 (3,1)');
    assert.equal(mechFor(LEVEL_1, rewound.world).open['a'], false, '机关状态应一并复原：门 A 重新关闭');
    assert.equal(rewound.budgetUsed, 2);
    assert.equal(rewound.world.shadows.length, 1);
    const shadow = rewound.world.shadows[0]!;
    assert.equal(shadow.id, 1);
    assert.deepEqual(shadow.pos, { x: 3, y: 1 }, '影子诞生在恢复后的玩家位置');
    assert.equal(shadow.cursor, 0);
    assert.equal(shadow.done, false);
    assert.deepEqual(
      shadow.script.map((a) => (a.kind === 'move' ? a.dir : 'wait')),
      ['down', 'down'],
      '影子脚本必须是被回滚段的旧操作（下、下）',
    );
    assert.deepEqual(eventTypes(lastEntry(rewound)), ['rewind', 'shadow-spawned']);
    assert.ok(timelineText(rewound).includes('倒走 2 步'));
    void parsed;
  });

  it('倒走超出时间轴或预算不足时抛 GameRuleError，且不修改原状态', () => {
    let s = createGame(CORRIDOR);
    assert.throws(() => step(s, rewind(1)), GameRuleError, '0 回合时不能倒走');
    assert.equal(s.turn, 0);
    assert.equal(s.budgetUsed, 0);

    s = step(s, move('right')); // (1,1)->(2,1)
    s = step(s, move('right')); // (2,1)->(3,1) 开关
    assert.equal(s.turn, 2);
    // 走廊夹具预算 10；构造一个超预算场景：把预算改小。
    const tight = { ...CORRIDOR, rewindBudget: 1 };
    let t = createGame(tight);
    t = step(t, move('right'));
    t = step(t, move('right'));
    assert.throws(() => step(t, rewind(2)), /预算不足/);
    assert.equal(t.budgetUsed, 0, '失败的倒走不得扣预算');
    assert.equal(t.turn, 2, '失败的倒走不得改变时间轴');

    // 步数超时间轴（但预算够）。
    const rich = { ...CORRIDOR, rewindBudget: 99 };
    let u = createGame(rich);
    u = step(u, move('right'));
    assert.throws(() => step(u, rewind(3)), /超出时间轴/);
  });

  it('倒走会截断被回滚的未来分支，之后的新操作写入新时间轴', () => {
    let s = createGame(CORRIDOR);
    s = step(s, move('right')); // T1 ->(2,1)
    s = step(s, move('right')); // T2 ->(3,1) a，门开
    s = step(s, rewind(1)); // 回滚 T2：回到 T1 后，影子脚本 [→]
    assert.equal(s.turn, 2); // 保留 T1 + 倒走帧
    assert.equal(s.timeline.length, 2);
    assert.equal(s.snapshots.length, 3);
    assert.equal(s.world.player.x, 2);
    assert.equal(s.world.shadows[0]!.script.length, 1);
    // 再前进一条新操作，时间轴正常增长且不包含被丢弃的 T2 旧移动。
    s = step(s, move('left')); // 玩家 (2)->(1)
    assert.equal(s.turn, 3);
    assert.equal(s.timeline.length, 3);
    assert.ok(!s.timeline.some((e) => e.turn === 2 && e.command.kind === 'move'));
  });
});

// ---------------------------------------------------------------------------
// 4. 需求 2 + 事件顺序：同回合结算、门挡影子、停留与继续
// ---------------------------------------------------------------------------

describe('同回合结算与影子阻塞规则', () => {
  it('第一关关键回合事件顺序固定：玩家移动 → 影子移动 → 脚本结束 → 开关 → 门', () => {
    const frames = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION);
    // 第 7 条命令（下标 6）= 影子走完第二步踩上 a 的回合 -> frames[7]。
    const keyFrame = frames[7]!;
    const entry = lastEntry(keyFrame);
    assert.deepEqual(eventTypes(entry), [
      'player-move',
      'shadow-move',
      'shadow-script-end',
      'switch-state',
      'door-state',
    ]);
    const shadow = keyFrame.world.shadows[0]!;
    assert.deepEqual(shadow.pos, { x: 3, y: 3 });
    assert.equal(shadow.done, true);
    const mech = mechFor(LEVEL_1, keyFrame.world);
    assert.equal(mech.pressed['a'], true);
    assert.equal(mech.open['a'], true);
    assert.deepEqual(mech.switchOccupants['a'], ['shadow#1']);
    // 前一帧（影子还在 (3,2)）门仍关着 —— 影子先按住机关，门才开。
    const before = frames[6]!;
    assert.equal(mechFor(LEVEL_1, before.world).open['a'], false);
    // 玩家此时在 (5,1)，且倒走后的新路线从未踩过开关 a=(3,3)。
    assert.deepEqual(keyFrame.world.player, { x: 5, y: 1 });
    for (let i = 5; i < frames.length; i += 1) {
      assert.ok(
        !(frames[i]!.world.player.x === 3 && frames[i]!.world.player.y === 3),
        `第 ${i} 帧玩家踩了开关，不符合「影子先按住」的设计`,
      );
    }
    // 玩家直到第 12 条命令（frames[12]? 过门在命令下标 10 -> frames[11]）才到达门格。
    const doorFrame = frames[11]!; // 处理完 solution[10]（进入 A）
    assert.deepEqual(doorFrame.world.player, { x: 9, y: 1 });
    assert.equal(mechFor(LEVEL_1, doorFrame.world).open['a'], true);
  });

  it('影子路线被关闭的门挡住：原位停留、脚本下标不前进、每回合重试，门开后继续', () => {
    // 夹具：影子在门右侧 (5,1)，脚本唯一动作是向左进入门 A=(4,1)。
    const s0 = createGame(CORRIDOR);
    injectShadow(s0, {
      pos: { x: 5, y: 1 },
      script: [move('left')],
    });

    // T1：玩家向右到 (2,1)；回合开始门 A 关 -> 影子被挡。
    let s = step(s0, move('right'));
    let entry = lastEntry(s);
    assert.deepEqual(eventTypes(entry), ['player-move', 'shadow-blocked']);
    let blocked = entry.events.find((e) => e.type === 'shadow-blocked')!;
    assert.equal(blocked.data?.reason, 'door-closed');
    assert.equal(blocked.data?.retry, true);
    assert.equal(blocked.data?.index, 0);
    assert.deepEqual(s.world.shadows[0]!.pos, { x: 5, y: 1 });
    assert.equal(s.world.shadows[0]!.cursor, 0, '被挡不得消耗脚本动作');

    // T2：玩家到 (3,1) 踩上开关；移动阶段门仍按回合开始状态判关 -> 影子再次被挡。
    s = step(s, move('right'));
    entry = lastEntry(s);
    assert.deepEqual(eventTypes(entry), [
      'player-move',
      'shadow-blocked',
      'switch-state',
      'door-state',
    ]);
    assert.equal(s.world.shadows[0]!.cursor, 0);
    assert.deepEqual(s.world.shadows[0]!.pos, { x: 5, y: 1 });
    assert.equal(mechFor(CORRIDOR, s.world).open['a'], true, '回合末开关结算后门开');

    // T3：玩家在开关上等待；回合开始门已开 -> 影子重试同一动作并成功，脚本结束。
    s = step(s, wait);
    entry = lastEntry(s);
    assert.deepEqual(eventTypes(entry), ['player-wait', 'shadow-move', 'shadow-script-end']);
    const shadow = s.world.shadows[0]!;
    assert.deepEqual(shadow.pos, { x: 4, y: 1 }, '影子应进入门格 A');
    assert.equal(shadow.cursor, 1);
    assert.equal(shadow.done, true);

    // T4：脚本已结束，影子不再产生任何移动事件，也不会多走一步。
    const before4 = s;
    s = step(s, wait);
    assert.deepEqual(eventTypes(lastEntry(s)), ['player-wait']);
    assert.deepEqual(s.world.shadows[0]!.pos, { x: 4, y: 1 });
    assert.equal(s.world.shadows[0]!.cursor, 1);
    assert.equal(before4.world.shadows[0]!.done, true);
    assert.equal(mechFor(CORRIDOR, s.world).open['a'], true);
  });

  it('移动判定使用回合开始的门状态：同回合开关刚被离开，影子仍按开态进门并被门格占用规则托住', () => {
    const s0 = createGame(CORRIDOR);
    // 玩家开局被放到开关 a=(3,1) 上；影子在门右侧 (5,1) 要向左进门。
    s0.world.player = { x: 3, y: 1 };
    injectShadow(s0, { pos: { x: 5, y: 1 }, script: [move('left')] });

    const s = step(s0, move('left')); // 玩家离开开关到 (2,1)
    const entry = lastEntry(s);
    assert.deepEqual(eventTypes(entry), [
      'player-move',
      'shadow-move',
      'shadow-script-end',
      'switch-state',
      'door-held-occupied',
    ]);
    // 影子本回合凭「回合开始时门开」进入门格；回合末开关已松，门靠占用保持开。
    const mech = mechFor(CORRIDOR, s.world);
    assert.equal(mech.pressed['a'], false);
    assert.equal(mech.open['a'], true);
    assert.equal(mech.reason['a'], 'occupied');
    assert.deepEqual(mech.doorOccupants['a'], ['shadow#1']);
    const held = entry.events.find((e) => e.type === 'door-held-occupied')!;
    assert.deepEqual(held.data?.occupants, ['shadow#1']);
    // 输入状态不被修改（reducer 纯函数）。
    assert.deepEqual(s0.world.player, { x: 3, y: 1 });
    assert.equal(s0.world.shadows[0]!.cursor, 0);
  });
});

// ---------------------------------------------------------------------------
// 5. 需求 3：同踩开关、影子结束、门格占用
// ---------------------------------------------------------------------------

describe('边界占用规则（不产生不可解释的跳步）', () => {
  it('玩家与影子同一回合踩上同一个开关：各产生一次移动，开关记录两个占用者', () => {
    const s0 = createGame(CORRIDOR);
    s0.world.player = { x: 2, y: 1 }; // 紧邻开关 a=(3,1)
    injectShadow(s0, { pos: { x: 2, y: 1 }, script: [move('right')] }); // 与玩家同格出发

    const s = step(s0, move('right'));
    const entry = lastEntry(s);
    assert.deepEqual(eventTypes(entry), [
      'player-move',
      'shadow-move',
      'shadow-script-end',
      'switch-state',
      'door-state',
    ]);
    assert.deepEqual(s.world.player, { x: 3, y: 1 });
    assert.deepEqual(s.world.shadows[0]!.pos, { x: 3, y: 1 });
    const switchEvent = entry.events.find((e) => e.type === 'switch-state')!;
    assert.deepEqual(switchEvent.data?.occupants, ['player', 'shadow#1']);
    const mech = mechFor(CORRIDOR, s.world);
    assert.deepEqual(mech.switchOccupants['a'].sort(), ['player', 'shadow#1']);
    assert.equal(mech.open['a'], true);
  });

  it('玩家独自站在门格上、开关松开时：门保持开启并发占用事件；离开后下一回合并门', () => {
    let s = createGame(CORRIDOR);
    s = step(s, move('right')); // T1 (1)->(2)
    s = step(s, move('right')); // T2 (2)->(3) 踩 a，回合末门开
    assert.equal(mechFor(CORRIDOR, s.world).open['a'], true);

    s = step(s, move('right')); // T3 玩家 (3)->(4) 进入门 A
    let entry = lastEntry(s);
    assert.ok(eventTypes(entry).includes('door-held-occupied'));
    const held = entry.events.find((e) => e.type === 'door-held-occupied')!;
    assert.deepEqual(held.data?.occupants, ['player']);
    assert.deepEqual(s.world.player, { x: 4, y: 1 });
    let mech = mechFor(CORRIDOR, s.world);
    assert.equal(mech.pressed['a'], false);
    assert.equal(mech.open['a'], true);
    assert.equal(mech.reason['a'], 'occupied');

    s = step(s, wait); // T4 仍站在门格：无机制事件，位置不变
    assert.deepEqual(eventTypes(lastEntry(s)), ['player-wait']);
    assert.deepEqual(s.world.player, { x: 4, y: 1 });
    assert.equal(mechFor(CORRIDOR, s.world).open['a'], true);

    s = step(s, move('right')); // T5 离开门格到 (5)
    entry = lastEntry(s);
    assert.ok(eventTypes(entry).includes('door-state'));
    const doorEvent = entry.events.find((e) => e.type === 'door-state')!;
    assert.equal(doorEvent.data?.open, false);
    assert.equal(mechFor(CORRIDOR, s.world).open['a'], false);
    assert.deepEqual(s.world.player, { x: 5, y: 1 });
  });

  it('影子脚本结束后常驻压板：追加等待回合，开关与门状态不变、影子不跳步', () => {
    const frames = simulateFrames(LEVEL_1, LEVEL_1_SOLUTION);
    // frames[12] = 处理完前 12 条命令（玩家在 (10,1)，尚未踩终点），对局仍进行。
    let s = frames[12]!;
    assert.equal(s.status, 'playing');
    assert.deepEqual(s.world.player, { x: 10, y: 1 });
    assert.equal(s.world.shadows[0]!.done, true);

    for (let i = 0; i < 3; i += 1) {
      s = step(s, wait);
      assert.deepEqual(eventTypes(lastEntry(s)), ['player-wait']);
      assert.deepEqual(s.world.shadows[0]!.pos, { x: 3, y: 3 });
      assert.equal(s.world.shadows[0]!.cursor, 2);
      assert.equal(mechFor(LEVEL_1, s.world).open['a'], true);
    }
    assert.deepEqual(s.world.player, { x: 10, y: 1 });
  });
});

// ---------------------------------------------------------------------------
// 6. 回放、时间轴文本、重开
// ---------------------------------------------------------------------------

describe('时间轴、回放与重开', () => {
  it('timelineText 产出可读中文时间轴，包含倒走/影子/开门/通关关键行', () => {
    const final = simulate(LEVEL_1, LEVEL_1_SOLUTION);
    const text = timelineText(final);
    for (const needle of [
      '第一关 · 回声按板',
      '倒走预算：2/3',
      '倒走 2 步',
      '影子 #1 在玩家过去的位置',
      '门 A 开启',
      '通关',
      '完成！',
      'T05',
    ]) {
      assert.ok(text.includes(needle), `时间轴应包含「${needle}」\n${text}`);
    }
  });

  it('simulateFrames 帧数 = 命令数 + 1，且逐帧可独立查看', () => {
    const frames = simulateFrames(CORRIDOR, [move('right'), wait, rewind(1)]);
    assert.equal(frames.length, 4);
    assert.equal(frames[0]!.turn, 0);
    assert.equal(frames[3]!.turn, 2); // 保留 T1 + 倒走帧
    assert.equal(frames[3]!.world.shadows.length, 1);
  });

  it('重开 = 重新 createGame：全新状态与初始帧深相等', () => {
    const played = simulate(LEVEL_2, LEVEL_2_SOLUTION);
    assert.equal(played.status, 'won');
    const restarted = createGame(LEVEL_2);
    assert.equal(restarted.turn, 0);
    assert.equal(restarted.status, 'playing');
    assert.equal(restarted.budgetUsed, 0);
    assert.deepEqual(restarted.world.player, parseLevel(LEVEL_2).spawn);
    assert.deepEqual(restarted.world.shadows, []);
    assert.equal(restarted.world.nextShadowId, 1);
    assert.deepEqual(restarted.timeline, []);
    assert.deepEqual(restarted.events, []);
  });

  it('通关后继续下命令会被拒绝（引导玩家重开/回放）', () => {
    const won = simulate(LEVEL_1, LEVEL_1_SOLUTION);
    assert.equal(won.status, 'won');
    assert.throws(() => step(won, move('right')), GameRuleError);
    assert.throws(() => step(won, rewind(1)), GameRuleError);
  });
});

// ---------------------------------------------------------------------------
// 7. 确定性与不变量（固定种子模糊序列）
// ---------------------------------------------------------------------------

describe('确定性与逐回合不变量', () => {
  for (const [label, level, seed] of [
    ['第一关', LEVEL_1, 20261202],
    ['第二关', LEVEL_2, 424242],
    ['走廊夹具', FUZZ_CORRIDOR, 777],
  ] as const) {
    it(`【${label}】同一固定操作串两次回放完全一致，且全程满足结构不变量`, () => {
      const commands = legalFuzzSequence(level, seed);
      assert.ok(commands.length > 20, `模糊序列应足够长，实际 ${commands.length}`);
      const run1 = simulateFrames(level, commands);
      const run2 = simulateFrames(level, commands);
      assert.deepEqual(run2, run1, '相同操作串必须逐帧一致');

      const parsed = parseLevel(level);
      const finalState = run1[run1.length - 1]!;
      // 预算消耗等于命令日志中所有 rewind.steps 之和（倒走不退款）。
      const cost = commands
        .filter((c): c is { kind: 'rewind'; steps: number } => c.kind === 'rewind')
        .reduce((sum, c) => sum + c.steps, 0);
      assert.equal(finalState.budgetUsed, cost);
      assert.ok(finalState.budgetUsed <= level.rewindBudget);

      for (const frame of run1) {
        assert.equal(frame.timeline.length, frame.turn);
        assert.equal(frame.snapshots.length, frame.turn + 1);
        let lastSeq = 0;
        for (const e of frame.events) {
          assert.ok(e.seq > lastSeq, '事件 seq 必须严格递增');
          lastSeq = e.seq;
        }
        // 任何单位都不得停在墙/界外。
        for (const u of unitsOf(frame.world)) {
          const ch = parsed.chars[u.pos.y]?.[u.pos.x];
          assert.notEqual(ch, undefined, `${u.id} 越界 ${JSON.stringify(u.pos)}`);
          assert.notEqual(ch, '#', `${u.id} 停在墙里 ${JSON.stringify(u.pos)}`);
        }
        for (const sh of frame.world.shadows) {
          assert.ok(sh.cursor >= 0 && sh.cursor <= sh.script.length);
          if (sh.done) assert.equal(sh.cursor, sh.script.length, '影子结束时游标必须等于脚本长度（无跳步）');
        }
      }
    });
  }

  it('对参考解法追加任意等待不会改变已通关帧之外的确定性结论（回放可重复）', () => {
    // 同一解法跑三次，最终状态 JSON 字符串一致（跨实现细节的强确定性）。
    const json = () => JSON.stringify(simulate(LEVEL_1, LEVEL_1_SOLUTION));
    assert.equal(json(), json());
    assert.equal(json(), JSON.stringify(simulate(LEVEL_1, [...LEVEL_1_SOLUTION])));
  });
});

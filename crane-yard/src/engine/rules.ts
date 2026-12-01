/**
 * 纯规则引擎：createInitialState / applyAction / checkWin / enumerateActions。
 *
 * 设计要点：
 * - applyAction 不修改输入状态（内部 structuredClone），成功返回新状态，
 *   失败返回 { ok:false, code, reason, cells } 且不产生新状态；
 * - 步数只在动作成功时 +1，因此任何失败指令都不消耗步数；
 * - 引擎不含时钟、随机数与 DOM，动画/回放/UI 都只是它的消费者。
 */
import type {
  Action,
  ActionResult,
  BoxDef,
  CraneId,
  GameState,
  LevelDef,
} from './types.ts';
import { CRANE_IDS } from './types.ts';
import {
  MAX_LIFT,
  PIT_FLOOR_Z,
  checkCarryTerrain,
  checkSupport,
  findBoxCollisions,
  hookCell,
  railY,
  rectInBoard,
} from './geometry.ts';

export function defsOf(level: LevelDef): Record<string, BoxDef> {
  return Object.fromEntries(level.boxes.map((b) => [b.id, b]));
}

export function createInitialState(level: LevelDef): GameState {
  const cranes = {} as GameState['cranes'];
  for (const id of CRANE_IDS) {
    const init = level.cranes[id];
    cranes[id] = { id, x: init.x, lift: init.lift, grip: null };
  }
  const boxes: GameState['boxes'] = {};
  for (const def of level.boxes) {
    boxes[def.id] = { id: def.id, x: def.x, y: def.y, z: def.z, status: 'grounded' };
  }
  return { levelId: level.id, steps: 0, status: 'playing', cranes, boxes };
}

function fail(code: ActionResult['code'], reason: string, cells?: ActionResult['cells']): ActionResult {
  return { ok: false, code, reason, cells };
}

/** 通关判定：每个指定坑位的目标箱都必须已落地、与坑位矩形重合且处于坑底高程。 */
export function checkWin(level: LevelDef, state: GameState): boolean {
  const defs = defsOf(level);
  for (const pit of level.pits) {
    const targetId = pit.target ?? level.boxes.find((b) => b.target === pit.id)?.id;
    if (!targetId) continue;
    const def = defs[targetId];
    const box = state.boxes[targetId];
    if (!def || !box) return false;
    if (box.status !== 'grounded') return false;
    if (box.x !== pit.x || box.y !== pit.y || def.w !== pit.w || def.d !== pit.d) return false;
    if (box.z !== PIT_FLOOR_Z) return false;
  }
  return true;
}

function finish(next: GameState, level: LevelDef): ActionResult {
  next.steps += 1;
  const won = checkWin(level, next);
  if (won) next.status = 'won';
  return { ok: true, state: next, won };
}

/** 预览与执行共用同一入口：预览就是在当前状态上试算，不提交。 */
export function previewAction(level: LevelDef, state: GameState, action: Action): ActionResult {
  return applyAction(level, state, action);
}

export function applyAction(level: LevelDef, state: GameState, action: Action): ActionResult {
  const next: GameState = structuredClone(state) as GameState;
  const defs = defsOf(level);

  switch (action.kind) {
    case 'move':
      return doMove(level, defs, next, action.crane, action.dx);
    case 'raise':
      return doLift(level, defs, next, action.crane, +1);
    case 'lower':
      return doLift(level, defs, next, action.crane, -1);
    case 'grab':
      return doGrab(level, defs, next, action.crane, action.boxId);
    case 'release':
      return doRelease(level, defs, next, action.crane);
    case 'handover':
      return doHandover(level, defs, next, action.from, action.to);
    case 'syncMove':
      return doSyncMove(level, defs, next, action.dx);
    case 'syncRaise':
      return doSyncLift(level, defs, next, +1);
    case 'syncLower':
      return doSyncLift(level, defs, next, -1);
    case 'syncRelease':
      return doSyncRelease(level, defs, next);
    default:
      return fail('UNKNOWN_ACTION', '未知指令');
  }
}

function otherCrane(id: CraneId): CraneId {
  return id === 'A' ? 'B' : 'A';
}

/** 轨道轴向次序检查：A 不得严格越过 B（同列对齐允许）。 */
function checkOrder(level: LevelDef, next: GameState, craneId: CraneId, nx: number): ActionResult | null {
  const otherId = otherCrane(craneId);
  const other = next.cranes[otherId]!;
  if (craneId === 'A' && nx > other.x) {
    return fail(
      'CRANE_CROSS',
      `1 号吊车不能凭空越过 2 号吊车：双机在轨道轴线上须保持 A 在左、B 在右的次序；` +
        `当前 A 欲到 x=${nx}，而 B 在 x=${other.x}。可在交接/作业列同列对位，但不能交换位置。`,
      [{ x: other.x, y: railY(level, otherId) }],
    );
  }
  if (craneId === 'B' && nx < other.x) {
    return fail(
      'CRANE_CROSS',
      `2 号吊车不能凭空越过 1 号吊车：双机在轨道轴线上须保持 A 在左、B 在右的次序；` +
        `当前 B 欲到 x=${nx}，而 A 在 x=${other.x}。可在交接/作业列同列对位，但不能交换位置。`,
      [{ x: next.cranes.A.x, y: railY(level, 'A') }],
    );
  }
  return null;
}

function collisionReason(
  defs: Record<string, BoxDef>,
  movingId: string,
  candidateZ: number,
  hits: ReturnType<typeof findBoxCollisions>,
): string {
  const hit = hits[0]!;
  const otherDef = defs[hit.boxId]!;
  const movingDef = defs[movingId]!;
  const cells = hit.cells.map((c) => `(${c.x},${c.y})`).join('、');
  return (
    `箱子在当前高度（底面 z=${candidateZ}，占层 ${candidateZ}..${candidateZ + movingDef.h - 1}）` +
    `与「${otherDef.label}」（高 ${otherDef.h}）发生 3D 体积冲突，重叠格 ${cells}：` +
    `平面占地相交且竖直层重叠。请先升降到两层不相交的高度（从上方越过），或改道。`
  );
}

function terrainReason(bad: Array<{ x: number; y: number; reason: string }>): string {
  return `地形/承托阻挡：${bad[0]!.reason}`;
}

function doMove(
  level: LevelDef,
  defs: Record<string, BoxDef>,
  next: GameState,
  craneId: CraneId,
  dx: -1 | 1,
): ActionResult {
  const crane = next.cranes[craneId]!;
  const nx = crane.x + dx;
  if (nx < 0 || nx >= level.cols) {
    return fail('OUT_OF_BOUNDS', `吊车 ${craneId} 已到轨道端点（x=${crane.x}），不能再向该方向移动。`);
  }

  // 大件端挂钩的单机移动：耦合中 → 禁止；仅一端 → 也禁止起吊/移动。
  if (crane.grip && crane.grip.kind === 'end') {
    const box = next.boxes[crane.grip.boxId]!;
    if (box.status === 'coupled') {
      return fail(
        'HEAVY_SOLO_COMMAND',
        `「${defs[crane.grip.boxId]!.label}」由双机共同托举，单机移动 ${craneId} 会让大件另一端失去同步、` +
          `一端悬空。请改用「双机同步移动」。`,
        [hookCell(level, crane)],
      );
    }
    return fail(
      'HEAVY_NEEDS_PAIR',
      `大件「${defs[crane.grip.boxId]!.label}」目前只有 ${craneId} 号机挂上一端，尚未双机就位；` +
        `单机移动会把大件一端拖离承托。请让另一台吊车在另一端挂钩。`,
      [hookCell(level, crane)],
    );
  }

  const orderError = checkOrder(level, next, craneId, nx);
  if (orderError) return orderError;

  if (crane.grip) {
    const grip = crane.grip;
    const box = next.boxes[grip.boxId]!;
    const def = defs[grip.boxId]!;
    const candidate = { x: nx - grip.offsetX, y: railY(level, craneId) - grip.offsetY, z: box.z };
    if (!rectInBoard(level, { x: candidate.x, y: candidate.y, w: def.w, d: def.d })) {
      return fail('OUT_OF_BOUNDS', `所挂箱子移动后会超出棋盘边界（箱子左上角将到 (${candidate.x},${candidate.y})）。`);
    }
    const terrainBad = checkCarryTerrain(level, def, candidate);
    if (terrainBad.length > 0) return fail('TERRAIN_BLOCK', terrainReason(terrainBad), terrainBad.map((b) => ({ x: b.x, y: b.y })));
    const hits = findBoxCollisions(defs, next.boxes, def.id, candidate);
    if (hits.length > 0) {
      return fail('BOX_COLLISION', collisionReason(defs, def.id, candidate.z, hits), hits.flatMap((h) => h.cells));
    }
    crane.x = nx;
    box.x = candidate.x;
    box.y = candidate.y;
  } else {
    crane.x = nx;
  }
  return finish(next, level);
}

function doLift(
  level: LevelDef,
  defs: Record<string, BoxDef>,
  next: GameState,
  craneId: CraneId,
  delta: 1 | -1,
): ActionResult {
  const crane = next.cranes[craneId]!;
  const nl = crane.lift + delta;
  if (nl < 0 || nl > MAX_LIFT) {
    return fail('HOIST_LIMIT', `吊钩高程已到${delta > 0 ? '最高' : '最低'}限位（lift=${crane.lift}，允许 0..${MAX_LIFT}）。`);
  }

  if (crane.grip) {
    const grip = crane.grip;
    const box = next.boxes[grip.boxId]!;
    const def = defs[grip.boxId]!;
    if (grip.kind === 'end') {
      if (box.status === 'coupled') {
        return fail(
          'HEAVY_SOLO_COMMAND',
          `大件「${def.label}」双机耦合中，单机${delta > 0 ? '升高' : '降低'}会使两端高度不一致、一端受力悬空。` +
            `请改用「双机同步${delta > 0 ? '升高' : '降低'}」。`,
          [hookCell(level, crane)],
        );
      }
      return fail(
        'HEAVY_NEEDS_PAIR',
        `大件「${def.label}」仅 ${craneId} 号机挂住一端，单机升降会把这一端吊起而另一端仍在地面。` +
          `请先让另一台吊车挂上另一端。`,
        [hookCell(level, crane)],
      );
    }
    const nz = nl - def.h; // 吊钩高程 = 箱顶高程 = 箱底 z + 箱高 h
    const candidate = { x: box.x, y: box.y, z: nz };
    const terrainBad = checkCarryTerrain(level, def, candidate);
    if (terrainBad.length > 0) return fail('TERRAIN_BLOCK', terrainReason(terrainBad), terrainBad.map((b) => ({ x: b.x, y: b.y })));
    const hits = findBoxCollisions(defs, next.boxes, def.id, candidate);
    if (hits.length > 0) {
      return fail('BOX_COLLISION', `升降被阻挡：${collisionReason(defs, def.id, nz, hits)}`, hits.flatMap((h) => h.cells));
    }
    crane.lift = nl;
    box.z = nz;
  } else {
    crane.lift = nl;
  }
  return finish(next, level);
}

function doGrab(
  level: LevelDef,
  defs: Record<string, BoxDef>,
  next: GameState,
  craneId: CraneId,
  requestedBoxId?: string,
): ActionResult {
  const crane = next.cranes[craneId]!;
  if (crane.grip) {
    return fail('CRANE_BUSY', `${craneId} 号吊车已挂着「${defs[crane.grip.boxId]!.label}」，请先落放或交接。`);
  }
  const cell = hookCell(level, crane);
  const underHook = level.boxes.filter((def) => {
    const b = next.boxes[def.id]!;
    return b.status === 'grounded' && b.x <= cell.x && cell.x < b.x + def.w && b.y <= cell.y && cell.y < b.y + def.d;
  });
  if (underHook.length === 0) {
    return fail(
      'GRAB_NO_BOX',
      `吊钩格 (${cell.x},${cell.y}) 下方没有可抓取的箱子。请先移动吊车，使吊钩位于箱子占地内。`,
      [cell],
    );
  }
  if (requestedBoxId && !underHook.some((d) => d.id === requestedBoxId)) {
    return fail('GRAB_NO_BOX', `指定的箱子不在 ${craneId} 号吊车吊钩下方。`, [cell]);
  }
  const heightMatched = underHook.filter((def) => {
    const b = next.boxes[def.id]!;
    return crane.lift === b.z + def.h;
  });
  if (heightMatched.length === 0) {
    const def = requestedBoxId ? defs[requestedBoxId]! : underHook[0]!;
    const b = next.boxes[def.id]!;
    return fail(
      'GRAB_HEIGHT_MISMATCH',
      `吊钩高度 ${crane.lift} 与「${def.label}」箱顶高度 ${b.z + def.h}（箱底 z=${b.z} + 高 ${def.h}）不一致，` +
        `请先用升/降把吊钩对齐到箱顶。`,
      [cell],
    );
  }
  // 确定性选择：显式指定 > 最高（最上层）> id 字典序。
  const chosen =
    (requestedBoxId ? heightMatched.find((d) => d.id === requestedBoxId) : undefined) ??
    [...heightMatched].sort((a, b) => {
      const za = next.boxes[a.id]!.z + a.h;
      const zb = next.boxes[b.id]!.z + b.h;
      return zb - za || (a.id < b.id ? -1 : 1);
    })[0]!;
  const box = next.boxes[chosen.id]!;

  if (chosen.heavy) {
    const mount = chosen.mounts?.find((m) => m.crane === craneId);
    if (!mount) return fail('GRAB_ALIGNMENT', `大件「${chosen.label}」没有分配给 ${craneId} 号吊车的吊装端。`);
    if (crane.x !== box.x + mount.ox || railY(level, craneId) !== box.y + mount.oy) {
      return fail(
        'GRAB_ALIGNMENT',
        `${craneId} 号吊车未对准大件「${chosen.label}」的${craneId === 'A' ? '北' : '南'}端吊装点` +
          `（吊钩 (${cell.x},${cell.y})，应在 (${box.x + mount.ox},${box.y + mount.oy})）。`,
        [{ x: box.x + mount.ox, y: box.y + mount.oy }],
      );
    }
    crane.grip = { boxId: chosen.id, kind: 'end', offsetX: crane.x - box.x, offsetY: railY(level, craneId) - box.y };
    const otherId = otherCrane(craneId);
    const otherGrip = next.cranes[otherId]!.grip;
    if (otherGrip && otherGrip.kind === 'end' && otherGrip.boxId === chosen.id) {
      box.status = 'coupled';
    }
    // 首端挂钩时箱子保持 grounded（仍由承托面支撑），等待另一端。
    return finish(next, level);
  }

  crane.grip = {
    boxId: chosen.id,
    kind: 'solo',
    offsetX: crane.x - box.x,
    offsetY: railY(level, craneId) - box.y,
  };
  box.status = 'carried';
  return finish(next, level);
}

function doRelease(level: LevelDef, defs: Record<string, BoxDef>, next: GameState, craneId: CraneId): ActionResult {
  const crane = next.cranes[craneId]!;
  if (!crane.grip) return fail('CRANE_EMPTY', `${craneId} 号吊车吊钩为空，没有可落放的箱子。`);
  const grip = crane.grip;
  const box = next.boxes[grip.boxId]!;
  const def = defs[grip.boxId]!;

  if (grip.kind === 'end') {
    if (box.status === 'coupled') {
      return fail(
        'HEAVY_SOLO_COMMAND',
        `大件「${def.label}」双机耦合中，单机落放会让另一端仍被吊住/悬空。请使用「双机同步落放」。`,
      );
    }
    // 仅挂住一端、尚未耦合：release 视为脱钩，箱子本就仍在承托面上。
    crane.grip = null;
    return finish(next, level);
  }

  const hits = findBoxCollisions(defs, next.boxes, def.id, { x: box.x, y: box.y, z: box.z });
  if (hits.length > 0) {
    return fail('RELEASE_OVERLAP', `落放失败：${collisionReason(defs, def.id, box.z, hits)}`, hits.flatMap((h) => h.cells));
  }
  const support = checkSupport(level, def, box, next.boxes, defs);
  if (!support.supported) {
    return fail(
      'RELEASE_UNSUPPORTED',
      `落放失败：承托面检查未通过——${support.missing.map((m) => m.reason).join('；')}。` +
        `不能让 ${def.w}×${def.d} 的箱子半个漂在坑上或悬空，请调整位置/高度后再放。`,
      support.missing.map((m) => ({ x: m.x, y: m.y })),
    );
  }
  box.status = 'grounded';
  crane.grip = null;
  return finish(next, level);
}

function doHandover(
  level: LevelDef,
  defs: Record<string, BoxDef>,
  next: GameState,
  fromId: CraneId,
  toId: CraneId,
): ActionResult {
  if (fromId === toId) return fail('UNKNOWN_ACTION', '交接必须是两台不同吊车之间。');
  const from = next.cranes[fromId]!;
  const to = next.cranes[toId]!;
  if (!from.grip) return fail('CRANE_EMPTY', `发出方 ${fromId} 号吊车没有挂箱，无法交接。`);
  const grip = from.grip;
  if (grip.kind !== 'solo') {
    return fail('HEAVY_SOLO_COMMAND', '大件由双机共同托举，不能通过单机交接；请使用双机同步指令。');
  }
  if (to.grip) return fail('HANDOVER_RECEIVER_BUSY', `接收方 ${toId} 号吊车已挂着箱子，无法接箱。`);

  const station = level.handovers.find((h) => h.x === from.x && h.x === to.x);
  if (from.x !== to.x || !station) {
    return fail(
      'HANDOVER_NOT_STATION',
      `交接失败：两台吊车必须在同一交接工位列对位。当前 ${fromId} 在 x=${from.x}、${toId} 在 x=${to.x}；` +
        `本关交接工位列为 ${level.handovers.map((h) => `x=${h.x}`).join('、') || '无'}。`,
      [
        { x: from.x, y: railY(level, fromId) },
        { x: to.x, y: railY(level, toId) },
      ],
    );
  }
  if (from.lift !== to.lift) {
    return fail(
      'HANDOVER_HEIGHT_MISMATCH',
      `交接失败：两机吊钩高度不一致（${fromId}=${from.lift}，${toId}=${to.lift}），接箱会造成冲击/倾斜。` +
        `请先把接收方升降到与发箱方相同的箱顶高度。`,
    );
  }

  const box = next.boxes[grip.boxId]!;
  const def = defs[grip.boxId]!;
  const newY = railY(level, toId) - grip.offsetY; // 保持挂钩在箱内的相对偏移，换轨行
  const candidate = { x: box.x, y: newY, z: box.z };
  if (!rectInBoard(level, { x: candidate.x, y: candidate.y, w: def.w, d: def.d })) {
    return fail('OUT_OF_BOUNDS', '交接后箱子位置超出棋盘边界。');
  }
  const terrainBad = checkCarryTerrain(level, def, candidate);
  if (terrainBad.length > 0) return fail('HANDOVER_CONFLICT', `交接通道受阻：${terrainReason(terrainBad)}`);
  const hits = findBoxCollisions(defs, next.boxes, def.id, candidate);
  if (hits.length > 0) {
    return fail('HANDOVER_CONFLICT', `交接目标侧有冲突：${collisionReason(defs, def.id, candidate.z, hits)}`, hits.flatMap((h) => h.cells));
  }

  from.grip = null;
  to.grip = { boxId: grip.boxId, kind: 'solo', offsetX: grip.offsetX, offsetY: grip.offsetY };
  box.y = newY;
  return finish(next, level);
}

/** 找到唯一的双机耦合大件；失败时返回可直接上交的 ActionResult。 */
function findCoupledBox(next: GameState): { boxId: string } | { error: ActionResult } {
  const coupled = Object.values(next.boxes).filter((b) => b.status === 'coupled');
  if (coupled.length !== 1) {
    return {
      error: fail('NOT_COUPLED', '当前没有双机共同托举的大件：需要两台吊车分别挂上大件的两端（先各自挂钩完成耦合）。'),
    };
  }
  const box = coupled[0]!;
  const gA = next.cranes.A.grip;
  const gB = next.cranes.B.grip;
  if (!gA || !gB || gA.boxId !== box.id || gB.boxId !== box.id || gA.kind !== 'end' || gB.kind !== 'end') {
    return { error: fail('NOT_COUPLED', '双机耦合状态不一致：两台吊车必须都挂在同一件大件的两端。') };
  }
  return { boxId: box.id };
}

function doSyncMove(level: LevelDef, defs: Record<string, BoxDef>, next: GameState, dx: -1 | 1): ActionResult {
  const coupled = findCoupledBox(next);
  if ('error' in coupled) return coupled.error;
  const boxId = coupled.boxId;
  const a = next.cranes.A!;
  const b = next.cranes.B!;
  if (a.x !== b.x) {
    return fail('NOT_COUPLED', `双机未同列（A x=${a.x}，B x=${b.x}），无法同步移动。`);
  }
  const nx = a.x + dx;
  if (nx < 0 || nx >= level.cols) return fail('OUT_OF_BOUNDS', '双机同步移动会超出轨道端点。');
  const box = next.boxes[boxId]!;
  const def = defs[boxId]!;
  const candidate = { x: box.x + dx, y: box.y, z: box.z };
  if (!rectInBoard(level, { x: candidate.x, y: candidate.y, w: def.w, d: def.d })) {
    return fail('OUT_OF_BOUNDS', '大件同步移动后超出棋盘边界。');
  }
  const terrainBad = checkCarryTerrain(level, def, candidate);
  if (terrainBad.length > 0) return fail('TERRAIN_BLOCK', terrainReason(terrainBad), terrainBad.map((m) => ({ x: m.x, y: m.y })));
  const hits = findBoxCollisions(defs, next.boxes, boxId, candidate);
  if (hits.length > 0) return fail('BOX_COLLISION', `同步移动受阻：${collisionReason(defs, boxId, candidate.z, hits)}`, hits.flatMap((h) => h.cells));

  a.x = nx;
  b.x = nx;
  box.x = candidate.x;
  return finish(next, level);
}

function doSyncLift(level: LevelDef, defs: Record<string, BoxDef>, next: GameState, delta: 1 | -1): ActionResult {
  const coupled = findCoupledBox(next);
  if ('error' in coupled) return coupled.error;
  const boxId = coupled.boxId;
  const a = next.cranes.A!;
  const b = next.cranes.B!;
  if (a.lift !== b.lift) {
    return fail('HEAVY_SOLO_COMMAND', `双机吊钩高度不一致（A=${a.lift}，B=${b.lift}），不能同步升降；请先恢复等高。`);
  }
  const nl = a.lift + delta;
  if (nl < 0 || nl > MAX_LIFT) return fail('HOIST_LIMIT', `同步升降已到限位（lift=${a.lift}，允许 0..${MAX_LIFT}）。`);
  const box = next.boxes[boxId]!;
  const def = defs[boxId]!;
  const nz = nl - def.h;
  const candidate = { x: box.x, y: box.y, z: nz };
  const terrainBad = checkCarryTerrain(level, def, candidate);
  if (terrainBad.length > 0) return fail('TERRAIN_BLOCK', terrainReason(terrainBad), terrainBad.map((m) => ({ x: m.x, y: m.y })));
  const hits = findBoxCollisions(defs, next.boxes, boxId, candidate);
  if (hits.length > 0) return fail('BOX_COLLISION', `同步升降受阻：${collisionReason(defs, boxId, nz, hits)}`, hits.flatMap((h) => h.cells));
  a.lift = nl;
  b.lift = nl;
  box.z = nz;
  return finish(next, level);
}

function doSyncRelease(level: LevelDef, defs: Record<string, BoxDef>, next: GameState): ActionResult {
  const coupled = findCoupledBox(next);
  if ('error' in coupled) return coupled.error;
  const boxId = coupled.boxId;
  const box = next.boxes[boxId]!;
  const def = defs[boxId]!;
  const hits = findBoxCollisions(defs, next.boxes, boxId, { x: box.x, y: box.y, z: box.z });
  if (hits.length > 0) return fail('RELEASE_OVERLAP', `同步落放失败：${collisionReason(defs, boxId, box.z, hits)}`, hits.flatMap((h) => h.cells));
  const support = checkSupport(level, def, box, next.boxes, defs);
  if (!support.supported) {
    return fail(
      'RELEASE_UNSUPPORTED',
      `同步落放失败：大件承托面检查未通过——${support.missing.map((m) => m.reason).join('；')}。` +
        `大件两端必须同时落在同一高程承托面上，不能一端在坑底、一端悬空。`,
      support.missing.map((m) => ({ x: m.x, y: m.y })),
    );
  }
  box.status = 'grounded';
  next.cranes.A.grip = null;
  next.cranes.B.grip = null;
  return finish(next, level);
}

/**
 * 枚举当前状态下的所有候选指令（原始候选，可能被规则拒绝）。
 * 供 BFS 求解器与 UI 可用性提示使用；合法性由 applyAction 判定。
 */
export function enumerateActionCandidates(_level: LevelDef, state: GameState): Action[] {
  const candidates: Action[] = [];
  for (const crane of CRANE_IDS) {
    candidates.push({ kind: 'move', crane, dx: -1 });
    candidates.push({ kind: 'move', crane, dx: 1 });
    candidates.push({ kind: 'raise', crane });
    candidates.push({ kind: 'lower', crane });
    candidates.push({ kind: 'grab', crane });
    candidates.push({ kind: 'release', crane });
  }
  candidates.push({ kind: 'handover', from: 'A', to: 'B' });
  candidates.push({ kind: 'handover', from: 'B', to: 'A' });
  if (Object.values(state.boxes).some((b) => b.status === 'coupled')) {
    candidates.push({ kind: 'syncMove', dx: -1 });
    candidates.push({ kind: 'syncMove', dx: 1 });
    candidates.push({ kind: 'syncRaise' });
    candidates.push({ kind: 'syncLower' });
    candidates.push({ kind: 'syncRelease' });
  }
  return candidates;
}

/** 枚举当前状态下真正合法的动作（applyAction 试算通过）。 */
export function enumerateLegalActions(level: LevelDef, state: GameState): Action[] {
  return enumerateActionCandidates(level, state).filter((a) => applyAction(level, state, a).ok);
}

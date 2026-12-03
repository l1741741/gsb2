/**
 * 固定步长物理与碰撞参考实现。搜索（search.ts）与回放（replay）
 * 调用同一个 transition，因此报告里的动作序列一定能按同一套规则重放。
 *
 * 规则约定（校验器的参考语义，文档与 README 同步说明）：
 * 1. 全部坐标在定点整数域（Q = 1000，单位 1/1000 px）计算，步长 dt 固定；
 * 2. 每步顺序：支撑台面随动 → 水平输入位移与 X 轴碰撞 →
 *    垂直积分（跳跃脉冲/重力/下落上限）与 Y 轴落地/顶头判定 →
 *    启用中挡板的扫掠穿越检查；
 * 3. 矩形接触（边/面恰好贴合，严格不等号）不算重叠：站在台面上时
 *    角色脚底与台面顶边相等；沿台面边缘滑动不产生阻挡；
 * 4. 落地用扫掠穿越判定（上一步脚底在台面顶之上/齐平，本步穿过顶边），
 *    多个候选取最高的台面；顶头取最先碰到的最低底面；
 * 5. 挡板是“硬定时墙”：只要本步角色扫掠体在挡板启用的 tick 上
 *    进入挡板矩形内部（边界接触允许），该动作判为被挡，不生成后继；
 * 6. 关卡 bounds 四周是不可穿越的边界固体（底部即坠落兜底地面）。
 */

import { FIXED_SCALE } from './types.js';
import type {
  Action,
  Frame,
  QRect,
  ResolvedLevel,
  SimState,
} from './types.js';

/** 接触容差（Q 单位）；整数域下正常贴合为精确相等，容差仅用于数值保险 */
const TOUCH_Q = 2;

export interface Solid {
  /** 平台 id；bounds 边界为 null（落地但不绑定台面） */
  id: string | null;
  rect: QRect;
}

export type TransitionResult =
  | { ok: true; state: SimState }
  | {
      ok: false;
      reason: 'barrier';
      barrierId: string;
      barrierRect: QRect;
      /** 角色左上角本步实际运动线段（Q），用于诊断路段 */
      segment: { x0: number; y0: number; x1: number; y1: number };
    };

export function stateKey(s: SimState): string {
  return `${s.tick}|${s.x}|${s.y}|${s.vy}|${s.grounded ? 1 : 0}|${s.support ?? '-'}`;
}

export function boxOf(s: SimState, input: ResolvedLevel): QRect {
  return { x: s.x, y: s.y, w: input.character.w, h: input.character.h };
}

/** 严格 AABB 重叠：恰好边接触返回 false */
export function boxesOverlapStrict(a: QRect, b: QRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function boxOverlapsExit(s: SimState, input: ResolvedLevel): boolean {
  return boxesOverlapStrict(boxOf(s, input), input.exit);
}

/**
 * 线段 P0→P1（角色左上角轨迹）是否在某一时刻进入开矩形 r 的内部。
 * 对角色 AABB 与挡板 R 的扫掠，等价于左上角点进入
 * 扩张矩形 E = (r.x - cw, r.x + r.w) × (r.y - ch, r.y + r.h) 的内部。
 * 仅擦边 / 角点接触 / 沿边滑动返回 false（接触边沿一致规则）。
 */
export function segmentEntersOpenRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: QRect,
): boolean {
  const inside = (x: number, y: number): boolean =>
    r.x < x && x < r.x + r.w && r.y < y && y < r.y + r.h;
  if (inside(x0, y0) || inside(x1, y1)) return true;

  const axisInterval = (p: number, d: number, lo: number, hi: number): [number, number] | null => {
    if (Math.abs(d) < 1e-15) return lo < p && p < hi ? [-Infinity, Infinity] : null;
    const ta = (lo - p) / d;
    const tb = (hi - p) / d;
    return ta < tb ? [ta, tb] : [tb, ta];
  };

  const ix = axisInterval(x0, x1 - x0, r.x, r.x + r.w);
  const iy = axisInterval(y0, y1 - y0, r.y, r.y + r.h);
  if (!ix || !iy) return false;

  const low = Math.max(0, ix[0], iy[0]);
  const high = Math.min(1, ix[1], iy[1]);
  // 存在一段正长度的 t 区间同时满足四个严格不等式
  return high > low + 1e-12;
}

/** 构造 tick k+1 时刻的全部固体（平台矩形 + bounds 四边） */
function solidsAt(input: ResolvedLevel, kNext: number): Solid[] {
  const solids: Solid[] = [];
  for (const p of input.platforms) {
    const rect = p.rects[kNext] ?? p.rects[p.rects.length - 1]!;
    solids.push({ id: p.id, rect });
  }
  const B = input.bounds;
  const wall = 10 * FIXED_SCALE;
  solids.push({ id: null, rect: { x: -wall, y: -wall, w: wall, h: B.h + 2 * wall } }); // 左
  solids.push({ id: null, rect: { x: B.w, y: -wall, w: wall, h: B.h + 2 * wall } }); // 右
  solids.push({ id: null, rect: { x: -wall, y: -wall, w: B.w + 2 * wall, h: wall } }); // 顶
  solids.push({ id: null, rect: { x: -wall, y: B.h, w: B.w + 2 * wall, h: wall } }); // 底
  return solids;
}

/**
 * 从入口脚底点生成初始状态，并与 tick 0 的台面/底部做贴合 snap。
 */
export function initialState(input: ResolvedLevel): SimState {
  const cw = input.character.w;
  const ch = input.character.h;
  const x = input.entrance.x - Math.floor(cw / 2);
  const feetY = input.entrance.y;
  let y = feetY - ch;
  const s: SimState = { tick: 0, x, y, vy: 0, grounded: false, support: null };

  // 找脚底正对、高度最接近的支撑面
  let bestTop: number | null = null;
  let bestId: string | null = null;
  const consider = (id: string | null, r: QRect): void => {
    const xOverlap = x + cw > r.x && x < r.x + r.w;
    if (!xOverlap) return;
    const diff = Math.abs(feetY - r.y);
    if (diff <= 2 * FIXED_SCALE && (bestTop === null || diff < Math.abs(bestTop - feetY))) {
      bestTop = r.y;
      bestId = id;
    }
  };
  for (const p of input.platforms) consider(p.id, p.rects[0]!);
  consider(null, input.bounds);
  if (bestTop !== null) {
    y = bestTop - ch;
    s.y = y;
    s.grounded = true;
    s.support = bestId;
  }
  return s;
}

/**
 * 推进一个固定步长。搜索与回放唯一的状态转移入口。
 */
export function transition(input: ResolvedLevel, s: SimState, action: Action): TransitionResult {
  const k = s.tick;
  const dyn = input.character;
  const cw = dyn.w;
  const ch = dyn.h;

  let x = s.x;
  let y = s.y;

  // ---- 1) 支撑台面随动（先平移台面这一步的位移，保持相对贴合） ----
  let supportPlatform = s.grounded && s.support ? input.platforms.find((p) => p.id === s.support) ?? null : null;
  let carryDx = 0;
  let carryDy = 0;
  if (supportPlatform) {
    const r0 = supportPlatform.rects[k]!;
    const r1 = supportPlatform.rects[k + 1] ?? r0;
    carryDx = r1.x - r0.x;
    carryDy = r1.y - r0.y;
    x += carryDx;
    y += carryDy;
  }

  const solids = solidsAt(input, k + 1);

  // 随动后若与其它固体发生重叠（台面相交/挤压），先做一次沿随动方向的推出
  resolveOverlapCleanup(x, y, cw, ch, solids, carryDx, carryDy, (nx, ny) => {
    x = nx;
    y = ny;
  });

  // ---- 2) 水平输入位移 + X 轴碰撞 ----
  const prevX = x;
  const ownDx = action.dir * dyn.moveDx;
  x += ownDx;
  x = resolveX(x, y, cw, ch, solids, ownDx !== 0 ? ownDx : carryDx);

  // ---- 3) 垂直积分 + Y 轴落地/顶头 ----
  const wasGrounded = s.grounded && supportPlatform !== null;
  let vy: number;
  let jumping = false;
  if (action.jump === 1 && wasGrounded) {
    vy = dyn.jumpDy; // 负值（向上）
    jumping = true;
  } else {
    vy = Math.min(s.vy + dyn.gravityStep, dyn.maxFallDy);
  }

  const prevY = y;
  y += vy;

  let grounded = false;
  let supportId: string | null = null;

  if (vy >= 0) {
    // 下落：扫掠判定落地，取最高（y 最小）的被穿过顶面
    let landTop: number | null = null;
    let landId: string | null = null;
    const prevBottom = prevY + ch;
    const newBottom = y + ch;
    for (const solid of solids) {
      const r = solid.rect;
      const xOverlap = x + cw > r.x && x < r.x + r.w;
      if (!xOverlap) continue;
      const crossed = prevBottom <= r.y + TOUCH_Q && newBottom >= r.y;
      const overlapping = boxesOverlapStrict({ x, y, w: cw, h: ch }, r);
      if (crossed || overlapping) {
        if (landTop === null || r.y < landTop) {
          landTop = r.y;
          landId = solid.id;
        }
      }
    }
    if (landTop !== null) {
      y = landTop - ch;
      vy = 0;
      grounded = true;
      supportId = landId;
    }
  } else {
    // 上升：扫掠判定顶头，取最低（底面 y 最大）的被穿过底面
    let bonkBottom: number | null = null;
    for (const solid of solids) {
      const r = solid.rect;
      const xOverlap = x + cw > r.x && x < r.x + r.w;
      if (!xOverlap) continue;
      const ceiling = r.y + r.h;
      const crossed = prevY >= ceiling - TOUCH_Q && y <= ceiling;
      const overlapping = boxesOverlapStrict({ x, y, w: cw, h: ch }, r);
      if (crossed || overlapping) {
        if (bonkBottom === null || ceiling > bonkBottom) bonkBottom = ceiling;
      }
    }
    if (bonkBottom !== null) {
      y = bonkBottom;
      vy = 0;
    }
  }

  // 兜底：仍有重叠则做一次最小推出，保证状态不变量
  const finalBox = { x, y, w: cw, h: ch };
  for (const solid of solids) {
    if (boxesOverlapStrict(finalBox, solid.rect)) {
      const r = solid.rect;
      const penLeft = x + cw - r.x;
      const penRight = r.x + r.w - x;
      const penTop = y + ch - r.y;
      const penBottom = r.y + r.h - y;
      const minPen = Math.min(penLeft, penRight, penTop, penBottom);
      if (minPen === penTop) {
        y = r.y - ch;
        if (vy > 0) {
          vy = 0;
          grounded = true;
          supportId = solid.id;
        }
      } else if (minPen === penBottom) {
        y = r.y + r.h;
        if (vy < 0) vy = 0;
      } else if (minPen === penLeft) {
        x = r.x - cw;
      } else {
        x = r.x + r.w;
      }
    }
    finalBox.x = x;
    finalBox.y = y;
  }

  void prevX;
  void jumping;

  // ---- 4) 启用中挡板的扫掠穿越检查（硬阻挡） ----
  // 角色 AABB 与挡板 R 的扫掠相交，等价于角色左上角线段进入
  // 按角色尺寸扩张后的开矩形 E = (r.x-cw, r.x+r.w) × (r.y-ch, r.y+r.h)。
  for (const b of input.barriers) {
    const active = b.activeAt[k] === true || b.activeAt[k + 1] === true;
    if (!active) continue;
    const sweepRect: QRect = {
      x: b.rect.x - cw,
      y: b.rect.y - ch,
      w: b.rect.w + cw,
      h: b.rect.h + ch,
    };
    if (segmentEntersOpenRect(s.x, s.y, x, y, sweepRect)) {
      return {
        ok: false,
        reason: 'barrier',
        barrierId: b.id,
        barrierRect: b.rect,
        segment: { x0: s.x, y0: s.y, x1: x, y1: y },
      };
    }
  }

  return {
    ok: true,
    state: { tick: k + 1, x, y, vy, grounded, support: grounded ? supportId : null },
  };
}

/** X 轴碰撞推出：按移动方向贴到接触面；多次扫描处理并列固体 */
function resolveX(
  x: number,
  y: number,
  cw: number,
  ch: number,
  solids: Solid[],
  direction: number,
): number {
  let nx = x;
  for (let iter = 0; iter < 3; iter++) {
    let hit = false;
    for (const solid of solids) {
      const r = solid.rect;
      if (!boxesOverlapStrict({ x: nx, y, w: cw, h: ch }, r)) continue;
      hit = true;
      if (direction > 0) {
        nx = Math.min(nx, r.x - cw);
      } else if (direction < 0) {
        nx = Math.max(nx, r.x + r.w);
      } else {
        // 无明确方向（纯随动挤压）：沿最小穿透轴推出
        const penLeft = nx + cw - r.x;
        const penRight = r.x + r.w - nx;
        if (penLeft < penRight) nx = r.x - cw;
        else nx = r.x + r.w;
      }
    }
    if (!hit) break;
  }
  return nx;
}

/** 随动后重叠清理（沿随动方向），通过回调写回 */
function resolveOverlapCleanup(
  x: number,
  y: number,
  cw: number,
  ch: number,
  solids: Solid[],
  carryDx: number,
  carryDy: number,
  write: (x: number, y: number) => void,
): void {
  let nx = x;
  let ny = y;
  for (let iter = 0; iter < 3; iter++) {
    let hit = false;
    for (const solid of solids) {
      const r = solid.rect;
      if (!boxesOverlapStrict({ x: nx, y: ny, w: cw, h: ch }, r)) continue;
      hit = true;
      // 优先沿随动主轴反向推出
      if (Math.abs(carryDx) >= Math.abs(carryDy)) {
        if (carryDx > 0) nx = Math.min(nx, r.x - cw);
        else if (carryDx < 0) nx = Math.max(nx, r.x + r.w);
        else {
          const penTop = ny + ch - r.y;
          const penBottom = r.y + r.h - ny;
          ny = penTop < penBottom ? r.y - ch : r.y + r.h;
        }
      } else {
        if (carryDy > 0) ny = Math.min(ny, r.y - ch);
        else if (carryDy < 0) ny = Math.max(ny, r.y + r.h);
        else {
          const penLeft = nx + cw - r.x;
          const penRight = r.x + r.w - nx;
          nx = penLeft < penRight ? r.x - cw : r.x + r.w;
        }
      }
    }
    if (!hit) break;
  }
  write(nx, ny);
}

/** 把内部状态转为浏览器/报告用的像素帧 */
export function toFrame(input: ResolvedLevel, s: SimState, action: Action | null): Frame {
  const q2px = (q: number): number => q / FIXED_SCALE;
  return {
    tick: s.tick,
    t: s.tick * input.dt,
    x: q2px(s.x),
    y: q2px(s.y),
    cx: q2px(s.x + Math.floor(input.character.w / 2)),
    feetY: q2px(s.y + input.character.h),
    vyPxPerSec: (s.vy / FIXED_SCALE) / input.dt,
    grounded: s.grounded,
    support: s.support,
    action,
    barriers: input.barriers.map((b) => ({ id: b.id, active: b.activeAt[s.tick] === true })),
  };
}

/**
 * 按固定步长重放动作序列。任何一步撞上启用挡板都会抛错——
 * 被搜索接受的路线不会发生这种情况；这是报告路线的独立复验。
 */
export function replay(input: ResolvedLevel, actions: Action[]): Frame[] {
  const frames: Frame[] = [];
  let s = initialState(input);
  frames.push(toFrame(input, s, null));
  for (const action of actions) {
    const result = transition(input, s, action);
    if (!result.ok) {
      throw new Error(
        `重放在 tick ${s.tick} 被挡板 ${result.barrierId} 阻挡，动作=${JSON.stringify(action)}；该路线与当前输入不匹配`,
      );
    }
    s = result.state;
    frames.push(toFrame(input, s, action));
  }
  return frames;
}

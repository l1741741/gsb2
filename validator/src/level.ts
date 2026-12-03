/**
 * 关卡 JSON 的解析、校验、覆盖参数应用，以及到定点内部表示的转换。
 */

import { FIXED_SCALE, SCHEMA_VERSION } from './types.js';
import type {
  BarrierSpec,
  LevelFile,
  PlatformSpec,
  ResolvedBarrier,
  ResolvedLevel,
  ResolvedPlatform,
  SearchOptions,
} from './types.js';
import { mod, motionCoordinate } from './schedule.js';

export class LevelValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LevelValidationError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function needNumber(obj: Record<string, unknown>, key: string, path: string): number {
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new LevelValidationError(`${path}.${key} 必须是有限数字，实际为 ${JSON.stringify(v)}`);
  }
  return v;
}

function needPositive(v: number, path: string): void {
  if (v <= 0) throw new LevelValidationError(`${path} 必须 > 0，实际为 ${v}`);
}

function needNonNegative(v: number, path: string): void {
  if (v < 0) throw new LevelValidationError(`${path} 必须 >= 0，实际为 ${v}`);
}

/** 解析并做结构/数值校验；不合法时抛出带路径的 LevelValidationError */
export function parseLevel(raw: unknown): LevelFile {
  if (!isRecord(raw)) throw new LevelValidationError('关卡根节点必须是 JSON 对象');
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new LevelValidationError(`schemaVersion 必须为 ${SCHEMA_VERSION}`);
  }
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  if (!id) throw new LevelValidationError('id 必须是非空字符串');
  const name = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : id;

  if (!isRecord(raw.tick)) throw new LevelValidationError('tick 必须是对象，包含 dt');
  const dt = needNumber(raw.tick, 'dt', 'tick');
  needPositive(dt, 'tick.dt');
  if (dt > 1) throw new LevelValidationError('tick.dt 过大（应 <= 1 秒），否则固定步长模拟失真');

  const timeLimit = needNumber(raw, 'timeLimit', '$');
  needPositive(timeLimit, 'timeLimit');

  if (!isRecord(raw.bounds)) throw new LevelValidationError('bounds 必须是 { width, height }');
  const boundsWidth = needNumber(raw.bounds, 'width', 'bounds');
  const boundsHeight = needNumber(raw.bounds, 'height', 'bounds');
  needPositive(boundsWidth, 'bounds.width');
  needPositive(boundsHeight, 'bounds.height');

  if (!isRecord(raw.character)) throw new LevelValidationError('character 必须是对象');
  const ch = raw.character;
  const character = {
    width: needNumber(ch, 'width', 'character'),
    height: needNumber(ch, 'height', 'character'),
    moveSpeed: needNumber(ch, 'moveSpeed', 'character'),
    jumpVelocity: needNumber(ch, 'jumpVelocity', 'character'),
    gravity: needNumber(ch, 'gravity', 'character'),
    maxFallSpeed: needNumber(ch, 'maxFallSpeed', 'character'),
  };
  needPositive(character.width, 'character.width');
  needPositive(character.height, 'character.height');
  needPositive(character.moveSpeed, 'character.moveSpeed');
  needPositive(character.jumpVelocity, 'character.jumpVelocity');
  needPositive(character.gravity, 'character.gravity');
  needPositive(character.maxFallSpeed, 'character.maxFallSpeed');

  if (!isRecord(raw.entrance)) throw new LevelValidationError('entrance 必须是 { x, y }（脚底点）');
  const entrance = {
    x: needNumber(raw.entrance, 'x', 'entrance'),
    y: needNumber(raw.entrance, 'y', 'entrance'),
  };

  if (!isRecord(raw.exit)) throw new LevelValidationError('exit 必须是矩形 { x, y, w, h }');
  const exit = {
    x: needNumber(raw.exit, 'x', 'exit'),
    y: needNumber(raw.exit, 'y', 'exit'),
    w: needNumber(raw.exit, 'w', 'exit'),
    h: needNumber(raw.exit, 'h', 'exit'),
  };
  needPositive(exit.w, 'exit.w');
  needPositive(exit.h, 'exit.h');

  if (!Array.isArray(raw.platforms)) throw new LevelValidationError('platforms 必须是数组');
  const platforms = raw.platforms.map((p, i) => parsePlatform(p, `platforms[${i}]`));
  assertUniqueIds(platforms.map((p) => p.id), 'platforms');

  if (!Array.isArray(raw.barriers)) throw new LevelValidationError('barriers 必须是数组');
  const barriers = raw.barriers.map((b, i) => parseBarrier(b, `barriers[${i}]`));
  assertUniqueIds(barriers.map((b) => b.id), 'barriers');

  let search: SearchOptions | undefined;
  if (raw.search !== undefined) {
    if (!isRecord(raw.search)) throw new LevelValidationError('search 必须是对象');
    search = {};
    if (raw.search.maxNodes !== undefined) {
      const v = raw.search.maxNodes;
      if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
        throw new LevelValidationError('search.maxNodes 必须是正整数');
      }
      search.maxNodes = v;
    }
    if (raw.search.maxTicks !== undefined) {
      const v = raw.search.maxTicks;
      if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
        throw new LevelValidationError('search.maxTicks 必须是正整数');
      }
      search.maxTicks = v;
    }
    if (raw.search.cellPx !== undefined) {
      const v = raw.search.cellPx;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 50) {
        throw new LevelValidationError('search.cellPx 必须是 0–50 之间的数字（0 表示精确键）');
      }
      search.cellPx = v;
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    tick: { dt },
    timeLimit,
    bounds: { width: boundsWidth, height: boundsHeight },
    character,
    entrance,
    exit,
    platforms,
    barriers,
    search,
  };
}

function parsePlatform(raw: unknown, path: string): PlatformSpec {
  if (!isRecord(raw)) throw new LevelValidationError(`${path} 必须是对象`);
  const id = typeof raw.id === 'string' && raw.id ? raw.id : null;
  if (!id) throw new LevelValidationError(`${path}.id 必须是非空字符串`);
  const rect = {
    x: needNumber(raw, 'x', path),
    y: needNumber(raw, 'y', path),
    w: needNumber(raw, 'w', path),
    h: needNumber(raw, 'h', path),
  };
  needPositive(rect.w, `${path}.w`);
  needPositive(rect.h, `${path}.h`);
  const spec: PlatformSpec = {
    id,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    ...rect,
  };
  if (raw.motion !== undefined) {
    if (!isRecord(raw.motion)) throw new LevelValidationError(`${path}.motion 必须是对象`);
    const m = raw.motion;
    const axis = m.axis === 'x' || m.axis === 'y' ? m.axis : null;
    if (!axis) throw new LevelValidationError(`${path}.motion.axis 必须是 'x' 或 'y'`);
    if (!Array.isArray(m.range) || m.range.length !== 2) {
      throw new LevelValidationError(`${path}.motion.range 必须是长度为 2 的 [min, max]`);
    }
    const a = m.range[0];
    const b = m.range[1];
    if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
      throw new LevelValidationError(`${path}.motion.range 必须是有限数字`);
    }
    if (a > b) throw new LevelValidationError(`${path}.motion.range 要求 min <= max`);
    const period = needNumber(m, 'period', `${path}.motion`);
    needPositive(period, `${path}.motion.period`);
    const mode = m.mode === undefined ? 'sine' : m.mode === 'sine' || m.mode === 'pingpong' ? m.mode : null;
    if (!mode) throw new LevelValidationError(`${path}.motion.mode 必须是 'sine' 或 'pingpong'`);
    const phase = m.phase === undefined ? 0 : m.phase;
    if (typeof phase !== 'number' || !Number.isFinite(phase)) {
      throw new LevelValidationError(`${path}.motion.phase 必须是有限数字`);
    }
    spec.motion = { axis, range: [a, b], period, phase, mode };
  }
  return spec;
}

function parseBarrier(raw: unknown, path: string): BarrierSpec {
  if (!isRecord(raw)) throw new LevelValidationError(`${path} 必须是对象`);
  const id = typeof raw.id === 'string' && raw.id ? raw.id : null;
  if (!id) throw new LevelValidationError(`${path}.id 必须是非空字符串`);
  const rect = {
    x: needNumber(raw, 'x', path),
    y: needNumber(raw, 'y', path),
    w: needNumber(raw, 'w', path),
    h: needNumber(raw, 'h', path),
  };
  needPositive(rect.w, `${path}.w`);
  needPositive(rect.h, `${path}.h`);
  if (!isRecord(raw.schedule)) throw new LevelValidationError(`${path}.schedule 必须是对象`);
  const s = raw.schedule;
  const period = needNumber(s, 'period', `${path}.schedule`);
  needPositive(period, `${path}.schedule.period`);
  const phase = s.phase === undefined ? 0 : s.phase;
  if (typeof phase !== 'number' || !Number.isFinite(phase)) {
    throw new LevelValidationError(`${path}.schedule.phase 必须是有限数字`);
  }
  if (!Array.isArray(s.activeWindows) || s.activeWindows.length === 0) {
    throw new LevelValidationError(`${path}.schedule.activeWindows 必须是非空数组`);
  }
  const windows = s.activeWindows.map((w, i) => {
    if (!isRecord(w)) throw new LevelValidationError(`${path}.schedule.activeWindows[${i}] 必须是对象`);
    const start = needNumber(w, 'start', `${path}.schedule.activeWindows[${i}]`);
    const end = needNumber(w, 'end', `${path}.schedule.activeWindows[${i}]`);
    if (start < 0 || end > period || start >= end) {
      throw new LevelValidationError(
        `${path}.schedule.activeWindows[${i}] 要求 0 <= start < end <= period`,
      );
    }
    return { start, end };
  });
  return {
    id,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    ...rect,
    schedule: { period, phase, activeWindows: windows },
  };
}

function assertUniqueIds(ids: string[], what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new LevelValidationError(`${what} 的 id 重复：${id}`);
    seen.add(id);
  }
}

/* ------------------------------------------------------------------ */
/* 覆盖参数（CLI --set / compare 使用；Web 直接改 draft 对象）            */
/* ------------------------------------------------------------------ */

interface PathToken {
  key: string;
  /** 数组下标（数字）或按 id 查找 */
  index?: number | string;
}

export function parseOverridePath(path: string): PathToken[] {
  const tokens: PathToken[] = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)|\[([^\]]+)\]/g;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(path)) !== null) {
    if (m.index > last && path.slice(last, m.index) !== '.') {
      throw new LevelValidationError(`覆盖路径语法错误：${path}（在 “${path.slice(last, m.index)}” 附近）`);
    }
    if (m[1] !== undefined) tokens.push({ key: m[1] });
    else if (m[2] !== undefined) {
      const raw = m[2].trim();
      tokens.push({ key: '', index: /^-?\d+$/.test(raw) ? Number(raw) : raw.replace(/^['"]|['"]$/g, '') });
    }
    last = re.lastIndex;
  }
  const tail = path.slice(last).trim();
  if (tail !== '' && tail !== '.') throw new LevelValidationError(`覆盖路径语法错误：${path}`);
  if (tokens.length === 0) throw new LevelValidationError(`覆盖路径为空：${path}`);
  return tokens;
}

function coerceValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

/** 应用形如 `barriers[gate].schedule.phase=6` 的覆盖；返回新对象（浅拷贝沿途） */
export function applyOverride<T>(level: T, assignment: string): T {
  const eq = assignment.indexOf('=');
  if (eq <= 0) throw new LevelValidationError(`覆盖参数必须是 path=value 形式：${assignment}`);
  const path = assignment.slice(0, eq).trim();
  const value = coerceValue(assignment.slice(eq + 1));
  const tokens = parseOverridePath(path);
  const root = structuredClone(level) as Record<string, unknown>;
  let cur: unknown = root;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const last = i === tokens.length - 1;
    if (tok.index !== undefined) {
      if (!Array.isArray(cur)) throw new LevelValidationError(`路径 ${path}：[${tok.index}] 前不是数组`);
      const arr = cur as unknown[];
      let idx: number;
      if (typeof tok.index === 'number') idx = tok.index;
      else {
        const found = arr.findIndex((item) => isRecord(item) && item.id === tok.index);
        if (found < 0) throw new LevelValidationError(`路径 ${path}：数组中找不到 id=${String(tok.index)}`);
        idx = found;
      }
      if (idx < 0 || idx >= arr.length) throw new LevelValidationError(`路径 ${path}：下标 ${idx} 越界`);
      if (last) {
        arr[idx] = value;
      } else {
        cur = arr[idx];
      }
    } else {
      if (!isRecord(cur)) throw new LevelValidationError(`路径 ${path}：${tok.key} 前不是对象`);
      const obj = cur as Record<string, unknown>;
      if (last) {
        obj[tok.key] = value;
      } else {
        if (obj[tok.key] === undefined) throw new LevelValidationError(`路径 ${path}：字段 ${tok.key} 不存在`);
        cur = obj[tok.key];
      }
    }
  }
  return root as T;
}

/* ------------------------------------------------------------------ */
/* 定点化 + 时间序列预计算                                              */
/* ------------------------------------------------------------------ */

export function resolveLevel(level: LevelFile): ResolvedLevel {
  const dt = level.tick.dt;
  const q = (n: number): number => Math.round(n * FIXED_SCALE);
  const maxTicks = Math.max(1, Math.round(level.timeLimit / dt));
  const warnings: string[] = [];

  const timeLimitActual = maxTicks * dt;
  if (Math.abs(timeLimitActual - level.timeLimit) > dt * 0.01) {
    warnings.push(
      `timeLimit=${level.timeLimit}s 不是 dt=${dt}s 的整数倍，已按 ${maxTicks} 步（${timeLimitActual.toFixed(3)}s）作为时限`,
    );
  }

  const dynamics = {
    w: q(level.character.width),
    h: q(level.character.height),
    moveDx: q(level.character.moveSpeed * dt),
    jumpDy: q(-level.character.jumpVelocity * dt),
    gravityStep: q(level.character.gravity * dt * dt),
    maxFallDy: q(level.character.maxFallSpeed * dt),
  };
  if (dynamics.moveDx <= 0) throw new LevelValidationError('角色每步水平位移为 0，检查 moveSpeed/dt');
  if (dynamics.jumpDy >= 0) throw new LevelValidationError('跳跃初速度换算后不为负，检查 jumpVelocity');

  const bounds: ResolvedLevel['bounds'] = { x: 0, y: 0, w: q(level.bounds.width), h: q(level.bounds.height) };
  if (dynamics.w > bounds.w || dynamics.h > bounds.h) {
    throw new LevelValidationError('角色尺寸大于关卡 bounds');
  }

  const entrance = { x: q(level.entrance.x), y: q(level.entrance.y) };
  const exit = { x: q(level.exit.x), y: q(level.exit.y), w: q(level.exit.w), h: q(level.exit.h) };
  if (exit.x < 0 || exit.y < 0 || exit.x + exit.w > bounds.w || exit.y + exit.h > bounds.h) {
    warnings.push('出口矩形部分或全部超出关卡 bounds');
  }
  if (entrance.x < 0 || entrance.x > bounds.w || entrance.y < 0 || entrance.y > bounds.h) {
    warnings.push('入口（脚底点）超出关卡 bounds');
  }

  const platforms: ResolvedPlatform[] = level.platforms.map((p) => {
    const rects: ResolvedPlatform['rects'] = new Array(maxTicks + 1);
    for (let k = 0; k <= maxTicks; k++) {
      const t = k * dt;
      let x = q(p.x);
      let y = q(p.y);
      if (p.motion) {
        const c = motionCoordinate(p.motion, t);
        if (p.motion.axis === 'x') x = q(c);
        else y = q(c);
      }
      rects[k] = { x, y, w: q(p.w), h: q(p.h) };
    }
    return { id: p.id, label: p.label ?? p.id, motion: p.motion ?? null, rects };
  });

  const barriers: ResolvedBarrier[] = level.barriers.map((b) => {
    const periodTicks = Math.max(1, Math.round(b.schedule.period / dt));
    const phaseTicks = Math.round((b.schedule.phase ?? 0) / dt);
    const windows = b.schedule.activeWindows.map((w) => ({
      start: Math.round(w.start / dt),
      end: Math.round(w.end / dt),
    }));
    const activeAt: boolean[] = new Array(maxTicks + 1);
    for (let k = 0; k <= maxTicks; k++) {
      const u = mod(k + phaseTicks, periodTicks);
      activeAt[k] = windows.some((w) => u >= w.start && u < w.end);
    }
    return {
      id: b.id,
      label: b.label ?? b.id,
      rect: { x: q(b.x), y: q(b.y), w: q(b.w), h: q(b.h) },
      periodTicks,
      phaseTicks,
      windows,
      activeAt,
    };
  });

  // 步长安全性检查：X 轴为离散推出（每步水平位移很小），Y 轴落地/顶头
  // 使用扫掠穿越判定，单步跨过薄台面顶面仍可正确着陆；这里对“单步位移
  // 超过最薄固体厚度”给出建议（更细 dt 更稳），而不是硬性错误。
  const maxStepMoveQ = Math.max(dynamics.moveDx, dynamics.maxFallDy, -dynamics.jumpDy);
  let minSolidThicknessQ = bounds.h;
  for (const p of platforms) {
    const spec = level.platforms.find((lp) => lp.id === p.id)!;
    minSolidThicknessQ = Math.min(minSolidThicknessQ, q(spec.w), q(spec.h));
    if (spec.motion) {
      const [a, bRange] = spec.motion.range;
      const speedMax =
        spec.motion.mode === 'pingpong'
          ? ((bRange - a) * 2) / spec.motion.period // 三角波斜率：全程 2*range/period
          : ((bRange - a) / 2) * (2 * Math.PI / spec.motion.period); // 正弦峰值
      const platformStepQ = q(speedMax * dt);
      if (platformStepQ > q(spec.h)) {
        warnings.push(
          `台面 ${p.id} 单步位移约 ${(platformStepQ / FIXED_SCALE).toFixed(2)}px，超过其厚度 ${spec.h}px，建议减小 dt 或降低速度`,
        );
      }
    }
  }
  if (maxStepMoveQ > minSolidThicknessQ) {
    warnings.push(
      `角色单步最大位移 ${(maxStepMoveQ / FIXED_SCALE).toFixed(2)}px 超过最薄台面厚度 ${(minSolidThicknessQ / FIXED_SCALE).toFixed(2)}px；` +
        `Y 轴已有扫掠落地保护，但建议减小 tick.dt 让碰撞更细腻`,
    );
  }

  const search: ResolvedLevel['search'] = {
    maxNodes: level.search?.maxNodes ?? 200_000,
    maxTicks: level.search?.maxTicks ?? maxTicks,
    cellPx: level.search?.cellPx ?? 0,
  };
  if (search.maxTicks > maxTicks) search.maxTicks = maxTicks;

  return {
    engineVersion: '1.0.0',
    dt,
    timeLimit: level.timeLimit,
    maxTicks,
    bounds,
    character: dynamics,
    entrance,
    exit,
    platforms,
    barriers,
    search,
    warnings,
  };
}

/** 把定点 Q 坐标转回像素（用于报告/绘制） */
export function px(qv: number): number {
  return qv / FIXED_SCALE;
}

/** 从关卡文件读取并解析的便捷封装（供 CLI / 测试） */
export function parseLevelJsonText(text: string, source = '<json>'): LevelFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new LevelValidationError(`${source} 不是合法 JSON：${(err as Error).message}`);
  }
  return parseLevel(raw);
}

export type { BarrierSpec, PlatformSpec };

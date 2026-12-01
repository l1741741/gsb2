// 输入 JSON 的解析、校验与归一化。
//
// 支持两种根结构：
//   1) 项目：{ name, up, ground, plans: [ { ...plan }, ... ] }（可对比两个方案）
//   2) 单方案：根对象本身就是一个 plan（含 path/duration/...）
//
// 字段约定见 preview/README.md。校验失败抛 SchemaError，消息带 JSON 路径，
// 浏览器 UI 与 CLI 都会把它清楚地呈现给用户。

export class SchemaError extends Error {
  constructor(message, path = '$') {
    super(`${path}: ${message}`);
    this.name = 'SchemaError';
    this.path = path;
  }
}

export const PLAN_COLORS = ['#4dd0e1', '#ffb74d', '#81c784', '#ba68c8', '#f06292', '#64b5f6'];

export function parseProjectInput(input, sourceName = '<json>') {
  let raw;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new SchemaError(`JSON 解析失败：${err.message}`, sourceName);
    }
  } else {
    raw = input;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SchemaError('根必须是 JSON 对象', sourceName);
  }

  const rootUp = asVec3OrNull(raw.up, '$.up');
  const ground = normalizeGround(raw.ground);
  const projectName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '未命名项目';

  let rawPlans;
  if (Array.isArray(raw.plans)) {
    if (raw.plans.length === 0) throw new SchemaError('plans 至少包含 1 个方案', '$.plans');
    rawPlans = raw.plans;
  } else if (raw.path && typeof raw.path === 'object') {
    rawPlans = [raw];
  } else {
    throw new SchemaError('缺少 path（路线）：根对象需要 path，或提供 plans 数组', '$');
  }

  const usedIds = new Set();
  const plans = rawPlans.map((rp, i) => normalizePlan(rp, i, { rootUp, usedIds }));

  const warnings = [];
  for (const p of plans) {
    if (p.loop.wrap === 'join' && !p.path.closed) {
      warnings.push(`方案「${p.name}」声明 wrap=join（首尾接合），但路径未闭合；循环点位置会不接合，建议把 path.closed 设为 true 或改用 wrap=jump。`);
    }
    if (p.timingMode === 'control') {
      warnings.push(`方案「${p.name}」使用 timingMode="control"（按控制点参数均分时间），长/短曲线段速度不均，仅建议作为旧做法对照。`);
    }
  }

  return {
    format: 'camera-path-project/v1',
    name: projectName,
    sourceName,
    up: rootUp ?? [0, 1, 0],
    ground,
    plans,
    warnings,
  };
}

function normalizePlan(raw, index, { rootUp, usedIds }) {
  const where = `$.plans[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SchemaError('方案必须是对象', where);
  }

  let id = raw.id !== undefined ? String(raw.id) : `plan-${index + 1}`;
  if (usedIds.has(id)) id = `${id}-${index + 1}`;
  usedIds.add(id);

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `方案 ${index + 1}`;
  const color = isValidColor(raw.color) ? raw.color : PLAN_COLORS[index % PLAN_COLORS.length];

  if (!Number.isFinite(raw.duration)) {
    throw new SchemaError('duration（走完路线的总秒数，含停顿）必须是有限数字', `${where}.duration`);
  }
  if (raw.duration <= 0) throw new SchemaError('duration 必须大于 0', `${where}.duration`);

  const up = raw.up !== undefined ? asVec3(raw.up, `${where}.up`) : rootUp ?? [0, 1, 0];

  const timingMode = normalizeTimingMode(raw.timingMode, where);
  const path = normalizePath(raw.path, where, timingMode);
  const loop = normalizeLoop(raw.loop, path.closed, where);
  const pauses = normalizePauses(raw.pauses, where);
  const targets = normalizeTargets(raw.targets, where);
  const gaze = normalizeGaze(raw.gaze, where);
  const camera = normalizeCamera(raw.camera, where);
  const degeneracy = normalizeDegeneracy(raw.degeneracy, where);

  return {
    id,
    name,
    color,
    duration: raw.duration,
    up,
    timingMode,
    path,
    loop,
    pauses,
    targets,
    gaze,
    camera,
    degeneracy,
    note: typeof raw.note === 'string' ? raw.note : '',
  };
}

function normalizePath(path, where, timingMode) {
  if (!path || typeof path !== 'object') {
    throw new SchemaError('path 必须是对象，包含 points 与可选 kind/closed', `${where}.path`);
  }
  let kind = path.kind;
  if (kind === undefined || kind === null) kind = 'catmullrom';
  const k = String(kind).toLowerCase().replace(/[\s_-]+/g, '');
  if (k !== 'catmullrom' && k !== 'catmull' && k !== 'cr' && k !== 'spline' &&
      k !== 'polyline' && k !== 'line' && k !== 'linear' && k !== 'segment') {
    throw new SchemaError(`path.kind 不支持: ${String(path.kind)}（catmullrom | polyline）`, `${where}.path.kind`);
  }
  const kindNorm = k === 'polyline' || k === 'line' || k === 'linear' || k === 'segment' ? 'polyline' : 'catmullrom';
  if (!Array.isArray(path.points) || path.points.length < 2) {
    throw new SchemaError('path.points 至少需要 2 个 [x,y,z] 控制点', `${where}.path.points`);
  }
  if (!!path.closed && kindNorm === 'catmullrom' && path.points.length < 3) {
    throw new SchemaError('闭合 Catmull-Rom 至少需要 3 个控制点', `${where}.path.points`);
  }
  const points = path.points.map((p, i) => asVec3(p, `${where}.path.points[${i}]`));
  return { kind: kindNorm, closed: !!path.closed, points, timingMode };
}

function normalizeTimingMode(value, where) {
  if (value === undefined || value === null) return 'arc';
  const v = String(value).toLowerCase().replace(/[\s_-]+/g, '');
  if (v === 'arc' || v === 'arclength' || v === 'distance' || v === 'path' || v === 'length') return 'arc';
  if (v === 'control' || v === 'controlpoint' || v === 'param' || v === 'parameter' || v === 'uniform') return 'control';
  throw new SchemaError(`timingMode 不支持: ${String(value)}（arc | control）`, `${where}.timingMode`);
}

function normalizeLoop(loop, pathClosed, where) {
  // 缺省：循环开启；接合意图按路径是否闭合推断。
  if (loop === undefined || loop === null) {
    return { enabled: true, wrap: pathClosed ? 'join' : 'jump' };
  }
  if (typeof loop === 'boolean') {
    return { enabled: loop, wrap: pathClosed ? 'join' : 'jump' };
  }
  if (typeof loop === 'string') {
    const wrap = loop.toLowerCase() === 'join' || loop.toLowerCase() === 'closed' ? 'join' : 'jump';
    return { enabled: true, wrap };
  }
  if (typeof loop === 'object') {
    const enabled = loop.enabled === undefined ? true : !!loop.enabled;
    let wrap = loop.wrap;
    if (wrap === undefined || wrap === null) wrap = pathClosed ? 'join' : 'jump';
    wrap = String(wrap).toLowerCase();
    if (wrap !== 'join' && wrap !== 'jump') {
      throw new SchemaError(`loop.wrap 必须是 join（接合）或 jump（跳回），收到 ${String(loop.wrap)}`, `${where}.loop.wrap`);
    }
    return { enabled, wrap };
  }
  throw new SchemaError('loop 必须是布尔、"join"/"jump" 或 {enabled, wrap}', `${where}.loop`);
}

function normalizePauses(pauses, where) {
  if (pauses === undefined || pauses === null) return [];
  if (!Array.isArray(pauses)) throw new SchemaError('pauses 必须是数组', `${where}.pauses`);
  return pauses.map((p, i) => {
    const pw = `${where}.pauses[${i}]`;
    if (!p || typeof p !== 'object') throw new SchemaError('停顿必须是对象', pw);
    if (p.at === undefined) throw new SchemaError('停顿缺少 at 定位', `${pw}.at`);
    const hold = p.hold ?? p.duration ?? 0;
    if (!Number.isFinite(hold) || hold < 0) {
      throw new SchemaError('hold（停顿时长秒）必须是非负数字', `${pw}.hold`);
    }
    return {
      id: p.id !== undefined ? String(p.id) : undefined,
      label: typeof p.label === 'string' ? p.label : undefined,
      at: p.at,
      hold,
    };
  });
}

function normalizeTargets(targets, where) {
  if (targets === undefined || targets === null) return [];
  if (!Array.isArray(targets)) throw new SchemaError('targets 必须是数组', `${where}.targets`);
  const ids = new Set();
  return targets.map((t, i) => {
    const tw = `${where}.targets[${i}]`;
    if (!t || typeof t !== 'object') throw new SchemaError('关注点必须是对象', tw);
    const position = asVec3(t.position, `${tw}.position`);
    let id = t.id !== undefined ? String(t.id) : `target-${i + 1}`;
    if (ids.has(id)) id = `${id}-${i + 1}`;
    ids.add(id);
    return {
      id,
      name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : id,
      position,
      color: isValidColor(t.color) ? t.color : '#ffd54f',
    };
  });
}

function normalizeGaze(gaze, where) {
  if (gaze === undefined || gaze === null) return [];
  if (!Array.isArray(gaze)) throw new SchemaError('gaze 必须是数组', `${where}.gaze`);
  return gaze.map((g, i) => {
    const gw = `${where}.gaze[${i}]`;
    if (!g || typeof g !== 'object') throw new SchemaError('gaze 关键帧必须是对象', gw);
    if (g.time === undefined && g.at === undefined) {
      throw new SchemaError('gaze 关键帧需要 time（秒）或 at（路线定位）', gw);
    }
    if (g.target === undefined && g.lookAt === undefined) {
      throw new SchemaError('gaze 关键帧缺少 target（关注点 id 或 [x,y,z]）', gw);
    }
    return {
      time: g.time,
      at: g.at,
      target: g.target ?? g.lookAt,
    };
  });
}

function normalizeCamera(camera, where) {
  const c = camera && typeof camera === 'object' ? camera : {};
  const fov = c.fov !== undefined ? Number(c.fov) : 55;
  if (!Number.isFinite(fov) || fov < 5 || fov > 140) {
    throw new SchemaError('camera.fov 必须在 5..140 之间', `${where}.camera.fov`);
  }
  return {
    fov,
    near: Number.isFinite(c.near) ? c.near : 0.1,
    far: Number.isFinite(c.far) ? c.far : 2000,
    aspect: Number.isFinite(c.aspect) && c.aspect > 0 ? c.aspect : 16 / 9,
  };
}

function normalizeDegeneracy(d, where) {
  const out = {};
  if (d && typeof d === 'object') {
    if (d.coincideDistance !== undefined) {
      const v = Number(d.coincideDistance);
      if (!Number.isFinite(v) || v < 0) throw new SchemaError('degeneracy.coincideDistance 必须非负', `${where}.degeneracy`);
      out.coincideDistance = v;
    }
    if (d.upAngleDeg !== undefined) {
      const v = Number(d.upAngleDeg);
      if (!Number.isFinite(v) || v <= 0 || v >= 90) throw new SchemaError('degeneracy.upAngleDeg 必须在 0..90 之间', `${where}.degeneracy`);
      out.upAngleDeg = v;
    }
  }
  return out;
}

function normalizeGround(ground) {
  if (ground === undefined || ground === null) return null;
  if (typeof ground === 'number') return { y: ground, grid: true };
  if (typeof ground === 'object') {
    return {
      y: Number.isFinite(ground.y) ? ground.y : 0,
      grid: ground.grid !== false,
    };
  }
  throw new SchemaError('ground 必须是数字或 {y, grid}', '$.ground');
}

function asVec3(value, path) {
  if (!Array.isArray(value) || value.length !== 3 || value.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new SchemaError(`必须是 3 个有限数字组成的数组 [x, y, z]，收到 ${JSON.stringify(value)}`, path);
  }
  return [value[0], value[1], value[2]];
}

function asVec3OrNull(value, path) {
  if (value === undefined || value === null) return null;
  return asVec3(value, path);
}

function isValidColor(c) {
  return typeof c === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(c);
}

/**
 * 场景描述：配光表集合、灯具位姿、台面和采样网格。
 *
 * 世界坐标采用右手系、单位米，z 轴向上。
 * 灯具局部坐标：
 *   localX = zero（水平零方向）
 *   localY = cross(zero, down)
 *   localZ = -down（灯具上轴）
 * 因此 localX × localY = -down = localZ，构成右手系。
 * 水平角从零方向朝 localY 方向增大，绕 down 轴一周。
 */

import { createPhotometricTable } from './table.js';

const EPS = 1e-9;

export class SceneInputError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SceneInputError';
    Object.assign(this, details);
  }
}

function fail(message, details) {
  throw new SceneInputError(message, details);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, path) {
  if (!isPlainObject(value)) fail(`${path} 必须是对象`);
  return value;
}

function requireNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${path} 必须是有限数值，实际为 ${JSON.stringify(value)}`);
  }
  return value;
}

function vector(value, path) {
  if (!Array.isArray(value) || value.length !== 3) {
    fail(`${path} 必须是长度为 3 的数组 [x, y, z]`);
  }
  return value.map((component, index) => requireNumber(component, `${path}[${index}]`));
}

function magnitude(v) {
  return Math.hypot(v[0], v[1], v[2]);
}

function normalized(v, path) {
  const length = magnitude(v);
  if (length <= EPS) fail(`${path} 不能是零向量`);
  return [v[0] / length, v[1] / length, v[2] / length];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function subtract(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale(v, s) {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function add(...vectors) {
  return vectors.reduce((sum, v) => [sum[0] + v[0], sum[1] + v[1], sum[2] + v[2]], [0, 0, 0]);
}

function angleBetween(a, b) {
  const cosine = dot(a, b) / (magnitude(a) * magnitude(b));
  return Math.acos(Math.min(1, Math.max(-1, cosine)));
}

function tableError(tableName, error) {
  if (error && error.table) {
    const label = tableName === undefined ? '' : `配光表 “${tableName}”：`;
    return new SceneInputError(`${label}${error.message}`, {
      table: tableName,
      tableKind: error.table,
      cause: error,
    });
  }
  return error;
}

/**
 * 校验并冻结一张配光表的输入。
 */
export function parseTable(tableName, input) {
  requireObject(input, `配光表 “${tableName}”`);
  try {
    return createPhotometricTable(input);
  } catch (error) {
    throw tableError(tableName, error);
  }
}

function parseSurface(surface, index) {
  requireObject(surface, `surfaces[${index}]`);
  if (typeof surface.id !== 'string' || surface.id.length === 0) {
    fail(`surfaces[${index}].id 必须是非空字符串`);
  }
  if (typeof surface.label !== 'string' || surface.label.length === 0) {
    fail(`surfaces[${index}].label 必须是非空字符串`);
  }
  const origin = vector(surface.origin, `台面 “${surface.id}” 的 origin`);
  const rawU = vector(surface.u, `台面 “${surface.id}” 的 u`);
  const rawV = vector(surface.v, `台面 “${surface.id}” 的 v`);
  const uLength = magnitude(rawU);
  const vLength = magnitude(rawV);
  if (uLength <= EPS || vLength <= EPS) {
    fail(`台面 “${surface.id}” 的 u、v 轴不能是零向量`);
  }
  const unitU = scale(rawU, 1 / uLength);
  const unitV = scale(rawV, 1 / vLength);
  const dotUV = dot(unitU, unitV);
  if (Math.abs(dotUV) > 1e-6) {
    fail(`台面 “${surface.id}” 的 u、v 轴必须垂直，实际点积为 ${dotUV}`);
  }
  let normal;
  if (surface.normal !== undefined && surface.normal !== null) {
    normal = normalized(vector(surface.normal, `台面 “${surface.id}” 的 normal`), `台面 “${surface.id}” 的 normal`);
    if (Math.abs(dot(normal, unitU)) > 1e-6 || Math.abs(dot(normal, unitV)) > 1e-6) {
      fail(`台面 “${surface.id}” 的 normal 必须同时垂直于 u、v 轴`);
    }
  } else {
    normal = cross(unitU, unitV);
  }
  return Object.freeze({
    id: surface.id,
    label: surface.label,
    origin: Object.freeze(origin),
    u: Object.freeze(unitU),
    v: Object.freeze(unitV),
    normal: Object.freeze(normal),
    horizontal: Math.abs(dot(normal, [0, 0, 1])) > 0.999999,
    bounds: surface.bounds ?? null,
  });
}

function parseLamp(lamp, index, tables, surfaces) {
  requireObject(lamp, `lamps[${index}]`);
  if (typeof lamp.id !== 'string' || lamp.id.length === 0) {
    fail(`lamps[${index}].id 必须是非空字符串`);
  }
  const id = lamp.id;
  if (typeof lamp.table !== 'string' || !tables[lamp.table]) {
    fail(`灯具 “${id}” 引用的配光表 ${JSON.stringify(lamp.table)} 不存在`);
  }
  const position = vector(lamp.position, `灯具 “${id}” 的 position`);
  const down = normalized(vector(lamp.down, `灯具 “${id}” 的 down`), `灯具 “${id}” 的 down`);
  let zero;
  if (lamp.zero !== undefined && lamp.zero !== null) {
    const rawZero = vector(lamp.zero, `灯具 “${id}” 的 zero`);
    const alongDown = dot(rawZero, down);
    zero = subtract(rawZero, scale(down, alongDown));
    zero = normalized(zero, `灯具 “${id}” 的 zero（投影到与 down 垂直的平面后）`);
  } else {
    // 未给零方向时，将世界 +x 投影到水平面。
    const candidate = subtract([1, 0, 0], scale(down, down[0]));
    if (magnitude(candidate) <= EPS) {
      fail(`灯具 “${id}” 未给出 zero，且默认 +x 方向与 down 轴平行`);
    }
    zero = normalized(candidate, `灯具 “${id}” 的默认零方向`);
  }
  const right = cross(zero, down);
  const multiplier = lamp.multiplier === undefined ? 1 : requireNumber(lamp.multiplier, `灯具 “${id}” 的 multiplier`);
  if (multiplier < 0) fail(`灯具 “${id}” 的 multiplier 必须非负`);
  if (typeof lamp.label !== 'string' || lamp.label.length === 0) {
    fail(`灯具 “${id}” 的 label 必须是非空字符串`);
  }
  const enabled = lamp.enabled === undefined ? true : lamp.enabled;
  if (typeof enabled !== 'boolean') fail(`灯具 “${id}” 的 enabled 必须是布尔值`);
  if (lamp.surface !== undefined && lamp.surface !== null) {
    if (!surfaces.some((surface) => surface.id === lamp.surface)) {
      fail(`灯具 “${id}” 的 surface ${JSON.stringify(lamp.surface)} 不存在`);
    }
  }
  return Object.freeze({
    id,
    label: lamp.label,
    tableName: lamp.table,
    table: tables[lamp.table],
    position: Object.freeze(position),
    down: Object.freeze(down),
    zero: Object.freeze(zero),
    right: Object.freeze(right),
    zeroGiven: lamp.zero !== undefined && lamp.zero !== null,
    multiplier,
    enabled,
    surface: lamp.surface ?? null,
  });
}

function parseGrid(grid) {
  requireObject(grid, 'grid');
  const uMin = requireNumber(grid.uMin, 'grid.uMin');
  const uMax = requireNumber(grid.uMax, 'grid.uMax');
  const vMin = requireNumber(grid.vMin, 'grid.vMin');
  const vMax = requireNumber(grid.vMax, 'grid.vMax');
  const spacing = requireNumber(grid.spacing, 'grid.spacing');
  if (!(uMax > uMin)) fail('grid.uMax 必须大于 grid.uMin');
  if (!(vMax > vMin)) fail('grid.vMax 必须大于 grid.vMin');
  if (spacing <= 0) fail('grid.spacing 必须为正数，单位米');
  const spanU = uMax - uMin;
  const spanV = vMax - vMin;
  const columns = Math.round(spanU / spacing);
  const rows = Math.round(spanV / spacing);
  const tolerance = 1e-9 * Math.max(1, spanU, spanV, spacing);
  if (columns < 1 || rows < 1) {
    fail(`网格间距 ${spacing} m 大于台面跨度（u ${spanU} m，v ${spanV} m）`);
  }
  if (Math.abs(spanU / spacing - columns) * spacing > tolerance
    || Math.abs(spanV / spacing - rows) * spacing > tolerance) {
    fail(`网格范围必须能被间距 ${spacing} m 整除：u 跨度 ${spanU} m，v 跨度 ${spanV} m`);
  }
  if (columns * rows > 250000) {
    fail(`网格为 ${columns}×${rows}＝${columns * rows} 格，超过 250000 格上限，请增大 spacing`);
  }
  return Object.freeze({
    uMin, uMax, vMin, vMax, spacing, columns, rows,
    cellCount: columns * rows,
  });
}

/**
 * 解析完整的场景 JSON。
 */
export function parseScene(input) {
  requireObject(input, '场景');
  if (typeof input.name !== 'string' || input.name.length === 0) {
    fail('场景 name 必须是非空字符串');
  }
  const tablesInput = requireObject(input.tables, '场景 tables');
  const tableNames = Object.keys(tablesInput);
  if (tableNames.length === 0) fail('场景至少需要一张配光表');
  const tables = {};
  for (const name of tableNames) {
    tables[name] = parseTable(name, tablesInput[name]);
  }

  if (!Array.isArray(input.surfaces) || input.surfaces.length === 0) {
    fail('surfaces 必须是非空数组');
  }
  const surfaces = input.surfaces.map(parseSurface);
  const surfaceIds = new Set();
  for (const surface of surfaces) {
    if (surfaceIds.has(surface.id)) fail(`台面 id “${surface.id}” 重复`);
    surfaceIds.add(surface.id);
  }

  if (!Array.isArray(input.lamps) || input.lamps.length === 0) {
    fail('lamps 必须是非空数组');
  }
  const lamps = input.lamps.map((lamp, index) => parseLamp(lamp, index, tables, surfaces));
  const lampIds = new Set();
  for (const lamp of lamps) {
    if (lampIds.has(lamp.id)) fail(`灯具 id “${lamp.id}” 重复`);
    lampIds.add(lamp.id);
  }

  const gridInput = input.grid ?? input.sampler;
  if (!gridInput) fail('场景缺少 grid（采样网格）');
  const grid = parseGrid(gridInput);

  const defaultSurfaceId = input.defaultSurface ?? surfaces[0].id;
  if (!surfaceIds.has(defaultSurfaceId)) {
    fail(`defaultSurface ${JSON.stringify(defaultSurfaceId)} 不存在`);
  }

  const warnings = [];
  for (const name of tableNames) {
    for (const warning of tables[name].warnings) {
      warnings.push(Object.freeze({
        ...warning,
        tableName: name,
        message: `配光表 “${name}”：${warning.message}`,
      }));
    }
  }

  return Object.freeze({
    name: input.name,
    description: input.description ?? '',
    tables: Object.freeze(tables),
    tableNames: Object.freeze(tableNames),
    surfaces: Object.freeze(surfaces),
    lamps: Object.freeze(lamps),
    grid,
    defaultSurfaceId,
    scale: Object.freeze({
      maxLux: Number.isFinite(input.scale?.maxLux) ? input.scale.maxLux : null,
    }),
    warnings: Object.freeze(warnings),
  });
}

/**
 * 将世界坐标投影到台面的 (u, v, w) 坐标。
 * w 为沿台面法向的高度，正值在法向正面。
 */
export function projectToSurface(surface, point) {
  const relative = subtract(point, surface.origin);
  return Object.freeze({
    u: dot(relative, surface.u),
    v: dot(relative, surface.v),
    w: dot(relative, surface.normal),
  });
}

/**
 * 台面上 (u, v) 对应的世界坐标。
 */
export function surfacePoint(surface, u, v) {
  return Object.freeze(add(surface.origin, scale(surface.u, u), scale(surface.v, v)));
}

/**
 * 采样格中心的世界坐标与台面坐标。
 */
export function cellGeometry(scene, surface, column, row) {
  const { uMin, vMin, spacing } = scene.grid;
  const u = uMin + (column + 0.5) * spacing;
  const v = vMin + (row + 0.5) * spacing;
  return Object.freeze({
    column,
    row,
    u,
    v,
    point: surfacePoint(surface, u, v),
  });
}

export { angleBetween, dot, cross, subtract, magnitude, normalized, scale, add, vector };

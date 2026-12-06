import { interpolateIntensity } from './table.js';
import { surfacePoint } from './scene.js';

/**
 * 单灯对一个采样点的照度分量。
 *
 * 照度 E = I(θ, φ) / d² · max(0, cos ε)，其中：
 * - θ 为入射方向相对灯具局部下轴的夹角（竖直角）；
 * - φ 为绕下轴的水平角，从灯具零方向朝局部 y 轴量起；
 * - d 为灯具到采样点的距离（米）；
 * - ε 为入射方向与台面法向的夹角，cos ε = max(0, n̂ · ŝ)，背向来光不计入。
 *
 * 若 θ 超出光强表的有限竖向支持范围，该灯对此点记为“不支持”，
 * 分量为 0，照度与支持标志一同返回，供界面区分“无贡献”和“表不支持”。
 */

const DEG = Math.PI / 180;

export function evaluateLampAtPoint(lamp, point, surface) {
  const delta = [point[0] - lamp.position[0], point[1] - lamp.position[1], point[2] - lamp.position[2]];
  const distance = Math.hypot(delta[0], delta[1], delta[2]);
  if (distance <= 1e-9) {
    return Object.freeze({
      supported: false,
      reason: 'coincident',
      lux: 0,
      intensity: null,
      distance: 0,
      verticalDeg: null,
      horizontalDeg: null,
      incidenceDeg: null,
      cosine: 0,
      message: '采样点与灯具位置重合，无法定义入射方向',
    });
  }
  const direction = [delta[0] / distance, delta[1] / distance, delta[2] / distance];

  // 灯具局部下轴与“灯具指向采样点”方向的夹角。
  const downDot = direction[0] * lamp.down[0] + direction[1] * lamp.down[1] + direction[2] * lamp.down[2];
  const verticalRad = Math.acos(Math.min(1, Math.max(-1, downDot)));
  const verticalDeg = verticalRad / DEG;

  let horizontalDeg;
  const horizontalComponent = direction[0] * lamp.zero[0] + direction[1] * lamp.zero[1] + direction[2] * lamp.zero[2];
  const lateralComponent = direction[0] * lamp.right[0] + direction[1] * lamp.right[1] + direction[2] * lamp.right[2];
  if (Math.hypot(horizontalComponent, lateralComponent) <= 1e-12) {
    horizontalDeg = 0;
  } else {
    horizontalDeg = Math.atan2(lateralComponent, horizontalComponent) / DEG;
    if (horizontalDeg < 0) horizontalDeg += 360;
  }

  // 入射光朝向：由采样点指向灯具。台面法向与它同向时为正照，
  // 点积为负说明灯在台面背面，这部分光不计入。
  const towardLight = [-direction[0], -direction[1], -direction[2]];
  const incidenceDot = towardLight[0] * surface.normal[0]
    + towardLight[1] * surface.normal[1]
    + towardLight[2] * surface.normal[2];
  const cosine = Math.max(0, incidenceDot);
  const incidenceDeg = Math.acos(Math.min(1, Math.max(-1, incidenceDot))) / DEG;

  const table = lamp.table;
  const intensity = interpolateIntensity(table, verticalDeg, horizontalDeg);
  if (intensity === null) {
    return Object.freeze({
      supported: false,
      reason: 'vertical-support',
      lux: 0,
      intensity: null,
      distance,
      verticalDeg,
      horizontalDeg,
      incidenceDeg,
      cosine,
      message: `竖直角 ${verticalDeg.toFixed(2)}° 超出 “${lamp.tableName}” 的竖向支持范围 `
        + `[${table.verticalMin}°, ${table.verticalMax}°]`,
    });
  }

  const lux = (intensity * lamp.multiplier * cosine) / (distance * distance);
  return Object.freeze({
    supported: true,
    reason: null,
    lux,
    intensity,
    distance,
    verticalDeg,
    horizontalDeg,
    incidenceDeg,
    cosine,
    message: null,
  });
}

/**
 * 所有启用灯具对一个点的照度叠加。
 *
 * @returns {{total:number, supportedTotal:number, components:object[], unsupported:object[]}}
 *   total 为所有灯分量之和；supportedTotal 为只计支持的灯，二者在全部支持时相同。
 */
export function evaluatePoint(scene, surface, point) {
  const components = [];
  let total = 0;
  let supportedTotal = 0;
  const unsupported = [];
  for (const lamp of scene.lamps) {
    if (!lamp.enabled) continue;
    const result = evaluateLampAtPoint(lamp, point, surface);
    components.push(Object.freeze({ lamp, ...result }));
    total += result.lux;
    if (result.supported) supportedTotal += result.lux;
    else unsupported.push(result);
  }
  return Object.freeze({
    total,
    supportedTotal,
    components: Object.freeze(components),
    unsupported: Object.freeze(unsupported),
  });
}

/**
 * 单个灯具在台面上的照度场，返回按采样点索引的数组。
 */
export function evaluateLampField(scene, surface, lamp) {
  const { bounds, columns, rows, cellCount } = gridFor(scene);
  const values = new Float64Array(cellCount);
  const supported = new Uint8Array(cellCount);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = row * columns + column;
      const u = bounds.uMin + (column + 0.5) * bounds.spacing;
      const v = bounds.vMin + (row + 0.5) * bounds.spacing;
      const point = surfacePoint(surface, u, v);
      const result = evaluateLampAtPoint(lamp, point, surface);
      values[index] = result.lux;
      supported[index] = result.supported ? 1 : 0;
    }
  }
  return Object.freeze({ values, supported, lampId: lamp.id });
}

function gridFor(scene) {
  const { uMin, uMax, vMin, vMax, spacing, columns, rows, cellCount } = scene.grid;
  return {
    bounds: { uMin, uMax, vMin, vMax, spacing },
    columns, rows, cellCount,
  };
}

export { gridFor };

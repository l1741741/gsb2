import { cellGeometry } from './scene.js';
import { evaluatePoint, gridFor } from './illuminance.js';

/**
 * 计算台面采样网格的照度场，并保留每盏灯的分量。
 *
 * values 与 cells 均按行主序排列：
 *   index = row * columns + column
 * 其中 row 沿 v 轴、column 沿 u 轴，u/v 均为台面平面坐标（米）。
 */
export function computeField(scene, surface) {
  const { columns, rows, cellCount } = gridFor(scene);
  const activeLamps = scene.lamps.filter((lamp) => lamp.enabled);

  const cells = new Array(cellCount);
  const totals = new Float64Array(cellCount);
  const lampValues = new Map();
  const lampSupported = new Map();
  for (const lamp of activeLamps) {
    lampValues.set(lamp.id, new Float64Array(cellCount));
    lampSupported.set(lamp.id, new Uint8Array(cellCount));
  }

  let maximum = 0;
  let unsupportedCells = 0;
  let unsupportedComponents = 0;

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = row * columns + column;
      const geometry = cellGeometry(scene, surface, column, row);
      const evaluation = evaluatePoint(scene, surface, geometry.point);
      const cell = Object.freeze({
        index,
        column,
        row,
        u: geometry.u,
        v: geometry.v,
        point: geometry.point,
        total: evaluation.total,
        components: evaluation.components,
        unsupported: evaluation.unsupported,
      });
      cells[index] = cell;
      totals[index] = evaluation.total;
      if (evaluation.total > maximum) maximum = evaluation.total;
      if (evaluation.unsupported.length > 0) {
        unsupportedCells += 1;
        unsupportedComponents += evaluation.unsupported.length;
      }
      for (const component of evaluation.components) {
        lampValues.get(component.lamp.id)[index] = component.lux;
        lampSupported.get(component.lamp.id)[index] = component.supported ? 1 : 0;
      }
    }
  }

  const lampFields = new Map();
  for (const lamp of activeLamps) {
    const values = lampValues.get(lamp.id);
    let lampMaximum = 0;
    for (const value of values) if (value > lampMaximum) lampMaximum = value;
    lampFields.set(lamp.id, Object.freeze({
      lamp,
      values,
      supported: lampSupported.get(lamp.id),
      maximum: lampMaximum,
    }));
  }

  let minimum = Infinity;
  for (const cell of cells) if (cell.total < minimum) minimum = cell.total;
  if (!Number.isFinite(minimum)) minimum = 0;

  const enabledLampCount = activeLamps.length;
  return Object.freeze({
    surface,
    columns,
    rows,
    cellCount,
    cells: Object.freeze(cells),
    totals,
    lampFields,
    enabledLampCount,
    maximum,
    minimum,
    unsupportedCells,
    unsupportedComponents,
    // 叠加视图中若某格有灯超出竖向支持范围，需要在图上标出，避免把 0 当成真实的暗。
    hasUnsupported: unsupportedComponents > 0,
  });
}

export function fieldValueForDisplay(field, view, index) {
  if (view === 'total' || view === null || view === undefined) {
    return field.totals[index];
  }
  const entry = field.lampFields.get(view);
  if (!entry) throw new RangeError(`未知的灯具视图 ${JSON.stringify(view)}`);
  return entry.values[index];
}

export function fieldMaximumForDisplay(field, view, lockedMax = null) {
  if (Number.isFinite(lockedMax) && lockedMax > 0) return lockedMax;
  if (view === 'total' || view === null || view === undefined) return field.maximum;
  const entry = field.lampFields.get(view);
  if (!entry) throw new RangeError(`未知的灯具视图 ${JSON.stringify(view)}`);
  return entry.maximum;
}

/**
 * 可选的照度色标（勒克斯，闭区间）。用于对比两套灯位时锁定同一色标。
 */
export function createScale(minLux = 0, maxLux) {
  if (!Number.isFinite(minLux) || minLux < 0) throw new RangeError('色标下限必须是非负数值');
  if (!Number.isFinite(maxLux) || maxLux <= minLux) throw new RangeError('色标上限必须大于下限');
  return Object.freeze({ minLux, maxLux, locked: true });
}

export const DEFAULT_SCALE = Object.freeze({ minLux: 0, maxLux: null, locked: false });

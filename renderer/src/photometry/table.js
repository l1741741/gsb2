/**
 * 光强表（配光表）解析与校验。
 *
 * 约定：
 * - 竖直角 0° 表示灯具局部下轴（正下方），90° 表示水平面，180° 表示正上方。
 * - 水平角绕局部下轴一周，单位为度；水平角度表以 0° 起算，首尾按 360° 周期接上。
 * - 坎德拉矩阵的行对应竖直角，列对应水平角。
 *
 * 本模块只处理纯数据，不依赖浏览器。
 */

const EPS = 1e-9;
const ANGLE_EPS = 1e-7;

const TABLE_LABELS = Object.freeze({
  vertical: '竖向角度表',
  horizontal: '水平角度表',
  matrix: '坎德拉矩阵',
});

export class PhotometryTableError extends Error {
  constructor(table, message, details = {}) {
    super(`${TABLE_LABELS[table] ?? table}：${message}`);
    this.name = 'PhotometryTableError';
    this.table = table;
    Object.assign(this, details);
  }
}

export class PhotometryWarning extends Error {
  constructor(code, table, message, details = {}) {
    super(message);
    this.name = 'PhotometryWarning';
    this.code = code;
    this.table = table;
    Object.assign(this, details);
  }
}

function fail(table, message, details) {
  throw new PhotometryTableError(table, message, details);
}

function assertFiniteNumber(value, table, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(table, `${path} 必须是有限数值，实际为 ${JSON.stringify(value)}`);
  }
  return value;
}

function assertArray(value, table, path) {
  if (!Array.isArray(value)) {
    fail(table, `${path} 必须是数组`);
  }
  return value;
}

function nearlyEqual(a, b, tolerance = 1e-9) {
  return Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));
}

function validateVertical(angles) {
  assertArray(angles, 'vertical', 'verticalAngles');
  if (angles.length < 2) {
    fail('vertical', '至少需要两个竖向角度，才能插值');
  }
  const result = [];
  for (let i = 0; i < angles.length; i += 1) {
    const value = assertFiniteNumber(angles[i], 'vertical', `verticalAngles[${i}]`);
    if (value < -EPS || value > 180 + EPS) {
      fail('vertical', `竖向角度 ${value}° 超出 [0°, 180°] 范围（下标 ${i}）`, { index: i, value });
    }
    if (i > 0 && !(value > result[i - 1])) {
      fail(
        'vertical',
        `竖向角度必须严格递增，但第 ${i - 1} 个 ${result[i - 1]}° 与第 ${i} 个 ${value}° 未递增`,
        { index: i, previous: result[i - 1], value },
      );
    }
    result.push(value);
  }
  return result;
}

function validateHorizontal(angles) {
  assertArray(angles, 'horizontal', 'horizontalAngles');
  if (angles.length === 0) {
    fail('horizontal', '水平角度表不能为空');
  }
  const result = [];
  for (let i = 0; i < angles.length; i += 1) {
    const value = assertFiniteNumber(angles[i], 'horizontal', `horizontalAngles[${i}]`);
    if (value < -EPS || value > 360 + EPS) {
      fail('horizontal', `水平角度 ${value}° 超出 [0°, 360°] 范围（下标 ${i}）`, { index: i, value });
    }
    if (i > 0 && !(value > result[i - 1])) {
      fail(
        'horizontal',
        `水平角度必须严格递增，但第 ${i - 1} 个 ${result[i - 1]}° 与第 ${i} 个 ${value}° 未递增`,
        { index: i, previous: result[i - 1], value },
      );
    }
    result.push(value);
  }
  if (!nearlyEqual(result[0], 0, 1e-9)) {
    fail('horizontal', `水平角度表必须以 0° 起算（零方向），实际首项为 ${result[0]}°`, {
      first: result[0],
    });
  }
  return result;
}

function validateCandela(candela, verticalCount, horizontalCount) {
  assertArray(candela, 'matrix', 'candela 必须是按竖向角度分行的二维数组');
  if (candela.length !== verticalCount) {
    fail(
      'matrix',
      `坎德拉矩阵行数 ${candela.length} 与竖向角度个数 ${verticalCount} 不一致`,
      { expected: verticalCount, actual: candela.length },
    );
  }
  for (let row = 0; row < candela.length; row += 1) {
    const values = candela[row];
    assertArray(values, 'matrix', `candela[${row}]`);
    if (values.length !== horizontalCount) {
      fail(
        'matrix',
        `坎德拉矩阵第 ${row} 行有 ${values.length} 列，与水平角度个数 ${horizontalCount} 不一致`,
        { row, expected: horizontalCount, actual: values.length },
      );
    }
    for (let column = 0; column < values.length; column += 1) {
      const value = assertFiniteNumber(values[column], 'matrix', `candela[${row}][${column}]`);
      if (value < 0) {
        fail('matrix', `坎德拉值不能为负：candela[${row}][${column}] = ${value}`, { row, column, value });
      }
    }
  }
  return candela.map((values) => [...values]);
}

/**
 * 创建一个经过校验的光强表。
 *
 * @param {object} input
 * @param {number[]} input.verticalAngles 竖直角（度），从局部下轴量起，严格递增
 * @param {number[]} input.horizontalAngles 水平角（度），0° 起算，严格递增
 * @param {number[][]} input.candela 坎德拉矩阵
 * @param {number} [input.axisRowTolerance=1e-6] 正下方向行的相对一致性容差
 * @returns {object} 冻结的光强表描述
 */
export function createPhotometricTable(input = {}) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('光强表输入必须是对象');
  }
  const verticalAngles = validateVertical(input.verticalAngles);
  const declaredHorizontal = validateHorizontal(input.horizontalAngles);
  const candela = validateCandela(input.candela, verticalAngles.length, declaredHorizontal.length);

  const warnings = [];
  let horizontalAngles = declaredHorizontal;
  let wrapMode = 'periodic';

  // 可接受的两种水平表写法：
  // 1) 末项小于 360°，末项到首项按周期隐式接上；
  // 2) 末项恰为 360°，其光强行必须等于 0° 行，然后去掉重复列。
  if (declaredHorizontal.length > 1 && declaredHorizontal.at(-1) >= 360 - ANGLE_EPS) {
    // 末项正好是 360° 时视为闭合列；其数值必须与 0° 列一致，然后去掉重复列。

    wrapMode = 'closed';
    const firstRow = candela.map((row) => row[0]);
    const lastRow = candela.map((row) => row.at(-1));
    for (let i = 0; i < firstRow.length; i += 1) {
      const maxValue = Math.max(1, Math.abs(firstRow[i]), Math.abs(lastRow[i]));
      if (Math.abs(firstRow[i] - lastRow[i]) > 1e-9 * maxValue) {
        fail(
          'horizontal',
          `水平角度表首尾未按一周接上：${verticalAngles[i]}° 行的 0° 值为 ${firstRow[i]} cd，360° 值为 ${lastRow[i]} cd`,
          { verticalAngle: verticalAngles[i], first: firstRow[i], last: lastRow[i] },
        );
      }
    }
    horizontalAngles = declaredHorizontal.slice(0, -1);
    for (const row of candela) row.pop();
    if (horizontalAngles.length === 0) {
      fail('horizontal', '水平角度表去掉重复的 360° 列后为空');
    }
  }

  const horizontalNodeCount = horizontalAngles.length;
  const verticalMin = verticalAngles[0];
  const verticalMax = verticalAngles.at(-1);

  let axisRowIndex = -1;
  let axisValue = null;
  let downConsistency = null;
  for (let i = 0; i < verticalAngles.length; i += 1) {
    if (Math.abs(verticalAngles[i]) <= ANGLE_EPS) {
      axisRowIndex = i;
      break;
    }
  }
  if (axisRowIndex >= 0) {
    const row = candela[axisRowIndex];
    let min = row[0];
    let max = row[0];
    for (const value of row) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
    let sum = 0;
    for (const value of row) sum += value;
    axisValue = sum / row.length;
    const tolerance = Number.isFinite(input.axisRowTolerance)
      ? Math.max(0, input.axisRowTolerance)
      : 1e-6;
    const scale = Math.max(1, Math.abs(max), Math.abs(min));
    const spread = max - min;
    downConsistency = {
      min,
      max,
      mean: axisValue,
      spread,
      consistent: spread <= tolerance * scale,
      tolerance,
    };
    if (!downConsistency.consistent) {
      warnings.push(new PhotometryWarning(
        'down-axis-inconsistent',
        'vertical',
        `竖向角度表的 ${verticalAngles[axisRowIndex]}°（局部正下方向）行随水平角不一致：`
          + `最小 ${min} cd、最大 ${max} cd（差值 ${spread} cd）。该方向的光强应对所有水平角一致，`
          + '请核对这张竖向角度表；估算时按该行平均值计算正下方向。',
        { verticalAngle: verticalAngles[axisRowIndex], ...downConsistency },
      ));
    }
  }

  return Object.freeze({
    verticalAngles: Object.freeze(verticalAngles),
    horizontalAngles: Object.freeze(horizontalAngles),
    candela: Object.freeze(candela.map((row) => Object.freeze(row))),
    verticalCount: verticalAngles.length,
    horizontalNodeCount,
    verticalMin,
    verticalMax,
    verticalSupport: Object.freeze([verticalMin, verticalMax]),
    horizontalSpan: 360,
    horizontalWrapMode: wrapMode,
    wrapColumnDropped: wrapMode === 'closed' ? 1 : 0,
    axisRowIndex,
    axisValue,
    downConsistency,
    warnings: Object.freeze(warnings),
  });
}

function rowAtHorizontal(table, rowIndex, horizontalDeg) {
  if (table.horizontalNodeCount === 1) return table.candela[rowIndex][0];
  if (rowIndex === table.axisRowIndex && table.axisValue !== null) {
    // 正下方向在物理上不依赖水平角；该行即使有轻微不一致，也按平均值连续处理。
    return table.axisValue;
  }
  const nodes = table.horizontalAngles;
  const value = ((horizontalDeg % 360) + 360) % 360;
  let low = 0;
  let high = nodes.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const node = nodes[middle];
    if (Math.abs(value - node) <= ANGLE_EPS) return table.candela[rowIndex][middle];
    if (node < value) low = middle + 1;
    else high = middle - 1;
  }
  if (low >= nodes.length) {
    // 落在最后一个节点到 360° 的区间，下一节点是 0° + 360°。
    const left = nodes.at(-1);
    const right = nodes[0] + 360;
    const t = (value - left) / (right - left);
    return table.candela[rowIndex].at(-1) * (1 - t) + table.candela[rowIndex][0] * t;
  }
  const left = nodes[low - 1];
  const right = nodes[low];
  const t = (value - left) / (right - left);
  return table.candela[rowIndex][low - 1] * (1 - t) + table.candela[rowIndex][low] * t;
}

/**
 * 在光强表上做双线性插值（水平方向按 360° 周期回绕）。
 * 返回 null 表示该方向超出竖向角度表的有限支持范围；调用方应把它当作
 * “竖向角度表不支持该方向”，而不是静默使用 0 或边缘值。
 *
 * @param {object} table createPhotometricTable 的返回值
 * @param {number} verticalDeg 竖直角（度）
 * @param {number} horizontalDeg 水平角（度）
 * @returns {number|null}
 */
export function interpolateIntensity(table, verticalDeg, horizontalDeg) {
  if (!Number.isFinite(verticalDeg) || !Number.isFinite(horizontalDeg)) {
    throw new TypeError('插值角度必须是有限数值');
  }
  if (verticalDeg < table.verticalMin - ANGLE_EPS || verticalDeg > table.verticalMax + ANGLE_EPS) {
    return null;
  }
  // 把贴着边界的角度夹到节点上，避免“通过范围检查却在二分中落到表外”。
  const clamped = Math.min(table.verticalMax, Math.max(table.verticalMin, verticalDeg));
  if (table.axisRowIndex >= 0
    && Math.abs(clamped - table.verticalAngles[table.axisRowIndex]) <= ANGLE_EPS) {
    return table.axisValue;
  }
  const angles = table.verticalAngles;
  let low = 0;
  let high = angles.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const node = angles[middle];
    if (Math.abs(clamped - node) <= ANGLE_EPS) {
      return rowAtHorizontal(table, middle, horizontalDeg);
    }
    if (node < clamped) low = middle + 1;
    else high = middle - 1;
  }
  if (low >= angles.length || low === 0) {
    return null;
  }
  const t = (clamped - angles[low - 1]) / (angles[low] - angles[low - 1]);
  const lower = rowAtHorizontal(table, low - 1, horizontalDeg);
  const upper = rowAtHorizontal(table, low, horizontalDeg);
  return lower * (1 - t) + upper * t;
}

/**
 * 按固定竖直角沿水平方向采样一周，便于核对水平表首尾接缝是否连续。
 * 返回按给定步进取样的数组；超出竖向支持范围时 intensity 为 null。
 */
export function sampleHorizontalRing(table, verticalDeg, stepDeg = 30) {
  if (!Number.isFinite(stepDeg) || stepDeg <= 0) throw new RangeError('stepDeg 必须为正数');
  const values = [];
  for (let angle = 0; angle < 360; angle += stepDeg) {
    values.push(Object.freeze({
      horizontalDeg: angle,
      intensity: interpolateIntensity(table, verticalDeg, angle),
    }));
  }
  return Object.freeze(values);
}

export const TABLE_LABEL = TABLE_LABELS;

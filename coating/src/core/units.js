// 单位定义与换算。网格坐标始终以声明单位存储，面积/长度先按声明单位计算，
// 再按需换算到 SI 或显示单位——非均匀缩放发生在坐标变换阶段，与单位无关。

export const UNITS = Object.freeze({
  mm: { label: '毫米', short: 'mm', toMeter: 0.001 },
  cm: { label: '厘米', short: 'cm', toMeter: 0.01 },
  m: { label: '米', short: 'm', toMeter: 1 },
  in: { label: '英寸', short: 'in', toMeter: 0.0254 },
});

export const UNIT_ALIASES = Object.freeze({
  millimeter: 'mm', millimeters: 'mm', 毫米: 'mm', 公厘: 'mm',
  centimeter: 'cm', centimeters: 'cm', 厘米: 'cm', 公分: 'cm',
  meter: 'm', meters: 'm', metre: 'm', metres: 'm', 米: 'm', 公尺: 'm',
  inch: 'in', inches: 'in', 英寸: 'in', 吋: 'in',
});

export function normalizeUnit(value) {
  if (value == null) return null;
  const key = String(value).trim().toLowerCase();
  if (UNITS[key]) return key;
  return UNIT_ALIASES[key] ?? null;
}

export function unitToMeter(unit) {
  const u = normalizeUnit(unit);
  return u ? UNITS[u].toMeter : 1;
}

// 把 lengthValue（fromUnit 下的长度）换算到 toUnit。
export function convertLength(value, fromUnit, toUnit) {
  const f = unitToMeter(fromUnit);
  const t = unitToMeter(toUnit);
  return (value * f) / t;
}

// 把面积值（fromUnit 下的平方单位）换算到 toUnit 的平方单位。
// 注意：value 已经是面积，只对线性单位因子取平方，不能再平方数值本身。
export function convertArea(value, fromUnit, toUnit) {
  const f = unitToMeter(fromUnit);
  const t = unitToMeter(toUnit);
  return value * (f / t) ** 2;
}

// 按数量级选择合适的小数位，避免 mm² 出现一长串小数。
export function formatNumber(value, { digits } = {}) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  let d = digits;
  if (d === undefined) {
    if (abs === 0) d = 0;
    else if (abs >= 1000) d = 1;
    else if (abs >= 100) d = 2;
    else if (abs >= 1) d = 3;
    else d = 4;
  }
  return value.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: d });
}

export function formatArea(value, unit) {
  const u = normalizeUnit(unit) ?? 'm';
  return `${formatNumber(value)} ${UNITS[u].short}²`;
}

export function formatLength(value, unit) {
  const u = normalizeUnit(unit) ?? 'm';
  return `${formatNumber(value)} ${UNITS[u].short}`;
}

// Project loading and validation. A project JSON describes route geometry,
// established colors (some protected), the allowed dash/marker combinations,
// day/night themes and test zoom levels. Nothing in this file mutates colors.

import { parseColor } from './color.js';
import { normalizeAllowed, normalizeRouteStyle } from './styles.js';

export const DEFAULT_THRESHOLDS = Object.freeze({
  // CIEDE2000 below this is treated as a color collapse under a vision mode.
  deltaE: 8,
  // Minimum WCAG contrast between route color and panel background.
  contrast: 3,
});

export const DEFAULT_TOLERANCES = Object.freeze({
  // Points closer than this are treated as the same junction / shared vertex.
  sharedPoint: 0.75,
  // Centerline gaps below this are flagged as near-parallel at full scale.
  nearGap: 6,
  // Smallest on-screen gap (px) allowed at the smallest test zoom.
  minScreenGap: 3,
  // Lane spacing for shared corridors, in route coordinate units.
  laneSpacing: 7,
});

const DEFAULT_THEMES = Object.freeze({
  day: {
    label: '白天',
    background: '#f4f1e8',
    surface: '#e6e0d0',
    grid: '#d3ccba',
    labelColor: '#3a3830',
    casing: '#ffffff',
  },
  night: {
    label: '夜间',
    background: '#101722',
    surface: '#18222f',
    grid: '#243142',
    labelColor: '#d7e0ea',
    casing: '#05080d',
  },
});

function assert(condition, message) {
  if (!condition) throw new TypeError(message);
}

function validatePoints(points, routeId) {
  assert(Array.isArray(points) && points.length >= 2, `路线 ${routeId} 至少需要两个坐标点`);
  return points.map((point, index) => {
    assert(typeof point === 'object', `路线 ${routeId} 的第 ${index} 个点格式无效`);
    assert(Number.isFinite(point.x) && Number.isFinite(point.y),
      `路线 ${routeId} 的第 ${index} 个点必须是有限的 x/y 数值`);
    return { x: point.x, y: point.y };
  });
}

export function loadProject(data) {
  assert(data && typeof data === 'object', '项目文件必须是 JSON 对象');
  assert(typeof data.name === 'string' && data.name.length > 0, '项目缺少 name 字段');

  const allowed = normalizeAllowed(data);
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(data.thresholds ?? {}) };
  const tolerances = { ...DEFAULT_TOLERANCES, ...(data.tolerances ?? {}) };
  for (const [key, value] of Object.entries(thresholds)) {
    assert(Number.isFinite(value) && value > 0, `阈值 ${key} 必须为正数`);
  }
  for (const [key, value] of Object.entries(tolerances)) {
    assert(Number.isFinite(value) && value > 0, `容差 ${key} 必须为正数`);
  }

  const themes = {};
  const inputThemes = data.themes ?? DEFAULT_THEMES;
  for (const themeName of ['day', 'night']) {
    const theme = { ...DEFAULT_THEMES[themeName], ...(inputThemes[themeName] ?? {}) };
    for (const colorField of ['background', 'surface', 'grid', 'labelColor', 'casing']) {
      parseColor(theme[colorField]);
    }
    themes[themeName] = theme;
  }

  assert(Array.isArray(data.routes) && data.routes.length > 0, '项目至少需要一条路线');
  const ids = new Set();
  const routes = data.routes.map((raw) => {
    assert(typeof raw.id === 'string' && raw.id.length > 0, '路线缺少 id');
    assert(!ids.has(raw.id), `路线 id 重复: ${raw.id}`);
    ids.add(raw.id);
    parseColor(raw.color);
    const points = validatePoints(raw.points, raw.id);
    const route = {
      id: raw.id,
      label: typeof raw.label === 'string' ? raw.label : raw.id,
      color: raw.color,
      // "protected" shields the established COLOR only. Line styles are a
      // separate channel and stay adjustable unless styleLocked is set.
      protected: raw.protected === true,
      styleLocked: raw.styleLocked === true,
      points,
      style: null,
    };
    route.style = normalizeRouteStyle(raw, allowed);
    return route;
  });

  const visionModes = data.visionModes ?? ['normal', 'protanopia', 'deuteranopia', 'tritanopia', 'achromatopsia'];
  assert(Array.isArray(visionModes) && visionModes.length > 0, 'visionModes 不能为空');
  const knownModes = ['normal', 'protanopia', 'deuteranopia', 'tritanopia', 'achromatopsia'];
  for (const mode of visionModes) {
    assert(knownModes.includes(mode), `未知视觉模拟模式: ${mode}`);
  }

  const testZooms = data.testZooms ?? [
    { label: '全图 100%', scale: 1 },
    { label: '缩览 60%', scale: 0.6 },
    { label: '缩览 35%', scale: 0.35 },
  ];
  assert(Array.isArray(testZooms) && testZooms.length > 0, 'testZooms 不能为空');
  for (const zoom of testZooms) {
    assert(Number.isFinite(zoom.scale) && zoom.scale > 0, 'testZooms 的 scale 必须为正数');
  }

  const minZoomScale = Math.min(...testZooms.map((zoom) => zoom.scale));

  return {
    name: data.name,
    description: data.description ?? '',
    routes,
    allowed,
    thresholds,
    tolerances,
    themes,
    visionModes,
    testZooms,
    minZoomScale,
  };
}

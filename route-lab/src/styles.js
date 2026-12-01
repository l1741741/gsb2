// 允许的线形 × 标记组合目录、路线样式解析与“只改样式、不碰保护色”的推荐分配。

export const PATTERNS = {
  solid: { id: 'solid', label: '实线', dash: null, cap: 'round' },
  dashed: { id: 'dashed', label: '长虚线', dash: '15 8', cap: 'round' },
  dotted: { id: 'dotted', label: '点线', dash: '0.1 8', cap: 'round' },
  dashdot: { id: 'dashdot', label: '点划线', dash: '17 6 2.5 6', cap: 'round' },
  shortdash: { id: 'shortdash', label: '短虚线', dash: '8 5', cap: 'butt' },
};

export const MARKERS = {
  none: { id: 'none', label: '无标记' },
  circle: { id: 'circle', label: '圆点' },
  square: { id: 'square', label: '方形' },
  triangle: { id: 'triangle', label: '三角' },
  diamond: { id: 'diamond', label: '菱形' },
};

// 目录中的每个组合都是“线形 + 标记”的既定允许搭配；width 为设计单位线宽。
export const COMBO_CATALOG = [
  { id: 'solid-circle', pattern: 'solid', marker: 'circle', width: 3.6, label: '实线 + 圆点' },
  { id: 'dashed-square', pattern: 'dashed', marker: 'square', width: 3.4, label: '长虚线 + 方形' },
  { id: 'dashdot-triangle', pattern: 'dashdot', marker: 'triangle', width: 3.4, label: '点划线 + 三角' },
  { id: 'dotted-diamond', pattern: 'dotted', marker: 'diamond', width: 3.2, label: '点线 + 菱形' },
  { id: 'shortdash-none', pattern: 'shortdash', marker: 'none', width: 3.2, label: '短虚线 + 无标记' },
  { id: 'solid-none', pattern: 'solid', marker: 'none', width: 3.6, label: '实线 + 无标记' },
  { id: 'dashed-none', pattern: 'dashed', marker: 'none', width: 3.4, label: '长虚线 + 无标记' },
];

export const COMBO_BY_ID = Object.fromEntries(COMBO_CATALOG.map((c) => [c.id, c]));
export const ALL_COMBO_IDS = COMBO_CATALOG.map((c) => c.id);

export function comboKey(style) {
  return `${style.pattern}|${style.marker}`;
}

// 解析一条路线当前生效的样式。override[routeId] 为状态里选择的 comboId，
// 缺省回退到数据中 route.style.combo，再回退到 solid-circle。
export function resolveRouteStyle(route, overrideComboId = null) {
  const comboId = overrideComboId ?? route.style?.combo ?? null;
  const combo = comboId && COMBO_BY_ID[comboId];
  if (combo) {
    return {
      comboId: combo.id,
      pattern: combo.pattern,
      marker: combo.marker,
      width: route.style?.width ?? combo.width,
    };
  }
  return {
    comboId: null,
    pattern: route.style?.pattern ?? 'solid',
    marker: route.style?.marker ?? 'circle',
    width: route.style?.width ?? 3.4,
  };
}

// state.styles: { [routeId]: comboId }；返回 { [routeId]: resolvedStyle }
export function resolveDatasetStyles(dataset, override = {}) {
  const result = {};
  for (const route of dataset.routes) {
    result[route.id] = resolveRouteStyle(route, override[route.id] ?? null);
  }
  return result;
}

export function allowedComboIds(route) {
  const list = route.allowedCombos;
  if (!Array.isArray(list) || list.length === 0) return [...ALL_COMBO_IDS];
  return list.filter((id) => COMBO_BY_ID[id]);
}

export function isComboAllowed(route, comboId) {
  if (!comboId) return false;
  return allowedComboIds(route).includes(comboId);
}

// 推荐分配：在每条路线“允许的组合”内，为所有路线分配互不相同的组合。
// 只返回 comboId，绝不触碰颜色。贪心 + 回溯；无解时返回 null（由调用方保留问题）。
export function recommendStyles(dataset) {
  const routes = dataset.routes ?? [];
  // 优先带标记、区分度高的组合，让关键冲突路线先拿到强区分样式
  const preference = [
    'solid-circle', 'dashed-square', 'dashdot-triangle', 'dotted-diamond',
    'shortdash-none', 'solid-none', 'dashed-none',
  ];
  const allowed = routes.map((r) => {
    const ids = allowedComboIds(r);
    return [...ids].sort((a, b) => preference.indexOf(a) - preference.indexOf(b));
  });
  const assignment = {};
  const used = new Set();

  function backtrack(i) {
    if (i === routes.length) return true;
    const routeId = routes[i].id;
    for (const comboId of allowed[i]) {
      if (used.has(comboId)) continue;
      used.add(comboId);
      assignment[routeId] = comboId;
      if (backtrack(i + 1)) return true;
      used.delete(comboId);
      delete assignment[routeId];
    }
    return false;
  }

  return backtrack(0) ? { ...assignment } : null;
}

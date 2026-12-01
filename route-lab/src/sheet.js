// 样张 SVG 模型与渲染：buildSheetModel 产出与 DOM/字符串无关的节点树，
// serializeSheet 用于 CLI/导出（独立 SVG 文件），createSheetElement 用于浏览器实时预览。
// 两者消费同一模型，保证预览与导出一致。另含 2×2 昼/夜 × 色觉模拟对照页合成。

import {
  pathFromPoints, polylineMetrics, pointAtLength, add, scaleVec,
} from './geometry.js';
import { cvdFilterValues, SIM_LABEL } from './cvd.js';
import { PATTERNS } from './styles.js';
import { routeDisplayPoints } from './layout.js';

export const SVG_NS = 'http://www.w3.org/2000/svg';

// 字体栈用于 SVG 属性；统一用单引号包裹中文字体名，避免与双引号属性定界冲突。
export const FONT_STACK = "ui-sans-serif, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";

export const COMPARISON_VIEWS = [
  { background: 'day', sim: 'normal', caption: '白天背景 · 正常色觉' },
  { background: 'day', sim: 'deuteranopia', caption: '白天背景 · 绿色盲（Deuteranopia）模拟' },
  { background: 'night', sim: 'normal', caption: '夜里背景 · 正常色觉' },
  { background: 'night', sim: 'deuteranopia', caption: '夜里背景 · 绿色盲（Deuteranopia）模拟' },
];

export const COMPARISON_LAYOUT = {
  width: 1600,
  height: 1340,
  titleY: 46,
  subtitleY: 74,
  panels: [
    { x: 40, y: 118, w: 760, h: 560 },
    { x: 800, y: 118, w: 760, h: 560 },
    { x: 40, y: 726, w: 760, h: 560 },
    { x: 800, y: 726, w: 760, h: 560 },
  ],
  footerY: 1318,
};

function N(tag, attrs = {}, extra = {}) {
  return { tag, attrs, text: extra.text ?? null, children: extra.children ?? [] };
}

function markerPositions(points, spacing = 84) {
  const metrics = polylineMetrics(points);
  if (metrics.total <= 0) return [];
  // 按目标间距把整条路径等分，标记落在等分点（含两端），
  // 避免端点标记与最后一个间隔标记在短末端相撞。
  const intervals = Math.max(1, Math.round(metrics.total / spacing));
  const positions = [];
  const seen = new Set();
  for (let k = 0; k <= intervals; k += 1) {
    const L = (metrics.total * k) / intervals;
    const p = pointAtLength(points, metrics, L);
    const key = `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    if (!seen.has(key)) {
      seen.add(key);
      positions.push(p);
    }
  }
  return positions;
}

function markerNode(shape, x, y, color, halo) {
  const common = { fill: color, stroke: halo, 'stroke-width': 1.8 };
  if (shape === 'circle') {
    return N('circle', { cx: Number(x.toFixed(2)), cy: Number(y.toFixed(2)), r: 5.2, ...common });
  }
  if (shape === 'square') {
    return N('rect', {
      x: Number((x - 4.7).toFixed(2)), y: Number((y - 4.7).toFixed(2)),
      width: 9.4, height: 9.4, rx: 1.4, ...common,
    });
  }
  if (shape === 'triangle') {
    return N('polygon', {
      points: `${x.toFixed(2)},${(y - 6.4).toFixed(2)} ${(x + 6).toFixed(2)},${(y + 4.8).toFixed(2)} ${(x - 6).toFixed(2)},${(y + 4.8).toFixed(2)}`,
      ...common,
    });
  }
  if (shape === 'diamond') {
    return N('polygon', {
      points: `${x.toFixed(2)},${(y - 6.2).toFixed(2)} ${(x + 6.2).toFixed(2)},${y.toFixed(2)} ${x.toFixed(2)},${(y + 6.2).toFixed(2)} ${(x - 6.2).toFixed(2)},${y.toFixed(2)}`,
      ...common,
    });
  }
  return null;
}

function buildLegend(dataset, state, report, bg) {
  const routes = dataset.routes;
  const boxW = 318;
  const padX = 16;
  const rowH = 30;
  const headerH = 42;
  const annoRows = 3;
  const boxH = headerH + routes.length * rowH + annoRows * 26 + 14;
  const W = dataset.meta.viewBox[2];
  const margin = 22;
  const ly = margin;
  // 图例锚点由样例元数据决定，避免压住该样例的关键交点/分流支。
  const position = dataset.meta.legendPosition ?? 'top-right';
  const lx = position === 'top-left'
    ? margin
    : position === 'top-center'
      ? (W - boxW) / 2
      : W - boxW - margin;
  const children = [];

  children.push(N('rect', {
    x: lx, y: ly, width: boxW, height: boxH, rx: 12,
    fill: bg.base, 'fill-opacity': 0.95, stroke: bg.blockEdge ?? bg.muted, 'stroke-width': 1.2,
  }));
  children.push(N('text', {
    x: lx + padX, y: ly + 27, 'font-size': 15, 'font-weight': 700, fill: bg.ink,
    'font-family': 'ui-sans-serif, system-ui, -apple-system, sans-serif',
  }, { text: '图例 · 当前方案' }));
  const viewText = `${state.background === 'night' ? '夜里' : '白天'} · ${state.sim === 'normal' ? '正常色觉' : SIM_LABEL[state.sim]?.split(' ')[0] ?? state.sim}`;
  children.push(N('text', {
    x: lx + boxW - padX, y: ly + 27, 'font-size': 11, fill: bg.muted, 'text-anchor': 'end',
    'font-family': 'ui-sans-serif, system-ui, sans-serif',
  }, { text: viewText }));

  routes.forEach((route, i) => {
    const cy = ly + headerH + i * rowH + rowH / 2;
    const style = report.styles[route.id];
    const x0 = lx + padX;
    const x1 = x0 + 46;
    const dash = PATTERNS[style.pattern]?.dash;
    children.push(N('path', {
      d: `M ${x0} ${cy} L ${x1} ${cy}`, fill: 'none', stroke: route.color,
      'stroke-width': style.width, 'stroke-linecap': PATTERNS[style.pattern]?.cap ?? 'round',
      ...(dash ? { 'stroke-dasharray': dash } : {}),
    }));
    if (style.marker && style.marker !== 'none') {
      const mk = markerNode(style.marker, (x0 + x1) / 2, cy, route.color, bg.base);
      if (mk) children.push(mk);
    }
    children.push(N('text', {
      x: x1 + 12, y: cy, 'font-size': 13.5, fill: bg.ink, 'dominant-baseline': 'central',
      'font-family': 'ui-sans-serif, system-ui, sans-serif',
    }, { text: route.name }));
    if (route.protectedColor !== false) {
      children.push(N('text', {
        x: lx + boxW - padX, y: cy, 'font-size': 10.5, fill: bg.muted, 'text-anchor': 'end',
        'dominant-baseline': 'central', 'font-family': 'ui-sans-serif, system-ui, sans-serif',
      }, { text: '保护色' }));
    }
  });

  const annoY0 = ly + headerH + routes.length * rowH + 6;
  // 共享路段
  let ay = annoY0 + 13;
  children.push(N('path', {
    d: `M ${lx + padX} ${ay} L ${lx + padX + 46} ${ay}`, stroke: '#f59e0b',
    'stroke-opacity': 0.35, 'stroke-width': 10, 'stroke-linecap': 'round', fill: 'none',
  }));
  children.push(N('text', {
    x: lx + padX + 60, y: ay, 'font-size': 12, fill: bg.ink, 'dominant-baseline': 'central',
    'font-family': 'ui-sans-serif, system-ui, sans-serif',
  }, { text: '共享路段：横向车道分离' }));
  // 交点
  ay += 26;
  children.push(N('circle', {
    cx: lx + padX + 23, cy: ay, r: 6.5, fill: bg.base, stroke: bg.emphasis,
    'stroke-width': 1.6, 'stroke-dasharray': '3 3',
  }));
  children.push(N('text', {
    x: lx + padX + 60, y: ay, 'font-size': 12, fill: bg.ink, 'dominant-baseline': 'central',
    'font-family': 'ui-sans-serif, system-ui, sans-serif',
  }, { text: '平面交点：仅一点相交' }));
  // 极近线
  ay += 26;
  children.push(N('path', {
    d: `M ${lx + padX} ${ay - 2.5} L ${lx + padX + 46} ${ay - 2.5} M ${lx + padX} ${ay + 2.5} L ${lx + padX + 46} ${ay + 2.5}`,
    stroke: bg.ink, 'stroke-width': 2.4, 'stroke-linecap': 'round', fill: 'none',
  }));
  children.push(N('text', {
    x: lx + padX + 60, y: ay, 'font-size': 12, fill: bg.ink, 'dominant-baseline': 'central',
    'font-family': 'ui-sans-serif, system-ui, sans-serif',
  }, { text: '极近线：缩放核验净距' }));

  return N('g', { class: 'legend' }, { children });
}

export function buildSheetModel(dataset, state, report, options = {}) {
  const uid = options.uid ?? 'main';
  const W = dataset.meta.viewBox[2];
  const H = dataset.meta.viewBox[3];
  const bg = dataset.backgrounds[state.background] ?? dataset.backgrounds.day;
  const sim = state.sim ?? 'normal';
  const filterId = sim !== 'normal' ? `cvd-${sim}-${uid}` : null;
  const filterValues = filterId ? cvdFilterValues(sim) : null;
  const nodes = [];
  const font = FONT_STACK;

  // 背景
  nodes.push(N('rect', { x: 0, y: 0, width: W, height: H, fill: bg.base }));

  // 地图上下文：水域 / 公园 / 街区地块 / 道路网
  for (const water of dataset.map.water ?? []) {
    if (Array.isArray(water.points)) {
      nodes.push(N('polygon', { points: water.points.map((p) => p.map((v) => Number(v.toFixed(1))).join(',')).join(' '), fill: bg.water ?? '#b9d8e8' }));
    } else {
      nodes.push(N('rect', { x: water.x, y: water.y, width: water.width, height: water.height, fill: bg[water.fillKey] ?? bg.water ?? '#b9d8e8' }));
    }
  }
  for (const park of dataset.map.parks ?? []) {
    nodes.push(N('rect', {
      x: park.x, y: park.y, width: park.width, height: park.height,
      rx: park.radius ?? 12, ry: park.radius ?? 12,
      fill: bg[park.fillKey] ?? bg.park,
    }));
  }
  for (const block of dataset.map.blocks ?? []) {
    nodes.push(N('rect', {
      x: block.x, y: block.y, width: block.width, height: block.height, rx: 4,
      fill: bg.block, stroke: bg.blockEdge, 'stroke-width': 1,
    }));
  }
  for (const road of dataset.map.roads ?? []) {
    nodes.push(N('path', {
      d: pathFromPoints(road.points), fill: 'none', stroke: bg.road,
      'stroke-width': road.width ?? 22, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }));
  }

  // 重叠高亮：共享走廊色带 + 标注
  if (state.overlays !== false) {
    for (const cor of report.corridors) {
      const bandWidth = 16 + cor.routeIds.length * cor.laneGap;
      nodes.push(N('path', {
        d: pathFromPoints([cor.start, cor.end]), fill: 'none',
        stroke: '#f59e0b', 'stroke-opacity': 0.18, 'stroke-width': bandWidth,
        'stroke-linecap': 'round', 'data-corridor-id': cor.id,
      }));
      const mid = [(cor.start[0] + cor.end[0]) / 2, (cor.start[1] + cor.end[1]) / 2];
      const labelPos = add(mid, scaleVec(cor.normal, -(cor.routeIds.length * cor.laneGap / 2 + 26)));
      const label = `共享路段 ${Math.round(cor.length)} 单位 · ${cor.routeIds.length} 线共行`;
      const pillW = label.length * 12.2 + 20;
      nodes.push(N('rect', {
        x: Number((labelPos[0] - pillW / 2).toFixed(1)), y: Number((labelPos[1] - 12).toFixed(1)),
        width: Number(pillW.toFixed(1)), height: 24, rx: 12,
        fill: bg.base, 'fill-opacity': 0.92, stroke: bg.emphasis, 'stroke-width': 1.1,
      }));
      nodes.push(N('text', {
        x: labelPos[0], y: labelPos[1] + 0.5, 'font-size': 12.5, 'font-weight': 700,
        fill: bg.emphasis, 'text-anchor': 'middle', 'dominant-baseline': 'central', font,
      }, { text: label }));
    }
  }

  // 各路线：先统一算车道化显示路径
  const displayByRoute = {};
  for (const route of dataset.routes) {
    displayByRoute[route.id] = routeDisplayPoints(route, report.corridors);
  }

  // 路线本体（光晕 → 线 → 标记）
  for (const route of dataset.routes) {
    const style = report.styles[route.id];
    const pts = displayByRoute[route.id];
    const d = pathFromPoints(pts);
    const pattern = PATTERNS[style.pattern] ?? PATTERNS.solid;

    if (state.halos !== false) {
      nodes.push(N('path', {
        d, fill: 'none', stroke: bg.halo,
        'stroke-width': Number((style.width + 3.8).toFixed(2)),
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'data-route-id': route.id,
      }));
    }
    const lineAttrs = {
      d, fill: 'none', stroke: route.color,
      'stroke-width': style.width,
      'stroke-linecap': pattern.cap ?? 'round',
      'stroke-linejoin': 'round', 'data-route-id': route.id,
    };
    if (pattern.dash) lineAttrs['stroke-dasharray'] = pattern.dash;
    nodes.push(N('path', lineAttrs));

    if (style.marker && style.marker !== 'none') {
      for (const p of markerPositions(pts)) {
        const mk = markerNode(style.marker, p[0], p[1], route.color, bg.halo);
        if (mk) nodes.push(mk);
      }
    }
  }

  // 路线文字标签
  if (state.labels !== false) {
    for (const route of dataset.routes) {
      for (const lab of route.labels ?? []) {
        nodes.push(N('text', {
          x: lab.at[0], y: lab.at[1], 'font-size': lab.size ?? 15, 'font-weight': 700,
          fill: bg.ink, 'text-anchor': lab.anchor ?? 'start',
          'paint-order': 'stroke', stroke: bg.halo, 'stroke-width': 4,
          'stroke-linejoin': 'round', font,
        }, { text: lab.text }));
      }
    }
  }

  // 交点高亮环
  const findingByCrossing = new Map(
    report.findings.filter((f) => f.crossingId).map((f) => [f.crossingId, f.id]),
  );
  if (state.overlays !== false) {
    for (const cr of report.crossings) {
      const r = cr.position === 'inside' ? 14 : 7.5;
      nodes.push(N('circle', {
        cx: Number(cr.x.toFixed(2)), cy: Number(cr.y.toFixed(2)), r,
        fill: bg.base, 'fill-opacity': 0.85, stroke: bg.emphasis,
        'stroke-width': 1.7, 'stroke-dasharray': '3 3',
        'data-crossing-id': cr.id,
        ...(findingByCrossing.has(cr.id) ? { 'data-finding-id': findingByCrossing.get(cr.id) } : {}),
      }));
      nodes.push(N('circle', {
        cx: Number(cr.x.toFixed(2)), cy: Number(cr.y.toFixed(2)), r: 2.3, fill: bg.emphasis,
      }));
    }
  }

  // 定位高亮（从冲突清单点击）
  if (state.highlight && Number.isFinite(state.highlight.x)) {
    nodes.push(N('circle', {
      cx: state.highlight.x, cy: state.highlight.y, r: 17, fill: 'none',
      stroke: '#ffd400', 'stroke-width': 3, 'data-highlight': '1',
    }));
    nodes.push(N('circle', {
      cx: state.highlight.x, cy: state.highlight.y, r: 3.5, fill: '#ffd400',
      stroke: '#1c2b24', 'stroke-width': 1,
    }));
  }

  // 图例
  if (state.legend !== false) {
    nodes.push(buildLegend(dataset, state, report, bg));
  }

  // 页脚说明
  nodes.push(N('text', {
    x: 22, y: H - 14, 'font-size': 11.5, fill: bg.muted,
    'paint-order': 'stroke', stroke: bg.base, 'stroke-width': 3, font,
  }, { text: `route-lab 本地矢量样张 · ${dataset.meta.title} · 几何单位：${dataset.meta.unit}` }));

  return {
    width: W,
    height: H,
    filterId,
    filterValues,
    ariaLabel: `${dataset.meta.title}，${state.background === 'night' ? '夜里' : '白天'}背景，${sim}`,
    nodes,
  };
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderNode(node) {
  const attrs = Object.entries(node.attrs ?? {})
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}="${escapeXml(v)}"`)
    .join(' ');
  const childMarkup = (node.children ?? []).map(renderNode).join('');
  const textMarkup = node.text != null ? escapeXml(node.text) : '';
  if (childMarkup || textMarkup) {
    return `<${node.tag}${attrs ? ` ${attrs}` : ''}>${textMarkup}${childMarkup}</${node.tag}>`;
  }
  return `<${node.tag}${attrs ? ` ${attrs}` : ''} />`;
}

export function renderSheetInner(model) {
  let out = '<defs>';
  if (model.filterValues) {
    out += `<filter id="${model.filterId}" color-interpolation-filters="sRGB" x="-10%" y="-10%" width="120%" height="120%">`
      + `<feColorMatrix type="matrix" values="${model.filterValues}"/></filter>`;
  }
  out += '</defs>';
  if (model.filterId) out += `<g filter="url(#${model.filterId})">`;
  out += model.nodes.map(renderNode).join('');
  if (model.filterId) out += '</g>';
  return out;
}

export function serializeSheet(model) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<svg xmlns="${SVG_NS}" viewBox="0 0 ${model.width} ${model.height}" `
    + `width="${model.width}" height="${model.height}" role="img" aria-label="${escapeXml(model.ariaLabel ?? '路线样张')}">\n`
    + `${renderSheetInner(model)}\n</svg>\n`;
}

function nodeToElement(node) {
  const el = document.createElementNS(SVG_NS, node.tag);
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    if (value !== null && value !== undefined) el.setAttribute(key, String(value));
  }
  if (node.text != null) el.textContent = node.text;
  for (const child of node.children ?? []) el.appendChild(nodeToElement(child));
  return el;
}

export function createSheetElement(model) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${model.width} ${model.height}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.classList.add('route-sheet');

  const defs = document.createElementNS(SVG_NS, 'defs');
  if (model.filterValues) {
    const filter = document.createElementNS(SVG_NS, 'filter');
    filter.setAttribute('id', model.filterId);
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    const matrix = document.createElementNS(SVG_NS, 'feColorMatrix');
    matrix.setAttribute('type', 'matrix');
    matrix.setAttribute('values', model.filterValues);
    filter.appendChild(matrix);
    defs.appendChild(filter);
  }
  svg.appendChild(defs);

  const root = document.createElementNS(SVG_NS, 'g');
  if (model.filterId) root.setAttribute('filter', `url(#${model.filterId})`);
  for (const node of model.nodes) root.appendChild(nodeToElement(node));
  svg.appendChild(root);
  return svg;
}

// 合成 2×2 对照页：panels = [{ model, caption, x, y, w, h }]
export function serializeComparisonSheet({ title, subtitle, panels, layout = COMPARISON_LAYOUT }) {
  const font = FONT_STACK;
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(`<svg xmlns="${SVG_NS}" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="img" aria-label="${escapeXml(title)}">`);
  out.push(`<rect width="${layout.width}" height="${layout.height}" fill="#f3f6f2"/>`);
  out.push(`<text x="40" y="${layout.titleY}" font-size="27" font-weight="700" fill="#1c2b24" font-family="${font}">${escapeXml(title)}</text>`);
  if (subtitle) {
    out.push(`<text x="40" y="${layout.subtitleY}" font-size="14.5" fill="#54635a" font-family="${font}">${escapeXml(subtitle)}</text>`);
  }
  panels.forEach((panel) => {
    out.push(`<text x="${panel.x}" y="${panel.y - 14}" font-size="17" font-weight="700" fill="#1c2b24" font-family="${font}">${escapeXml(panel.caption)}</text>`);
    out.push(`<svg x="${panel.x}" y="${panel.y}" width="${panel.w}" height="${panel.h}" viewBox="0 0 ${panel.model.width} ${panel.model.height}" preserveAspectRatio="xMidYMid meet">`);
    out.push(renderSheetInner(panel.model));
    out.push('</svg>');
  });
  out.push(`<text x="40" y="${layout.footerY}" font-size="12.5" fill="#66766c" font-family="${font}">由 route-lab 本地生成：四个面板使用同一几何、同一线形/标记方案与同一图例；色觉面板采用 Machado 2009 模拟矩阵；受保护颜色未被自动修改。</text>`);
  out.push('</svg>');
  return out.join('\n');
}

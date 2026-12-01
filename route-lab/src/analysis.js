// 路线方案分析引擎：
//  - 区分共享路段（沿一段距离共行）与一点相交（cross/touch）
//  - 检测极近平行线、校验允许线形/标记组合
//  - 在多种色觉模拟与昼/夜背景下评估颜色可区分性与对比度
//  - 生成带状态的冲突清单；受保护颜色只评估、绝不自动修改
// 纯函数，浏览器与 CLI/测试共用。

import {
  findSharedRuns, findPointEvents, pairMinimumDistance,
  closeStretchLength, distance, pointSegmentInfo,
} from './geometry.js';
import { buildCorridors } from './layout.js';
import {
  SIM_MODES, simulatedDeltaE, contrastRatio, SIM_LABEL,
} from './cvd.js';
import {
  resolveDatasetStyles, comboKey, isComboAllowed,
} from './styles.js';

export const THRESHOLDS = Object.freeze({
  sharedMinLength: 20,   // 短于该长度的共线重叠按端点/交点处理
  closeGap: 9,           // 中线间距小于该值视为极近线（设计单位）
  crossingDedup: 2.5,    // 同一拓扑交点的多重事件去重半径
  corridorAttach: 9,     // 交点吸附到走廊的距离
  cvdDeltaE: 12,         // 模拟色 Lab ΔE 低于此值视为颜色难分
  contrastMin: 3,        // 图形要素 WCAG 对比度下限
  zoomPxPass: 6,         // 缩放检查中近线净距的屏幕像素下限
});

const SEVERITY_RANK = { blocker: 0, major: 1, minor: 2, info: 3 };
const STATUS_RANK = { open: 0, mitigated: 1, accepted: 2 };

function clusterCrossings(events, tol) {
  const clusters = [];
  for (const ev of events) {
    let cluster = null;
    for (const c of clusters) {
      if (Math.hypot(ev.x - c.x, ev.y - c.y) <= tol) {
        cluster = c;
        break;
      }
    }
    if (!cluster) {
      clusters.push({ x: ev.x, y: ev.y, events: [ev], routeIds: new Set(), kinds: new Set() });
    } else {
      cluster.events.push(ev);
      // 用事件均值稳定位置
      cluster.x = cluster.events.reduce((s, e) => s + e.x, 0) / cluster.events.length;
      cluster.y = cluster.events.reduce((s, e) => s + e.y, 0) / cluster.events.length;
    }
  }
  for (const c of clusters) {
    for (const e of c.events) {
      c.routeIds.add(e.aId);
      c.routeIds.add(e.bId);
      c.kinds.add(e.kind);
    }
    c.routeIds = [...c.routeIds];
    c.kind = c.kinds.has('cross') ? 'cross' : 'touch';
    delete c.events;
  }
  return clusters;
}

function attachCrossingCorridor(crossing, corridors) {
  for (const c of corridors) {
    const atStart = distance([crossing.x, crossing.y], c.start) <= THRESHOLDS.corridorAttach;
    const atEnd = distance([crossing.x, crossing.y], c.end) <= THRESHOLDS.corridorAttach;
    const info = pointSegmentInfo([crossing.x, crossing.y], c.start, c.end);
    const onAxis = info.distance <= THRESHOLDS.corridorAttach && info.t > 0 && info.t < 1;
    if (atStart || atEnd || onAxis) {
      return {
        corridorId: c.id,
        position: atStart ? 'start' : atEnd ? 'end' : 'inside',
      };
    }
  }
  return { corridorId: null, position: null };
}

// 事件点是否落在某条共享 run 的内部（非端点）——用于滤除共线折线冗余顶点造成的假交点。
function eventInsideSharedRun(ev, runs) {
  const p = [ev.x, ev.y];
  return runs.some((run) => {
    const info = pointSegmentInfo(p, run.start, run.end);
    return info.distance <= THRESHOLDS.crossingDedup && info.t > 0.03 && info.t < 0.97;
  });
}

function pairAnchor(aId, bId, corridors, crossings, closePairs) {
  const cor = corridors.find((c) => c.routeIds.includes(aId) && c.routeIds.includes(bId));
  if (cor) return { x: (cor.start[0] + cor.end[0]) / 2, y: (cor.start[1] + cor.end[1]) / 2 };
  const cr = crossings.find((x) => x.routeIds.includes(aId) && x.routeIds.includes(bId));
  if (cr) return { x: cr.x, y: cr.y };
  const cp = closePairs.find((p) => p.aId === aId && p.bId === bId || p.aId === bId && p.bId === aId);
  if (cp) return { x: (cp.pa[0] + cp.pb[0]) / 2, y: (cp.pa[1] + cp.pb[1]) / 2 };
  return null;
}

export function analyze(dataset, state = {}) {
  const t = { ...THRESHOLDS, ...(state.thresholds ?? {}) };
  const backgrounds = dataset.backgrounds;
  const routes = dataset.routes;
  const routeById = Object.fromEntries(routes.map((r) => [r.id, r]));
  const names = (ids) => ids.map((id) => routeById[id]?.name ?? id).join('、');

  const styles = resolveDatasetStyles(dataset, state.styles ?? {});

  // ---- 1. 两两几何分析 ----
  const runs = [];
  const rawEvents = [];
  const closePairs = [];
  const pairMeta = new Map(); // pairKey -> { anchor, interaction }

  const pairKey = (a, b) => [a, b].sort().join('|');

  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const A = routes[i];
      const B = routes[j];
      const key = pairKey(A.id, B.id);
      const pairRuns = findSharedRuns(A, B, { minLength: t.sharedMinLength });
      pairRuns.forEach((r) => runs.push(r));
      // 共享段内部的顶点相接（两条共线折线的冗余顶点）不是独立交点；
      // 仅保留 run 端点处的汇合/分流事件，以及与第三方路线的交点（属于其他路线对）。
      const pairEvents = findPointEvents(A, B).filter((ev) => !eventInsideSharedRun(ev, pairRuns));
      rawEvents.push(...pairEvents);

      const min = pairMinimumDistance(A, B);
      let close = null;
      if (min.distance > 0.001 && min.distance < t.closeGap) {
        close = {
          id: `CLOSE-${A.id}-${B.id}`,
          aId: A.id, bId: B.id,
          distance: Number(min.distance.toFixed(2)),
          pa: min.pa ? min.pa.map((v) => Number(v.toFixed(2))) : null,
          pb: min.pb ? min.pb.map((v) => Number(v.toFixed(2))) : null,
          closeLength: Math.round(closeStretchLength(A, B, t.closeGap)),
        };
        closePairs.push(close);
      }
      pairMeta.set(key, { hasRun: pairRuns.length > 0, hasCrossing: false, close, minDistance: min.distance });
    }
  }

  const corridors = buildCorridors(runs, routes);

  // ---- 2. 交点去重与走廊吸附 ----
  const crossings = clusterCrossings(rawEvents, t.crossingDedup);
  crossings.forEach((c, idx) => {
    c.id = `X-${String(idx + 1).padStart(2, '0')}`;
    const attach = attachCrossingCorridor(c, corridors);
    c.corridorId = attach.corridorId;
    c.position = attach.position;
    for (const id of c.routeIds) {
      for (const other of c.routeIds) {
        if (id < other) {
          const meta = pairMeta.get(pairKey(id, other));
          if (meta) meta.hasCrossing = true;
        }
      }
    }
  });

  // ---- 3. 色觉模拟与对比度审计 ----
  const cvdModes = SIM_MODES.filter((m) => m.id !== 'normal').map((m) => m.id);
  const pairCvd = new Map(); // pairKey -> { worst:{mode,deltaE}, below:[...] }
  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const A = routes[i];
      const B = routes[j];
      const key = pairKey(A.id, B.id);
      const perMode = cvdModes.map((mode) => ({
        mode,
        label: SIM_LABEL[mode],
        deltaE: Number(simulatedDeltaE(A.color, B.color, mode).toFixed(1)),
      }));
      const worst = [...perMode].sort((a, b) => a.deltaE - b.deltaE)[0];
      pairCvd.set(key, {
        perMode,
        worst,
        below: perMode.filter((m) => m.deltaE < t.cvdDeltaE),
      });
    }
  }

  const routeAudit = routes.map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    protectedColor: r.protectedColor !== false,
    style: styles[r.id],
    allowedCombos: Array.isArray(r.allowedCombos) ? r.allowedCombos : null,
    contrast: {
      day: Number(contrastRatio(r.color, backgrounds.day.base).toFixed(2)),
      night: Number(contrastRatio(r.color, backgrounds.night.base).toFixed(2)),
    },
  }));

  // ---- 4. 缩放可辨识性检查（屏幕像素净距） ----
  const vbW = dataset.meta.viewBox[2];
  const refCss = dataset.meta.cssReferenceWidth ?? 1000;
  const zoomLevels = [0.5, 0.75, 1, 2, 3, 4, 5];
  const zoomChecks = closePairs.map((cp) => {
    const zs = zoomLevels.map((z) => {
      const pxPerUnit = (refCss * z) / vbW;
      const gapPx = cp.distance * pxPerUnit;
      return { zoom: z, gapPx: Number(gapPx.toFixed(1)), pass: gapPx >= t.zoomPxPass };
    });
    return {
      closeId: cp.id,
      pair: [cp.aId, cp.bId],
      distanceUnits: cp.distance,
      referenceCssWidth: refCss,
      levels: zs,
      firstPassZoom: zs.find((z) => z.pass)?.zoom ?? null,
    };
  });

  // ---- 5. 生成冲突/问题清单 ----
  const findings = [];
  let seq = 0;
  const add = (f) => {
    seq += 1;
    findings.push({
      id: `F-${String(seq).padStart(3, '0')}`,
      status: 'open',
      ...f,
    });
  };

  // 5.1 共享走廊
  for (const cor of corridors) {
    const styleKeys = cor.routeIds.map((id) => comboKey(styles[id]));
    const sameStyle = new Set(styleKeys).size === 1;
    const lanesOn = state.lanes !== false;
    const styleText = cor.routeIds.map((id) => `${routeById[id].name}[${styles[id].comboId ?? styles[id].pattern + '/' + styles[id].marker}]`).join('，');

    if (!lanesOn) {
      add({
        kind: 'corridor-no-lanes', severity: 'blocker', requirement: 'REQ-2',
        title: `共享路段未做车道分离（${cor.length.toFixed(0)} 单位）`,
        routeIds: cor.routeIds, corridorId: cor.id,
        location: { x: (cor.start[0] + cor.end[0]) / 2, y: (cor.start[1] + cor.end[1]) / 2 },
        detail: `共行段参与路线：${names(cor.routeIds)}。当前关闭了车道分离，多条线在同一几何上叠印，沿距离无法稳定归属。`,
        recommendation: '打开“共享车道分离”，各路线将在共行段按固定横向车道错开，并在分流/汇合处平滑过渡。',
        autoFixable: true, fixAction: 'enable-lanes',
      });
    }
    if (sameStyle) {
      add({
        kind: 'corridor-same-style', severity: 'major', requirement: 'REQ-2/REQ-1',
        title: `共享走廊中路线线形+标记完全相同（${cor.length.toFixed(0)} 单位）`,
        routeIds: cor.routeIds, corridorId: cor.id,
        location: { x: (cor.start[0] + cor.end[0]) / 2, y: (cor.start[1] + cor.end[1]) / 2 },
        detail: `当前样式：${styleText}。即使颜色不同，色觉模拟或缩放后仍可能无法沿共享段区分归属。`,
        recommendation: '从各路线“允许的线形×标记组合”中分配互不相同的搭配；可点击“应用推荐线形”，不会修改任何受保护颜色。',
        autoFixable: true, fixAction: 'recommend-styles',
      });
    }
    if (lanesOn && !sameStyle) {
      add({
        kind: 'shared-corridor', severity: 'info', status: 'mitigated', requirement: 'REQ-2',
        title: `共享路段已可沿线归属（${cor.length.toFixed(0)} 单位，${cor.routeIds.length} 线）`,
        routeIds: cor.routeIds, corridorId: cor.id,
        location: { x: (cor.start[0] + cor.end[0]) / 2, y: (cor.start[1] + cor.end[1]) / 2 },
        detail: `已启用车道分离（车道间距 ${cor.laneGap} 单位）且线形/标记互不相同：${styleText}。`,
        recommendation: '在昼/夜与各色觉模拟下对照该走廊；如颜色模拟仍接近，依赖线形与车道位置归属。',
        autoFixable: false,
      });
    }
  }

  // 5.2 点相交（走廊端点/内部吸附的交点单独标注）
  for (const cr of crossings) {
    const styleKeys = cr.routeIds.map((id) => comboKey(styles[id]));
    const allSame = new Set(styleKeys).size === 1;
    const isCorridorEnd = cr.position === 'start' || cr.position === 'end';

    if (isCorridorEnd) {
      add({
        kind: 'junction', severity: 'info', status: 'mitigated', requirement: 'REQ-2',
        title: `共享段${cr.position === 'start' ? '汇合' : '分流'}点（${cr.x.toFixed(0)}, ${cr.y.toFixed(0)}）`,
        routeIds: cr.routeIds, crossingId: cr.id, corridorId: cr.corridorId,
        location: { x: cr.x, y: cr.y },
        detail: `拓扑上是共享走廊的端点，归属由走廊车道与线形保证；几何上不是独立交叉。`,
        recommendation: '检查分流后各线首段的线形与标记是否清晰。',
        autoFixable: false,
      });
      continue;
    }

    if (allSame) {
      add({
        kind: 'crossing-same-style', severity: 'blocker', requirement: 'REQ-1/REQ-3',
        title: `交点处路线线形/标记相同（${cr.x.toFixed(0)}, ${cr.y.toFixed(0)}）`,
        routeIds: cr.routeIds, crossingId: cr.id, corridorId: cr.corridorId,
        location: { x: cr.x, y: cr.y },
        detail: `相交路线：${names(cr.routeIds)}；当前全部使用 ${styles[cr.routeIds[0]].comboId ?? comboKey(styles[cr.routeIds[0]])}。交叉点处叠印会丢失归属。`,
        recommendation: '为相交路线分配不同的允许组合，或启用交点高亮环；受保护颜色保持不变。',
        autoFixable: true, fixAction: 'recommend-styles',
      });
    } else {
      add({
        kind: 'point-crossing', severity: 'info', status: 'mitigated', requirement: 'REQ-1/REQ-3',
        title: `一点相交：${names(cr.routeIds)}（${cr.x.toFixed(0)}, ${cr.y.toFixed(0)}）`,
        routeIds: cr.routeIds, crossingId: cr.id, corridorId: cr.corridorId,
        location: { x: cr.x, y: cr.y },
        detail: `仅在单点相交、无共享长度；线形/标记组合已区分。${cr.corridorId ? '该交点位于共享走廊内部，车道化后各线在走廊两侧通过。' : ''}`,
        recommendation: '切换背景与色觉模拟对照同一交点。',
        autoFixable: false,
      });
    }
  }

  // 5.3 极近线（几何约束，保留为问题，不自动移动几何）
  for (const cp of closePairs) {
    const pairIds = [cp.aId, cp.bId];
    const sameStyle = comboKey(styles[cp.aId]) === comboKey(styles[cp.bId]);
    const zc = zoomChecks.find((z) => z.closeId === cp.id);
    add({
      kind: 'close-lines', severity: 'major', status: 'open', requirement: 'REQ-5',
      title: `两条极相近线净距仅 ${cp.distance} 单位（阈值 ${t.closeGap}）`,
      routeIds: pairIds, closeId: cp.id,
      location: { x: (cp.pa[0] + cp.pb[0]) / 2, y: (cp.pa[1] + cp.pb[1]) / 2 },
      detail: `平行/贴近段长度约 ${cp.closeLength} 单位；参考宽度下 100% 缩放净距约 ${zc.levels.find((l) => l.zoom === 1)?.gapPx ?? '?'} px，${zc.firstPassZoom ? `约 ${zc.firstPassZoom}× 时达到 ${t.zoomPxPass}px 可读阈值` : '即使 5× 仍不足'}。${sameStyle ? '且两线当前线形/标记相同，风险叠加。' : '线形/标记已区分。'}`,
      recommendation: '几何与受保护颜色均不自动改动：请用缩放检查在 200%–400% 下核验，保持不同线形/标记与光晕，必要时追加路线名称标签或向制图方提出几何微调。',
      autoFixable: false,
      zoomCheck: zc,
    });
  }

  // 5.4 颜色模拟碰撞（受保护颜色，保留为开放问题）
  const interactedPairs = new Set();
  for (const c of corridors) {
    for (const a of c.routeIds) for (const b of c.routeIds) if (a < b) interactedPairs.add(pairKey(a, b));
  }
  for (const cr of crossings) {
    for (let i = 0; i < cr.routeIds.length; i += 1) {
      for (let j = i + 1; j < cr.routeIds.length; j += 1) {
        interactedPairs.add(pairKey(cr.routeIds[i], cr.routeIds[j]));
      }
    }
  }
  for (const cp of closePairs) interactedPairs.add(pairKey(cp.aId, cp.bId));

  for (const key of interactedPairs) {
    const cvd = pairCvd.get(key);
    if (!cvd || cvd.below.length === 0) continue;
    const [aId, bId] = key.split('|');
    const anchor = pairAnchor(aId, bId, corridors, crossings, closePairs);
    add({
      kind: 'cvd-collision', severity: 'major', status: 'open', requirement: 'REQ-3/REQ-4',
      title: `受保护颜色在色觉模拟下偏近：${routeById[aId].name} / ${routeById[bId].name}`,
      routeIds: [aId, bId],
      location: anchor,
      detail: cvd.below.map((m) => `${m.label} 下 ΔE=${m.deltaE}（阈值 ${t.cvdDeltaE}）`).join('；') + '。颜色为既定受保护色，生成器不会自动改色。',
      recommendation: '保留颜色，依靠互不相同的线形、标记形状、共享车道偏移与文字标签建立归属；若业务允许，由颜色负责人人工评估替换色或增加图标编码。',
      autoFixable: false,
      cvd: cvd.perMode,
    });
  }

  // 5.5 允许组合合规
  for (const r of routes) {
    const s = styles[r.id];
    if (s.comboId && !isComboAllowed(r, s.comboId)) {
      add({
        kind: 'style-not-allowed', severity: 'blocker', status: 'open', requirement: 'REQ-1',
        title: `${r.name} 使用了不在允许清单内的组合 ${s.comboId}`,
        routeIds: [r.id],
        location: null,
        detail: `允许组合：${(r.allowedCombos ?? []).join('、') || '目录全部组合'}；当前：${s.comboId}。`,
        recommendation: '在该路线的允许组合中重新选择线形/标记。',
        autoFixable: false,
      });
    }
  }

  // 5.6 昼/夜背景对比度
  for (const r of routes) {
    for (const bgId of ['day', 'night']) {
      const ratio = contrastRatio(r.color, backgrounds[bgId].base);
      if (ratio >= t.contrastMin) continue;
      const haloOn = state.halos !== false;
      add({
        kind: 'low-contrast',
        severity: 'minor',
        status: haloOn ? 'mitigated' : 'open',
        requirement: 'REQ-3',
        title: `${r.name} 对${backgrounds[bgId].name}背景对比度 ${ratio.toFixed(2)} < ${t.contrastMin}`,
        routeIds: [r.id],
        location: null,
        detail: `原色 ${r.color} 与 ${backgrounds[bgId].base} 的 WCAG 对比度为 ${ratio.toFixed(2)}。${haloOn ? '当前已启用背景色光晕描边，可恢复边界分离。' : '当前未启用光晕。'}`,
        recommendation: '启用背景色光晕（不改变路线颜色）；或由颜色负责人调整受保护色。',
        autoFixable: !haloOn, fixAction: 'enable-halos',
        background: bgId,
      });
    }
  }

  findings.sort((a, b) =>
    (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
    (STATUS_RANK[a.status] - STATUS_RANK[b.status]) ||
    a.id.localeCompare(b.id));

  const summary = {
    total: findings.length,
    open: findings.filter((f) => f.status === 'open').length,
    mitigated: findings.filter((f) => f.status === 'mitigated').length,
    blockers: findings.filter((f) => f.severity === 'blocker' && f.status === 'open').length,
    majors: findings.filter((f) => f.severity === 'major' && f.status === 'open').length,
    corridors: corridors.length,
    crossings: crossings.length,
    closePairs: closePairs.length,
  };

  return {
    thresholds: t,
    styles,
    corridors,
    crossings,
    closePairs,
    zoomChecks,
    routeAudit,
    pairCvd: Object.fromEntries(pairCvd),
    findings,
    summary,
  };
}

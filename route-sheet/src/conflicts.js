// Conflict analysis and plan assembly.
//
// Evaluation order matters: geometry decides *how* routes interact (shared
// corridor, point crossing, near-parallel), then every color/vision condition
// is evaluated on the same geometry before the style solver changes anything.
// Established colors are never changed; unresolvable intersections stay in
// the issue list instead of being silently "fixed".

import { analyzeNetwork } from './geometry.js';
import { contrastRatio, deltaE2000 } from './color.js';
import { simulateRgb } from './vision.js';
import { solveStyles, stylesSeparate } from './styles.js';

let issueCounter;

function makeIssue(copy) {
  const id = `ISSUE-${String(issueCounter).padStart(3, '0')}`;
  issueCounter += 1;
  return { id, status: 'open', autoFixed: false, ...copy };
}

function pairLabel(project, routeIds) {
  return routeIds
    .map((id) => {
      const route = project.routes.find((candidate) => candidate.id === id);
      return route ? `${route.label}(${route.id})` : id;
    })
    .join(' / ');
}

function allRoutePairs(routes) {
  const pairs = [];
  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) pairs.push([routes[i].id, routes[j].id]);
  }
  return pairs;
}

export function buildPlan(project) {
  issueCounter = 1;
  const network = analyzeNetwork(project.routes, project.tolerances.sharedPoint);
  const issues = [];
  const styleMap = new Map(project.routes.map((route) => [route.id, { ...route.style }]));

  const pairKinds = new Map(); // "a||b" -> 'shared' | 'point' | 'near' | null
  const keyOf = (routeIds) => [...routeIds].sort().join('||');
  for (const corridor of network.corridors) {
    for (let i = 0; i < corridor.routeIds.length; i += 1) {
      for (let j = i + 1; j < corridor.routeIds.length; j += 1) {
        pairKinds.set(keyOf([corridor.routeIds[i], corridor.routeIds[j]]), 'shared');
      }
    }
  }
  for (const hit of network.pointIntersections) {
    pairKinds.set(keyOf(hit.routeIds), pairKinds.get(keyOf(hit.routeIds)) ?? 'point');
  }
  for (const near of network.nearPairs) {
    pairKinds.set(keyOf(near.routeIds), pairKinds.get(keyOf(near.routeIds)) ?? 'near');
  }

  evaluateColorAndContrast(project, network, issues, pairKinds, keyOf, makeIssue);
  evaluateStyleConflicts(project, network, issues, pairKinds, keyOf, makeIssue, styleMap);
  evaluateZoomGaps(project, network, issues, pairLabel, makeIssue);

  return {
    project,
    network,
    styleMap,
    issues,
    stats: summarize(issues),
  };
}

function evaluateColorAndContrast(project, network, issues, pairKinds, keyOf, issue) {
  const { routes, themes, visionModes, thresholds } = project;
  for (const [themeName, theme] of Object.entries(themes)) {
    // Contrast of every route against its panel background, per vision mode.
    for (const route of routes) {
      for (const mode of visionModes) {
        const routeSim = simulateRgb(route.color, mode);
        const bgSim = simulateRgb(theme.background, mode);
        const ratio = contrastRatio(routeSim, bgSim);
        if (ratio < thresholds.contrast) {
          issues.push(issue({
            code: 'low-contrast',
            severity: 'error',
            theme: themeName,
            visionMode: mode,
            routeIds: [route.id],
            location: null,
            message: `${route.label}(${route.id}) 在${theme.label}/${visionLabel(mode)}下对比度 ${ratio.toFixed(2)}:1，低于 ${thresholds.contrast}:1`,
            suggestion: route.protected
              ? '该路线颜色受保护，需人工确认背景调整或例外豁免，工具不会自动改色。'
              : '建议提高颜色明度差，或经人工确认后更新既定颜色。',
            protectedColor: route.protected,
          }));
        }
      }
    }

    // Pairwise color collapse under every vision mode.
    for (const [a, b] of allRoutePairs(routes)) {
      const kind = pairKinds.get(keyOf([a, b]));
      if (!kind) continue;
      const routeA = routes.find((route) => route.id === a);
      const routeB = routes.find((route) => route.id === b);
      for (const mode of visionModes) {
        const delta = deltaE2000(simulateRgb(routeA.color, mode), simulateRgb(routeB.color, mode));
        if (delta < thresholds.deltaE) {
          const location = conflictLocation(network, [a, b]);
          issues.push(issue({
            code: 'color-collapse',
            severity: 'warning',
            theme: themeName,
            visionMode: mode,
            routeIds: [a, b],
            kind,
            location,
            message: `${pairLabel(project, [a, b])} 在${theme.label}/${visionLabel(mode)}下色差 ΔE000=${delta.toFixed(1)}（阈值 ${thresholds.deltaE}），仅靠颜色无法区分`,
            suggestion: kind === 'shared'
              ? '共享路段必须以不同线形区分；标记作为第二冗余通道。'
              : '交叉点需以不同线形或不同标记区分。',
            protectedColor: routeA.protected || routeB.protected,
          }));
        }
      }
    }
  }
}

function evaluateStyleConflicts(project, network, issues, pairKinds, keyOf, issue, styleMap) {
  const constraints = [];
  const pushConstraint = (routeIds, kind, location) => {
    const key = keyOf(routeIds);
    if (!constraints.some((candidate) => keyOf(candidate.routeIds) === key && candidate.kind === kind)) {
      constraints.push({ routeIds: [...routeIds].sort(), kind, location });
    }
  };

  for (const corridor of network.corridors) {
    for (let i = 0; i < corridor.routeIds.length; i += 1) {
      for (let j = i + 1; j < corridor.routeIds.length; j += 1) {
        pushConstraint([corridor.routeIds[i], corridor.routeIds[j]], 'shared', {
          type: 'corridor',
          corridorId: corridor.id,
          length: corridor.length,
        });
      }
    }
  }
  for (const hit of network.pointIntersections) {
    for (let i = 0; i < hit.routeIds.length; i += 1) {
      for (let j = i + 1; j < hit.routeIds.length; j += 1) {
        pushConstraint([hit.routeIds[i], hit.routeIds[j]], 'point', {
          type: 'point',
          point: hit.point,
        });
      }
    }
  }
  for (const near of network.nearPairs) {
    if (near.distance <= project.tolerances.nearGap) {
      pushConstraint(near.routeIds, 'near', {
        type: 'near',
        point: near.a,
        gap: near.distance,
      });
    }
  }

  const failing = constraints.filter(
    (constraint) => !stylesSeparate(styleMap.get(constraint.routeIds[0]), styleMap.get(constraint.routeIds[1]), constraint.kind),
  );
  if (failing.length === 0) return;

  const result = solveStyles(project.routes, project.allowed, constraints, styleMap);
  for (const constraint of failing) {
    const record = issue({
      code: 'style-conflict',
      severity: 'error',
      theme: 'both',
      visionMode: 'all',
      routeIds: constraint.routeIds,
      kind: constraint.kind,
      location: constraint.location,
      message: `${kindLabel(constraint.kind)} ${pairLabel(project, constraint.routeIds)} 当前线形/标记组合相同，缺少颜色之外的区分通道`,
      suggestion: '',
      protectedColor: constraint.routeIds.some((id) => project.routes.find((r) => r.id === id).protected),
    });
    if (result.solved) {
      record.status = 'resolved';
      record.autoFixed = true;
      record.suggestion = '已在允许组合内给出建议线形（受保护颜色未改动）。';
    } else {
      record.suggestion = '允许组合不足或相关路线样式被锁定；保留为问题，需人工扩展线形/标记清单。';
    }
    issues.push(record);
  }

  if (result.solved) {
    for (const change of result.changes) {
      styleMap.set(change.routeId, { ...change.to });
    }
  }
}

function evaluateZoomGaps(project, network, issues, label, issue) {
  const { tolerances, minZoomScale } = project;
  const minimumGap = tolerances.minScreenGap / minZoomScale;

  for (const corridor of network.corridors) {
    const screenGap = tolerances.laneSpacing * minZoomScale;
    if (screenGap < tolerances.minScreenGap) {
      issues.push(issue({
        code: 'zoom-merge',
        severity: 'warning',
        theme: 'both',
        visionMode: 'all',
        routeIds: [...corridor.routeIds],
        kind: 'shared',
        location: { type: 'corridor', corridorId: corridor.id, length: corridor.length },
        message: `共享走廊 #${corridor.id}（${corridor.routeIds.map((id) => label(project, [id])).join('、')}）在 ${Math.round(minZoomScale * 100)}% 缩放下车道间距仅 ${screenGap.toFixed(1)}px，低于 ${tolerances.minScreenGap}px`,
        suggestion: '需要更大的车道间距、更粗的描边或在缩览图中改为并列示意。',
        protectedColor: corridor.routeIds.some((id) => project.routes.find((r) => r.id === id).protected),
      }));
    }
  }

  for (const near of network.nearPairs) {
    if (near.distance > tolerances.nearGap) continue;
    const screenGap = near.distance * minZoomScale;
    if (screenGap < tolerances.minScreenGap) {
      issues.push(issue({
        code: 'zoom-merge',
        severity: 'warning',
        theme: 'both',
        visionMode: 'all',
        routeIds: [...near.routeIds],
        kind: 'near',
        location: { type: 'near', point: near.a, gap: near.distance },
        message: `相近路线 ${label(project, near.routeIds)} 几何间距 ${near.distance.toFixed(1)} 单位，在 ${Math.round(minZoomScale * 100)}% 缩放下屏幕间距 ${screenGap.toFixed(1)}px，会发生视觉合并`,
        suggestion: '拉大几何间距，或为两线分配明显不同的线形。',
        protectedColor: near.routeIds.some((id) => project.routes.find((r) => r.id === id).protected),
      }));
    }
  }
}

function conflictLocation(network, routeIds) {
  const corridor = network.corridors.find((candidate) => routeIds.every((id) => candidate.routeIds.includes(id)));
  if (corridor) return { type: 'corridor', corridorId: corridor.id, length: corridor.length };
  const hit = network.pointIntersections.find(
    (candidate) => candidate.routeIds.includes(routeIds[0]) && candidate.routeIds.includes(routeIds[1]),
  );
  if (hit) return { type: 'point', point: hit.point };
  return null;
}

function visionLabel(mode) {
  const labels = {
    normal: '正常色觉',
    protanopia: '红色盲',
    deuteranopia: '绿色盲',
    tritanopia: '蓝色盲',
    achromatopsia: '全色盲',
  };
  return labels[mode] ?? mode;
}

function kindLabel(kind) {
  const labels = { shared: '共享路段', point: '点交叉', near: '相近并行' };
  return labels[kind] ?? kind;
}

function summarize(issues) {
  const stats = { total: issues.length, open: 0, resolved: 0, error: 0, warning: 0, byCode: {} };
  for (const item of issues) {
    stats[item.status] += 1;
    stats[item.severity] += 1;
    stats.byCode[item.code] = (stats.byCode[item.code] ?? 0) + 1;
  }
  return stats;
}

export { visionLabel };

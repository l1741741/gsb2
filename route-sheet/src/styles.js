// Line dash and marker registry, allowed-combination validation and the
// style solver. Colors are never modified here: a protected (or any established)
// route color stays untouched, and distinguishability is recovered through
// redundant line/marker encoding within the allowed combination list.

export const DASH_PATTERNS = Object.freeze({
  solid: { id: 'solid', label: '实线', dash: null },
  dashed: { id: 'dashed', label: '虚线', dash: [14, 9] },
  dotted: { id: 'dotted', label: '点线', dash: [2, 8] },
  dashDot: { id: 'dashDot', label: '点划线', dash: [14, 8, 3, 8] },
  longDash: { id: 'longDash', label: '长虚线', dash: [24, 11] },
});

export const MARKERS = Object.freeze({
  none: { id: 'none', label: '无' },
  circle: { id: 'circle', label: '圆形' },
  square: { id: 'square', label: '方块' },
  triangle: { id: 'triangle', label: '三角' },
  diamond: { id: 'diamond', label: '菱形' },
  star: { id: 'star', label: '星形' },
});

export function defaultCombos(dashes, markers) {
  const combos = [];
  for (const dash of dashes) {
    for (const marker of markers) combos.push({ dash, marker });
  }
  return combos;
}

export function comboKey(combo) {
  return `${combo.dash}+${combo.marker}`;
}

export function normalizeAllowed(projectData) {
  const dashes = projectData.allowedDashes ?? Object.keys(DASH_PATTERNS);
  const markers = projectData.allowedMarkers ?? Object.keys(MARKERS);
  for (const dash of dashes) {
    if (!DASH_PATTERNS[dash]) throw new RangeError(`未知线形 "${dash}"`);
  }
  for (const marker of markers) {
    if (!MARKERS[marker]) throw new RangeError(`未知标记 "${marker}"`);
  }
  const combos = projectData.allowedCombos
    ? projectData.allowedCombos.map((combo) => ({ dash: combo.dash, marker: combo.marker }))
    : defaultCombos(dashes, markers);
  for (const combo of combos) {
    if (!dashes.includes(combo.dash)) throw new RangeError(`组合使用了未允许的线形 "${combo.dash}"`);
    if (!markers.includes(combo.marker)) throw new RangeError(`组合使用了未允许的标记 "${combo.marker}"`);
  }
  return { dashes, markers, combos };
}

export function normalizeRouteStyle(route, allowed) {
  const style = route.style ?? {};
  const normalized = {
    dash: style.dash ?? allowed.combos[0].dash,
    marker: style.marker ?? 'none',
  };
  const valid = allowed.combos.some(
    (combo) => combo.dash === normalized.dash && combo.marker === normalized.marker,
  );
  if (!valid) {
    throw new RangeError(
      `路线 ${route.id} 的线形组合 ${comboKey(normalized)} 不在允许清单内`,
    );
  }
  return normalized;
}

// Style separation rule shared by the evaluator and the solver.
// Shared corridors require a different dash, because parallel lanes can hide
// marker-only distinctions; point crossings and near-parallel runs accept any
// differing channel (dash, or two different non-"none" markers).
export function stylesSeparate(styleA, styleB, kind) {
  if (styleA.dash !== styleB.dash) return true;
  return styleA.marker !== styleB.marker
    && styleA.marker !== 'none'
    && styleB.marker !== 'none';
}

// Backtracking solver. Variables are routes allowed to change style. The
// current assignment is always tried first so unchanged routes stay stable.
// Locked routes keep their assignment and act as fixed constraints.
export function solveStyles(routes, allowed, constraints, current, options = {}) {
  const maxIterations = options.maxIterations ?? 20000;
  const involved = new Set();
  for (const constraint of constraints) constraint.routeIds.forEach((id) => involved.add(id));
  const variables = routes.filter((route) => involved.has(route.id) && route.styleLocked !== true);
  const lockedIds = new Set(
    routes.filter((route) => involved.has(route.id) && route.styleLocked === true).map((route) => route.id),
  );

  const assignment = new Map(routes.map((route) => [route.id, { ...current.get(route.id) }]));
  let iterations = 0;

  const constraintOk = (constraint) => {
    const [a, b] = constraint.routeIds;
    return stylesSeparate(assignment.get(a), assignment.get(b), constraint.kind);
  };

  // Constraints whose other party is already fixed (an earlier variable or a
  // locked route) can be checked immediately during search.
  const constraintsTouching = (routeId) => constraints.filter((constraint) => constraint.routeIds.includes(routeId));
  const partyAssigned = (constraint, selfId) => {
    const otherId = constraint.routeIds.find((id) => id !== selfId);
    return lockedIds.has(otherId) || assignment.has(otherId);
  };

  function orderDomains(route) {
    const present = assignment.get(route.id);
    return [...allowed.combos].sort((comboA, comboB) => {
      const rank = (combo) => (combo.dash === present.dash && combo.marker === present.marker ? 0 : 1);
      return rank(comboA) - rank(comboB) || comboKey(comboA).localeCompare(comboKey(comboB));
    });
  }

  function backtrack(index) {
    if (iterations++ > maxIterations) return false;
    if (index === variables.length) {
      return constraints.every(constraintOk);
    }
    const route = variables[index];
    const localConstraints = constraintsTouching(route.id);
    const original = { ...assignment.get(route.id) };
    for (const combo of orderDomains(route)) {
      assignment.set(route.id, { ...combo });
      const prune = localConstraints.some(
        (constraint) => partyAssigned(constraint, route.id) && !constraintOk(constraint),
      );
      if (!prune && backtrack(index + 1)) return true;
    }
    assignment.set(route.id, original);
    return false;
  }

  const ok = backtrack(0);
  return {
    solved: ok,
    assignments: assignment,
    changes: ok
      ? routes
        .filter((route) => {
          const next = assignment.get(route.id);
          const before = current.get(route.id);
          return next.dash !== before.dash || next.marker !== before.marker;
        })
        .map((route) => ({
          routeId: route.id,
          from: { ...current.get(route.id) },
          to: { ...assignment.get(route.id) },
        }))
      : [],
  };
}

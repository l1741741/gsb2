import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAllowed,
  normalizeRouteStyle,
  solveStyles,
  stylesSeparate,
  DASH_PATTERNS,
  MARKERS,
} from '../src/styles.js';

const fullAllowed = normalizeAllowed({});

function route(id, style, styleLocked = false) {
  return { id, style, styleLocked };
}

test('registry exposes the documented dash and marker sets', () => {
  assert.ok(DASH_PATTERNS.solid && DASH_PATTERNS.dashed && DASH_PATTERNS.dotted);
  assert.ok(MARKERS.circle && MARKERS.square && MARKERS.triangle && MARKERS.diamond);
});

test('normalization rejects unknown dashes, markers and disallowed combos', () => {
  assert.throws(() => normalizeAllowed({ allowedDashes: ['wavy'] }), /未知线形/);
  assert.throws(
    () => normalizeAllowed({ allowedDashes: ['solid'], allowedMarkers: ['none'], allowedCombos: [{ dash: 'dashed', marker: 'none' }] }),
    /未允许的线形/,
  );
  assert.throws(
    () => normalizeRouteStyle({ id: 'X', style: { dash: 'solid', marker: 'star' } }, normalizeAllowed({ allowedMarkers: ['none'] })),
    /不在允许清单内/,
  );
});

test('different dash always separates; identical solid lines with differing markers separate only when neither is none', () => {
  assert.equal(stylesSeparate({ dash: 'solid', marker: 'none' }, { dash: 'dashed', marker: 'none' }, 'shared'), true);
  assert.equal(stylesSeparate({ dash: 'solid', marker: 'circle' }, { dash: 'solid', marker: 'square' }, 'point'), true);
  assert.equal(stylesSeparate({ dash: 'solid', marker: 'none' }, { dash: 'solid', marker: 'circle' }, 'point'), false);
  assert.equal(stylesSeparate({ dash: 'solid', marker: 'circle' }, { dash: 'solid', marker: 'circle' }, 'shared'), false);
});

test('solver resolves a shared corridor by changing only the unlocked route dash', () => {
  const routes = [
    route('A', { dash: 'solid', marker: 'circle' }, true),
    route('B', { dash: 'solid', marker: 'circle' }),
  ];
  const current = new Map(routes.map((r) => [r.id, { ...r.style }]));
  const result = solveStyles(routes, fullAllowed, [{ routeIds: ['A', 'B'], kind: 'shared' }], current);
  assert.equal(result.solved, true);
  assert.deepEqual(result.assignments.get('A'), { dash: 'solid', marker: 'circle' });
  assert.notEqual(result.assignments.get('B').dash, 'solid');
});

test('solver reports failure instead of mutating locked routes when the palette is exhausted', () => {
  const allowed = normalizeAllowed({ allowedDashes: ['solid'], allowedMarkers: ['none', 'circle'] });
  const routes = [
    route('A', { dash: 'solid', marker: 'circle' }, true),
    route('B', { dash: 'solid', marker: 'circle' }),
  ];
  const current = new Map(routes.map((r) => [r.id, { ...r.style }]));
  const result = solveStyles(routes, allowed, [{ routeIds: ['A', 'B'], kind: 'shared' }], current);
  assert.equal(result.solved, false);
  assert.deepEqual(result.assignments.get('A'), { dash: 'solid', marker: 'circle' });
  assert.deepEqual(result.assignments.get('B'), { dash: 'solid', marker: 'circle' });
});

test('solver keeps existing assignments stable when they already satisfy constraints', () => {
  const routes = [
    route('A', { dash: 'solid', marker: 'circle' }),
    route('B', { dash: 'dashed', marker: 'square' }),
  ];
  const current = new Map(routes.map((r) => [r.id, { ...r.style }]));
  const result = solveStyles(routes, fullAllowed, [{ routeIds: ['A', 'B'], kind: 'shared' }], current);
  assert.equal(result.solved, true);
  assert.equal(result.changes.length, 0);
});

test('solver handles a three-route crossing graph with mixed shared and point constraints', () => {
  const routes = [
    route('P1', { dash: 'solid', marker: 'circle' }, true),
    route('P2', { dash: 'solid', marker: 'circle' }),
    route('P3', { dash: 'solid', marker: 'circle' }),
  ];
  const current = new Map(routes.map((r) => [r.id, { ...r.style }]));
  const constraints = [
    { routeIds: ['P1', 'P2'], kind: 'shared' },
    { routeIds: ['P1', 'P3'], kind: 'point' },
    { routeIds: ['P2', 'P3'], kind: 'point' },
  ];
  // The K3 constraint graph needs three distinct dash channels; the full
  // registry (five dashes) provides them while the locked route keeps its dash.
  const result = solveStyles(routes, fullAllowed, constraints, current);
  assert.equal(result.solved, true);
  assert.deepEqual(result.assignments.get('P1'), { dash: 'solid', marker: 'circle' });
  assert.notEqual(result.assignments.get('P2').dash, 'solid');
  // Point crossings may be distinguished by marker instead of dash, but the
  // two assignments must still not be identical.
  assert.notDeepEqual(result.assignments.get('P2'), result.assignments.get('P3'));
  assert.ok(stylesSeparate(result.assignments.get('P2'), result.assignments.get('P3'), 'point'));
});

test('solver fails on a K3 graph when only two dash channels are allowed', () => {
  const allowed = normalizeAllowed({ allowedDashes: ['solid', 'dashed'], allowedMarkers: ['none', 'circle'] });
  const routes = [
    route('P1', { dash: 'solid', marker: 'circle' }, true),
    route('P2', { dash: 'solid', marker: 'circle' }),
    route('P3', { dash: 'solid', marker: 'circle' }),
  ];
  const current = new Map(routes.map((r) => [r.id, { ...r.style }]));
  const constraints = [
    { routeIds: ['P1', 'P2'], kind: 'shared' },
    { routeIds: ['P1', 'P3'], kind: 'point' },
    { routeIds: ['P2', 'P3'], kind: 'point' },
  ];
  assert.equal(solveStyles(routes, allowed, constraints, current).solved, false);
});

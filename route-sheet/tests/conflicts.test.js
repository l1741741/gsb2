import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProject } from '../src/project.js';
import { buildPlan } from '../src/conflicts.js';
import { buildReport, renderMarkdown } from '../src/report.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.join(here, '..', 'examples');

async function loadExample(name) {
  const data = JSON.parse(await readFile(path.join(examplesDir, name), 'utf8'));
  return loadProject(data);
}

test('loads and validates every shipped example', async () => {
  const names = ['shared-split.json', 'near-parallel.json', 'zoom-lanes.json', 'protected-clash.json'];
  for (const name of names) {
    const project = await loadExample(name);
    assert.ok(project.routes.length >= 2);
    assert.ok(project.visionModes.includes('normal'));
    assert.ok(project.themes.day && project.themes.night);
  }
});

test('rejects malformed geometry and unknown colors', async () => {
  const base = await loadExample('near-parallel.json');
  assert.throws(
    () => loadProject({ ...base, routes: [{ id: 'X', color: '#fff', points: [{ x: 0, y: 0 }, { x: 1, y: Number.NaN }] }] }),
    /有限的 x\/y/,
  );
  assert.throws(
    () => loadProject({ ...base, routes: [{ id: 'X', color: 'not-a-color', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] }),
    /unsupported color/,
  );
  assert.throws(
    () => loadProject({ ...base, routes: [{ id: 'X', color: '#fff', points: [{ x: 0, y: 0 }] }] }),
    /至少需要两个坐标点/,
  );
});

test('protected flag never changes the route color, only styles are adjustable', async () => {
  const project = await loadExample('shared-split.json');
  const before = new Map(project.routes.map((route) => [route.id, route.color]));
  const plan = buildPlan(project);
  for (const route of project.routes) {
    assert.equal(route.color, before.get(route.id));
  }
  // The solver may change a protected route's dash, but its color stays fixed.
  const report = buildReport(plan);
  for (const row of report.routes) {
    assert.equal(row.color, before.get(row.id));
  }
});

test('unresolvable protected-clash stays open and records the protected colors', async () => {
  const project = await loadExample('protected-clash.json');
  const plan = buildPlan(project);
  const openStyle = plan.issues.filter((issue) => issue.code === 'style-conflict' && issue.status === 'open');
  assert.ok(openStyle.length >= 1);
  assert.ok(openStyle.every((issue) => issue.autoFixed === false));
  assert.ok(openStyle.some((issue) => issue.protectedColor === true));
});

test('shared-split produces a corridor, a split junction and an auto style suggestion', async () => {
  const project = await loadExample('shared-split.json');
  const plan = buildPlan(project);
  assert.ok(plan.network.corridors.some((corridor) => corridor.routeIds.includes('R1') && corridor.routeIds.includes('R2')));
  const suggested = plan.issues.filter((issue) => issue.status === 'resolved');
  assert.ok(suggested.some((issue) => issue.code === 'style-conflict'));
});

test('near-parallel example flags the close gap and keeps routes geometrically distinct', async () => {
  const project = await loadExample('near-parallel.json');
  const plan = buildPlan(project);
  assert.equal(plan.network.corridors.length, 0);
  assert.ok(plan.network.nearPairs.some((pair) => pair.distance > 0 && pair.distance <= project.tolerances.nearGap));
  const zoomIssues = plan.issues.filter((issue) => issue.code === 'zoom-merge');
  assert.ok(zoomIssues.length >= 1);
});

test('report JSON and markdown include geometry, styles and issues consistently', async () => {
  const project = await loadExample('shared-split.json');
  const plan = buildPlan(project);
  const report = buildReport(plan);
  assert.ok(Array.isArray(report.issues));
  assert.equal(report.geometry.sharedCorridors.length, plan.network.corridors.length);
  assert.equal(report.stats.total, plan.issues.length);
  const markdown = renderMarkdown(plan);
  assert.match(markdown, /# .*路线冲突清单/);
  for (const issue of report.issues) {
    assert.ok(markdown.includes(issue.id), `markdown should mention ${issue.id}`);
  }
});

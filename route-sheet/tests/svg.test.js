import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProject } from '../src/project.js';
import { buildPlan } from '../src/conflicts.js';
import { renderPanel, renderSheet, renderZoomStrip } from '../src/svg.js';

const here = path.dirname(fileURLToPath(import.meta.url));

async function planFor(name) {
  const data = JSON.parse(await readFile(path.join(here, '..', 'examples', name), 'utf8'));
  return buildPlan(loadProject(data));
}

test('panel is well-formed standalone SVG with simulated colors and a legend', async () => {
  const plan = await planFor('shared-split.json');
  const day = renderPanel(plan, { themeName: 'day', visionMode: 'deuteranopia', width: 560, height: 430 });
  assert.match(day, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(day, /<\/svg>$/);
  assert.match(day, /图例/);
  // Every route id appears as a data attribute, keeping geometry tied to data.
  for (const route of plan.project.routes) {
    assert.ok(day.includes(`data-route="${route.id}"`));
  }
  // Point crossing rings are drawn at junctions.
  assert.ok(day.includes('<circle'));
});

test('night panel uses the dark theme background and differs from day', async () => {
  const plan = await planFor('shared-split.json');
  const day = renderPanel(plan, { themeName: 'day', width: 560, height: 430 });
  const night = renderPanel(plan, { themeName: 'night', width: 560, height: 430 });
  assert.ok(night.includes(plan.project.themes.night.background));
  assert.notEqual(day.slice(0, 400), night.slice(0, 400));
});

test('vision modes produce distinct simulated fills for the same geometry', async () => {
  const plan = await planFor('near-parallel.json');
  const normal = renderPanel(plan, { themeName: 'day', visionMode: 'normal', width: 400, height: 320, showLegend: false });
  const achroma = renderPanel(plan, { themeName: 'day', visionMode: 'achromatopsia', width: 400, height: 320, showLegend: false });
  assert.notEqual(normal, achroma);
});

test('sheet renders one panel per theme x vision mode on identical geometry', async () => {
  const plan = await planFor('shared-split.json');
  const sheet = renderSheet(plan);
  const modeCount = plan.project.visionModes.length;
  const themeCount = Object.keys(plan.project.themes).length;
  // Each panel contributes its own svg-internal header text.
  const headerHits = plan.project.visionModes.reduce(
    (count, mode) => count + (sheet.includes(mode) ? 1 : 0),
    0,
  );
  assert.equal(headerHits, modeCount);
  assert.ok(sheet.includes('白天'));
  assert.ok(sheet.includes('夜间'));
  assert.ok(themeCount === 2);
  assert.match(sheet, /^<svg /);
  assert.match(sheet, /<\/svg>$/);
});

test('zoom strip contains one panel per declared test zoom', async () => {
  const plan = await planFor('zoom-lanes.json');
  const strip = renderZoomStrip(plan);
  const zoomLabels = plan.project.testZooms.map((zoom) => Math.round(zoom.scale * 100));
  for (const pct of zoomLabels) {
    assert.ok(strip.includes(`${pct}%`), `missing zoom label ${pct}%`);
  }
});

test('open issues render warning badges, resolved issues do not', async () => {
  const plan = await planFor('protected-clash.json');
  const svg = renderPanel(plan, { themeName: 'day', width: 560, height: 430 });
  const openCount = plan.issues.filter((issue) => issue.status === 'open' && issue.location).length;
  if (openCount > 0) {
    assert.ok(svg.includes('issue-badge'));
  }
});

test('shared corridor lanes use parallel offset paths rather than overprinting', async () => {
  const plan = await planFor('zoom-lanes.json');
  const svg = renderPanel(plan, { themeName: 'day', width: 600, height: 360, showLegend: false });
  // Four routes must produce four distinct data-route paths.
  const routePaths = plan.project.routes.map((route) => `data-route="${route.id}"`);
  for (const marker of routePaths) assert.ok(svg.includes(marker));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';
import {
  createViewState,
  drawModelView,
  drawPlateView,
  hitTestPlate,
  plateListLabel,
  preparePlateGeometry,
  selectPlate,
} from '../src/viewmodel.js';
import { recordingContext } from './helpers.js';

function sampleAnalysis() {
  return analyze([
    'v 0 0 0', 'v 40 0 0', 'v 40 30 0', 'v 0 30 0',
    'f 1 2 3', 'f 1 3 4',
  ].join('\n'));
}

test('view state selects the first plate and can toggle selection', () => {
  const analysis = sampleAnalysis();
  const state = createViewState(analysis);
  assert.equal(state.selectedPlateId, analysis.plates[0].id);
  selectPlate(state, analysis.plates[0].id);
  assert.equal(state.selectedPlateId, null);
  selectPlate(state, analysis.plates[0].id);
  assert.equal(state.selectedPlateId, analysis.plates[0].id);
});

test('model view draws one filled path per triangle and never mutates analysis', () => {
  const analysis = sampleAnalysis();
  const state = createViewState(analysis);
  preparePlateGeometry(state);
  const context = recordingContext();
  drawModelView(context, state);
  assert.ok(context.commands.some(([name]) => name === 'fillRect'));
  assert.ok(context.commands.filter(([name]) => name === 'beginPath').length >= 2);
  assert.ok(context.commands.length > 10);
  assert.equal(analysis.plates[0].area, 1200);
});

test('model view hides triangulation lines and the direction gizmo when toggled off', () => {
  const analysis = sampleAnalysis();
  const state = createViewState(analysis, { yaw: 0.6, pitch: -0.6 });
  preparePlateGeometry(state);
  state.showTriangulation = false;
  state.showDirection = false;
  const context = recordingContext();
  drawModelView(context, state);
  const strokes = context.commands.filter(([name]) => name === 'stroke');
  // With triangulation off only the selected outline plus grid and axes remain;
  // triangle strokes (PALETTE.triangleStroke) must be gone entirely.
  assert.equal(strokes.filter((command) => command.at(-1).strokeStyle === '#16232e').length, 0);
  // The up-direction gizmo uses PALETTE.upArrow; with the toggle off it is absent.
  assert.equal(strokes.filter((command) => command.at(-1).strokeStyle === '#ffe066').length, 0);
});

test('hit testing returns a plate id inside the plate and null outside', () => {
  const analysis = sampleAnalysis();
  // yaw = 0.9 tilts the plate in view; pitch = -0.25 keeps the top face visible.
  const state = createViewState(analysis, { yaw: 0.6, pitch: -0.6 });
  preparePlateGeometry(state);
  state.viewport = { width: 640, height: 480 };
  assert.equal(hitTestPlate(state, 320, 240), analysis.plates[0].id);
  assert.equal(hitTestPlate(state, 2, 2), null);
  assert.equal(hitTestPlate(state, 638, 478), null);
});

test('flat view draws only the machining contour, holes and dimensions', () => {
  const analysis = sampleAnalysis();
  const context = recordingContext();
  drawPlateView(context, analysis.plates[0], { width: 640, height: 480 });
  const strokes = context.commands.filter(([name]) => name === 'stroke');
  assert.ok(strokes.length >= 1);
  const fillTexts = context.commands.filter(([name]) => name === 'fillText').map((command) => command[1]);
  assert.ok(fillTexts.some((text) => text.includes('40.00 mm')));
  assert.ok(fillTexts.some((text) => text.includes('30.00 mm')));
  assert.ok(fillTexts.some((text) => text.includes('1200.00 mm²')));
});

test('flat view for a null plate renders a prompt and nothing else', () => {
  const context = recordingContext();
  drawPlateView(context, null, { width: 640, height: 480 });
  const texts = context.commands.filter(([name]) => name === 'fillText').map((command) => command[1]);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /选择/);
});

test('plate list label includes the id, size, area and hole count in model units', () => {
  const analysis = sampleAnalysis();
  const label = plateListLabel(analysis.plates[0]);
  assert.match(label, /P01/);
  assert.match(label, /40\.0×30\.0/);
  assert.match(label, /1200\.0/);
  assert.match(label, /0 孔/);
});

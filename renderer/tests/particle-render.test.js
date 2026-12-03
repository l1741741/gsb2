import test from 'node:test';
import assert from 'node:assert/strict';

import { PRESETS } from '../src/particle/config.js';
import { compileScene, collectStates } from '../src/particle/engine.js';
import { renderScene } from '../src/particle/render.js';

class RecordingContext {
  constructor(width = 1280, height = 720) {
    this.canvas = { width, height };
    this.commands = [];
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.globalAlpha = 1;
    this.globalCompositeOperation = 'source-over';
    this.font = '10px sans-serif';
    this.textAlign = 'left';
    this.textBaseline = 'alphabetic';
    this.lineJoin = 'miter';
    this.lineCap = 'butt';
  }

  save() { this.commands.push(['save']); }
  restore() { this.commands.push(['restore']); }
  translate(x, y) { this.commands.push(['translate', x, y]); }
  rotate(angle) { this.commands.push(['rotate', angle]); }
  scale(x, y) { this.commands.push(['scale', x, y]); }
  clearRect(x, y, w, h) { this.commands.push(['clearRect', x, y, w, h, this.fillStyle]); }
  fillRect(x, y, w, h) { this.commands.push(['fillRect', x, y, w, h, this.fillStyle]); }
  strokeRect(x, y, w, h) { this.commands.push(['strokeRect', x, y, w, h, this.strokeStyle]); }
  beginPath() { this.commands.push(['beginPath']); }
  moveTo(x, y) { this.commands.push(['moveTo', x, y]); }
  lineTo(x, y) { this.commands.push(['lineTo', x, y]); }
  closePath() { this.commands.push(['closePath']); }
  arc(x, y, radius, start, end) { this.commands.push(['arc', x, y, radius, start, end]); }
  fill() { this.commands.push(['fill', this.fillStyle, this.globalAlpha, this.globalCompositeOperation]); }
  stroke() { this.commands.push(['stroke', this.strokeStyle, this.lineWidth]); }
  fillText(text, x, y) { this.commands.push(['fillText', text, x, y]); }
  measureText(text) { return { width: String(text).length * 7 }; }
}

function renderAt(config, t, options = {}) {
  const compiled = compileScene(config);
  const collection = collectStates(compiled, t);
  const ctx = new RecordingContext(config.scene.width, config.scene.height);
  renderScene(ctx, { config: compiled.config, collection, time: t, ...options });
  return { ctx, collection, compiled };
}

test('renders every active particle as a primitive arc at its evaluated position', () => {
  const config = PRESETS.sharp();
  const { ctx, collection } = renderAt(config, 1.9, { hud: false, legend: false, editPath: false });

  assert.ok(collection.count > 50);
  const arcs = ctx.commands.filter(([name]) => name === 'arc');

  for (const state of collection.states) {
    const radius = Math.max(0.4, state.radius);
    const match = arcs.some(([, x, y, r]) =>
      Math.abs(x - state.x) < 1e-6 && Math.abs(y - state.y) < 1e-6 && Math.abs(r - radius) < 1e-6);
    assert.ok(match, `arc for ${state.id} at (${state.x.toFixed(2)}, ${state.y.toFixed(2)}) r=${radius.toFixed(2)} not recorded`);
  }

  // At least one fill() per circle particle (plus marker/path decorations).
  const fills = ctx.commands.filter(([name]) => name === 'fill').length;
  assert.ok(fills >= collection.count);

  // Background is painted with the configured color first.
  assert.equal(ctx.commands[0][0], 'save');
  const backgroundFill = ctx.commands.find(([name, , , , , style]) => name === 'fillRect' && style === config.scene.background);
  assert.ok(backgroundFill, 'background fillRect with scene.background recorded');
});

test('rendering the same snapshot twice records identical command streams', () => {
  const config = PRESETS.sharp();
  const a = renderAt(config, 2.25, { hud: true, legend: true });
  const b = renderAt(config, 2.25, { hud: true, legend: true });
  assert.deepEqual(a.ctx.commands, b.ctx.commands);
});

test('different times produce different particle geometry', () => {
  const early = renderAt(PRESETS.sharp(), 0.2, { hud: false, legend: false });
  const late = renderAt(PRESETS.sharp(), 3.0, { hud: false, legend: false });
  const arcsOf = (ctx) => ctx.commands
    .filter(([name]) => name === 'arc')
    .map(([, x, y, r]) => [Math.round(x), Math.round(y), Math.round(r * 10) / 10]);
  assert.notDeepEqual(arcsOf(early.ctx), arcsOf(late.ctx));
});

test('edit-path mode draws enlarged keyframe handles and index labels', () => {
  const { ctx } = renderAt(PRESETS.sharp(), 1.9, { hud: false, legend: false, editPath: true });
  // Three path keyframes -> three radius-7 handle arcs plus index fillText.
  const handleArcs = ctx.commands.filter(([name, , , r]) => name === 'arc' && r === 7);
  assert.equal(handleArcs.length, 3);
  const labels = ctx.commands.filter(([name, text]) => name === 'fillText' && /^[123]$/.test(text));
  assert.equal(labels.length, 3);
});

test('HUD and legend include time, count, fingerprint and emitter names', () => {
  const { ctx, collection } = renderAt(PRESETS.sharp(), 1.9, { hud: true, legend: true });
  const texts = ctx.commands.filter(([name]) => name === 'fillText').map(([, text]) => text);
  assert.ok(texts.some((t) => t.includes('t = 1.900 s')));
  assert.ok(texts.some((t) => t.includes(`particles = ${collection.count}`)));
  assert.ok(texts.some((t) => t.includes(`fingerprint = ${collection.fingerprint}`)));
  assert.ok(texts.some((t) => t.includes('世界坐标 · 喷洒')));
  assert.ok(texts.some((t) => t.includes('局部跟随 · 烟尾')));
});

test('renderScene validates its inputs', () => {
  assert.throws(() => renderScene(null, {}), /Canvas 2D/);
  const ctx = new RecordingContext();
  assert.throws(() => renderScene(ctx, {}), /config and collection/);
});

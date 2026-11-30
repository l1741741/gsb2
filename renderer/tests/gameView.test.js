import test from 'node:test';
import assert from 'node:assert/strict';
import { group, line, rectangle } from '../src/scene.js';
import { CanvasRenderer } from '../src/renderer.js';
import { buildGameScene, boardLayout, cellCenter, routeText } from '../src/gameView.js';
import { createGame } from '../src/cableGame.js';
import { getLevel } from '../src/levels.js';

class RecordingContext {
  constructor(width = 960, height = 600) {
    this.canvas = { width, height };
    this.commands = [];
    this._stack = [];
    this._globalAlpha = 1;
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.lineCap = 'butt';
    this.lineJoin = 'miter';
  }

  get globalAlpha() { return this._globalAlpha; }
  set globalAlpha(value) { this._globalAlpha = value; }

  save() {
    this._stack.push({ globalAlpha: this._globalAlpha, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth, lineCap: this.lineCap, lineJoin: this.lineJoin });
    this.commands.push(['save']);
  }

  restore() {
    const state = this._stack.pop();
    if (!state) throw new Error('restore without save');
    Object.assign(this, { _globalAlpha: state.globalAlpha, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle, lineWidth: state.lineWidth, lineCap: state.lineCap, lineJoin: state.lineJoin });
    this.commands.push(['restore']);
  }

  translate(x, y) { this.commands.push(['translate', x, y]); }
  rotate(angle) { this.commands.push(['rotate', angle]); }
  scale(x, y) { this.commands.push(['scale', x, y]); }
  clearRect(...args) { this.commands.push(['clearRect', ...args]); }
  fillRect(...args) { this.commands.push(['fillRect', this.fillStyle, ...args]); }
  strokeRect(...args) { this.commands.push(['strokeRect', this.strokeStyle, ...args]); }
  beginPath() { this.commands.push(['beginPath']); }
  moveTo(x, y) { this.commands.push(['moveTo', x, y]); }
  lineTo(x, y) { this.commands.push(['lineTo', x, y]); }
  arc(...args) { this.commands.push(['arc', ...args]); }
  fill() { this.commands.push(['fill', this.fillStyle]); }
  stroke() { this.commands.push(['stroke', this.strokeStyle, this.lineWidth, this.lineCap, this.lineJoin]); }
  drawImage(...args) { this.commands.push(['drawImage', ...args]); }
}

test('line nodes emit moveTo/lineTo for every point and honour stroke settings', () => {
  const context = new RecordingContext();
  const scene = group({ children: [
    line({ points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }], stroke: '#abc', lineWidth: 3, lineCap: 'round', lineJoin: 'round' }),
  ] });
  new CanvasRenderer(context).render(scene, { clear: false });

  assert.deepEqual(context.commands.filter(([name]) => name === 'moveTo' || name === 'lineTo'), [
    ['moveTo', 0, 0],
    ['lineTo', 10, 0],
    ['lineTo', 10, 5],
  ]);
  assert.deepEqual(context.commands.find(([name]) => name === 'stroke'), ['stroke', '#abc', 3, 'round', 'round']);
});

test('line nodes reject malformed point lists', () => {
  assert.throws(() => line({ points: [] }), /points/);
  assert.throws(() => line({ points: [{ x: 0, y: 0 }] }), /points/);
  assert.throws(() => line({ points: [{ x: 0, y: Number.NaN }, { x: 1, y: 1 }] }), /points/);
  assert.throws(() => line({ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], lineWidth: -1 }), /lineWidth/);
});

test('the scene and renderer are a pure function of the game state', () => {
  const level = getLevel('reel-and-reconnect');
  const game = createGame(level);
  const before = buildGameScene(level, game.describe(), { width: 960, height: 600 });

  const first = new RecordingContext();
  new CanvasRenderer(first).render(before);
  const second = new RecordingContext();
  new CanvasRenderer(second).render(buildGameScene(level, game.describe(), { width: 960, height: 600 }));

  assert.deepEqual(first.commands, second.commands);
});

test('board layout centers the grid and cell centers are stable', () => {
  const level = { width: 7, height: 7 };
  const layout = boardLayout(level, 960, 600);
  assert.ok(layout.cell > 0);
  const center = cellCenter(layout, { x: 0, y: 0 });
  assert.equal(center.x, layout.originX + layout.cell / 2);
  assert.equal(center.y, layout.originY + layout.cell / 2);
  const far = cellCenter(layout, { x: 6, y: 6 });
  assert.ok(far.x < 960 && far.y < 600);
});

test('the rendered board draws a cable line once a robot has moved', () => {
  const level = getLevel('pillar-weave');
  const game = createGame(level);
  const idle = buildGameScene(level, game.describe(), { width: 960, height: 600 });
  const idleLines = idle.children[1].children.filter((node) => node.type === 'line');
  assert.equal(idleLines.length, 0);

  game.act({ robot: 'A', action: 'move', direction: 'up' });
  const moving = buildGameScene(level, game.describe(), { width: 960, height: 600 });
  const movingLines = moving.children[1].children.filter((node) => node.type === 'line');
  assert.equal(movingLines.length, 1);
  assert.equal(movingLines[0].stroke, '#f2b23e');
  assert.equal(movingLines[0].points.length, 2);

  const description = game.describe();
  assert.equal(routeText(description, 'A'), '0,6 → 0,5');
  assert.equal(routeText(description, 'B'), '6,6');
});

test('walls are rendered as line segments from the level description', () => {
  const level = getLevel('reel-and-reconnect');
  const game = createGame(level);
  const scene = buildGameScene(level, game.describe(), { width: 960, height: 600 });
  const lines = scene.children[1].children.filter((node) => node.type === 'line');
  assert.equal(lines.length, level.walls.length);
  const layout = boardLayout(level, 960, 600);
  const wall = level.walls[0];
  const expected = [
    { x: layout.originX + wall.x * layout.cell, y: layout.originY + (wall.y + 1) * layout.cell },
    { x: layout.originX + (wall.x + 1) * layout.cell, y: layout.originY + (wall.y + 1) * layout.cell },
  ];
  assert.deepEqual(lines[0].points, expected);
});

test('scene nodes use only squares and line segments', () => {
  const level = getLevel('reel-and-reconnect');
  const game = createGame(level);
  const scene = buildGameScene(level, game.describe(), { width: 960, height: 600 });
  const types = new Set();
  (function walk(node) {
    types.add(node.type);
    for (const child of node.children ?? []) walk(child);
  })(scene);
  assert.deepEqual([...types].sort(), ['group', 'line', 'rectangle']);
  assert.ok(scene.children[0].type === 'rectangle');
  assert.ok(!scene.children[0].stroke);
});

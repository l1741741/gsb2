// Node smoke test for the browser-facing code. A minimal WebGL2/DOM stub
// records the calls the ProofPanel makes without needing a real GPU, so the
// texture upload and uniform paths run end to end under node --test.

import test from 'node:test';
import assert from 'node:assert/strict';

// --- Minimal WebGL2 stub ----------------------------------------------------

class GlStub {
  constructor() {
    this.calls = [];
    this.textures = [];
    this.params = new Map();
    this.texturesByTarget = new Map();
  }

  record(name, ...args) { this.calls.push([name, ...args]); }
  getContext() { return this; }
  clearColor() {}
  createTexture() { const t = { id: this.textures.length }; this.textures.push(t); return t; }
  deleteTexture() { this.record('deleteTexture'); }
  bindTexture(target, texture) { this.record('bindTexture', target, texture?.id); this.texturesByTarget.set(target, texture); }
  texImage2D(target, level, internalFormat, width, height, border, format, type) {
    this.calls.push({ name: 'texImage2D', target, level, width, height, format, type });
  }
  texParameteri(target, pname, value) { this.calls.push({ name: 'texParameteri', target, pname, value }); }
  texParameterf(target, pname, value) { this.calls.push({ name: 'texParameterf', target, pname, value }); }
  createProgram() { return {}; }
  createShader() { return {}; }
  shaderSource() {}
  compileShader() {}
  getShaderParameter() { return true; }
  getProgramParameter() { return true; }
  attachShader() {}
  linkProgram() {}
  deleteShader() {}
  getAttribLocation() { return 0; }
  getUniformLocation(name) { return { name }; }
  createVertexArray() { return {}; }
  bindVertexArray() {}
  createBuffer() { return {}; }
  bindBuffer() {}
  bufferData(...args) { this.record('bufferData', args[2]); }
  enableVertexAttribArray() {}
  vertexAttribPointer() {}
  viewport(...args) { this.record('viewport', ...args); }
  clear() {}
  useProgram() {}
  activeTexture(...args) { this.record('activeTexture', ...args); }
  uniform1i(...args) { this.record('uniform1i', args[0]?.name, args[1]); }
  uniform1f(...args) { this.record('uniform1f', args[0]?.name, args[1]); }
  uniform2f(...args) { this.record('uniform2f', args[0]?.name, args[1], args[2]); }
  uniform3fv(...args) { this.record('uniform3fv', args[0]?.name); }
  drawArrays(...args) { this.record('drawArrays', ...args); }
  readPixels(...args) { args[6].fill(200); }

  get VERTEX_SHADER() { return 0; }
  get FRAGMENT_SHADER() { return 1; }
  get TEXTURE_2D() { return 2; }
  get RGB8() { return 3; }
  get R8() { return 4; }
  get RGB() { return 5; }
  get RED() { return 6; }
  get UNSIGNED_BYTE() { return 7; }
  get CLAMP_TO_EDGE() { return 8; }
  get NEAREST_MIPMAP_LINEAR() { return 9; }
  get NEAREST() { return 10; }
  get LINEAR_MIPMAP_LINEAR() { return 11; }
  get LINEAR() { return 12; }
  get TEXTURE_WRAP_S() { return 13; }
  get TEXTURE_WRAP_T() { return 14; }
  get TEXTURE_MIN_FILTER() { return 15; }
  get TEXTURE_MAG_FILTER() { return 16; }
  get TEXTURE_BASE_LEVEL() { return 17; }
  get TEXTURE_MAX_LEVEL() { return 18; }
  get TEXTURE_MIN_LOD() { return 19; }
  get TEXTURE_MAX_LOD() { return 20; }
  get ARRAY_BUFFER() { return 21; }
  get STATIC_DRAW() { return 22; }
  get COLOR_BUFFER_BIT() { return 23; }
  get RGBA() { return 24; }
  get TRIANGLES() { return 25; }
}

// Import after defining globals the module expects at construction time.
const { ProofPanel } = await import('../demo/panel.js');
const { buildAwarePyramid } = await import('../src/pyramid.js');
const { createTestChart } = await import('../src/pattern.js');

function fakeCanvas() {
  const gl = new GlStub();
  return { width: 520, height: 320, getContext: () => gl };
}

test('ProofPanel uploads every pyramid level and renders with shared uniforms', () => {
  const canvas = fakeCanvas();
  const panel = new ProofPanel(canvas, 'test');
  const pyramid = buildAwarePyramid(createTestChart(33, 17));
  panel.setPyramid(pyramid);

  const gl = canvas.getContext();
  const imageCalls = gl.calls.filter((call) => call.name === 'texImage2D');
  // Two textures (normal + roughness) times one upload per level.
  assert.equal(imageCalls.length, pyramid.levels.length * 2);
  const levelsUploaded = new Set(imageCalls.map((call) => call.width));
  assert.deepEqual([...levelsUploaded].sort((a, b) => a - b),
    pyramid.levels.map((level) => level.width).sort((a, b) => a - b));

  panel.setMode('fixed', 3);
  const fixedParams = gl.calls.filter((call) => call.name === 'texParameteri');
  assert.ok(fixedParams.some((call) => call.pname === gl.TEXTURE_BASE_LEVEL));

  panel.render({
    zoomX: 1, zoomY: 0.6,
    lightDir: [0.5, 0.5, 0.7],
    viewDir: [0, 0, 1],
    baseColor: [0.6, 0.6, 0.6],
    baseReflectivity: 0.95,
    exposure: 1.4,
  });
  const drawCalls = gl.calls.filter((call) => call[0] === 'drawArrays');
  assert.equal(drawCalls.length, 1);
  assert.deepEqual(drawCalls[0].slice(1), [gl.TRIANGLES, 0, 6]);

  const pixels = panel.readPixels();
  assert.equal(pixels.length, 520 * 320 * 4);
});

test('fixed and automatic modes switch the sampler state', () => {
  const canvas = fakeCanvas();
  const panel = new ProofPanel(canvas, 'test');
  panel.setPyramid(buildAwarePyramid(createTestChart(33, 17)));
  panel.setMode('fixed', 2);
  const gl = canvas.getContext();
  const filtersAfterFixed = gl.calls
    .filter((call) => call.name === 'texParameteri' && call.pname === gl.TEXTURE_MIN_FILTER)
    .map((call) => call.value);
  assert.ok(filtersAfterFixed.includes(gl.NEAREST));

  panel.setMode('auto');
  const filtersAfterAuto = gl.calls
    .filter((call) => call.name === 'texParameteri' && call.pname === gl.TEXTURE_MIN_FILTER)
    .map((call) => call.value);
  assert.ok(filtersAfterAuto.at(-1) === gl.LINEAR_MIPMAP_LINEAR);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createStubGL } from './stub-gl.js';
import { OutlineRenderer } from '../src/renderer.js';
import { buildBox, buildCylinder } from '../src/geometry.js';
import { mat4Translate } from '../src/math.js';
import { mat4Identity } from '../src/math.js';

function makeCanvas(gl) {
  return {
    width: 100,
    height: 100,
    clientWidth: 100,
    clientHeight: 100,
    getContext: () => gl,
  };
}

function makeParts() {
  return [
    { id: 0, label: 'a', mesh: buildBox(1, 1, 1), color: '#7d8a99', model: mat4Translate(0, 0, 0) },
    { id: 1, label: 'b', mesh: buildCylinder(0.5, 1, 12), color: '#a45a52', model: mat4Translate(2, 0, 0) },
  ];
}

test('uploads one VAO pair per part and renders the scene before edges', () => {
  const gl = createStubGL();
  const renderer = new OutlineRenderer(makeCanvas(gl));
  renderer.setParts(makeParts());
  const afterUpload = gl.resourceCounts();
  assert.equal(afterUpload.vaos, 4); // scene + edge VAO for each of two parts
  assert.equal(afterUpload.buffers, 8); // position + index for each of the four VAOs

  renderer.setSelection([0]);
  renderer.render(mat4Identity());

  const sceneIndex = gl.calls.findIndex(([name]) => name === 'blitFramebuffer');
  const firstEdgeDraw = gl.calls.findIndex(([name, vaoId, count]) =>
    name === 'drawElements' && count === makeParts()[0].mesh.edges.length * 6);
  assert.ok(sceneIndex > 0);
  assert.ok(firstEdgeDraw > sceneIndex);
});

test('only selected parts issue edge draw calls', () => {
  const gl = createStubGL();
  const renderer = new OutlineRenderer(makeCanvas(gl));
  const parts = makeParts();
  renderer.setParts(parts);
  renderer.setSelection([1]);
  renderer.render(mat4Identity());

  const edgeDraws = gl.calls.filter(([name]) => name === 'drawElements');
  // Two scene draws plus one edge draw (part 1 only).
  assert.equal(edgeDraws.length, 3);
  const edgeCount = edgeDraws[2][2];
  assert.equal(edgeCount, parts[1].mesh.edges.length * 6);
});

test('line width is converted from CSS pixels to physical pixels via DPR', () => {
  const gl = createStubGL();
  const canvas = makeCanvas(gl);
  const renderer = new OutlineRenderer(canvas);
  renderer.setParts(makeParts());
  renderer.setSelection([0]);
  renderer.updateSettings({ lineWidth: 4 });
  // Simulate a 2x display: 100 CSS px becomes 200 physical px.
  canvas.width = 200;
  canvas.height = 200;
  canvas.clientWidth = 100;
  canvas.clientHeight = 100;
  renderer.resize(100, 100, 2);
  renderer.render(mat4Identity());

  const edgeProgram = renderer.edgeProgram;
  const widthLocation = edgeProgram.uniforms.get('uLineWidth');
  const value = gl.uniformStore.get(`${widthLocation.program}.uLineWidth`);
  assert.equal(value, 8); // 4 CSS px * DPR 2
});

test('resize reallocates framebuffer resources without leaking them', () => {
  const gl = createStubGL();
  const canvas = makeCanvas(gl);
  const renderer = new OutlineRenderer(canvas);
  const before = gl.resourceCounts();
  renderer.resize(120, 90, 1);
  const after = gl.resourceCounts();
  assert.equal(canvas.width, 120);
  assert.equal(canvas.height, 90);
  // Old FBOs and textures are deleted before the new ones are created, so
  // the totals stay constant rather than growing on every resize.
  assert.deepEqual(after.framebuffers, before.framebuffers);
  assert.deepEqual(after.textures, before.textures);
  assert.deepEqual(after.renderbuffers, before.renderbuffers);

  // A no-op resize (same physical size) leaves the framebuffer untouched.
  const callsBefore = gl.calls.length;
  renderer.resize(120, 90, 1);
  assert.equal(gl.calls.length, callsBefore);
});

test('hidden hint off still runs the edge program, discarding happens in-shader', () => {
  const gl = createStubGL();
  const renderer = new OutlineRenderer(makeCanvas(gl));
  renderer.setParts(makeParts());
  renderer.setSelection([0]);
  renderer.updateSettings({ showHidden: false });
  renderer.render(mat4Identity());

  const edgeProgram = renderer.edgeProgram;
  const loc = edgeProgram.uniforms.get('uShowHidden');
  assert.equal(gl.uniformStore.get(`${loc.program}.uShowHidden`), 0);
});

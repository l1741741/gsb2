import { normalizeScene, overrideSmoothK, firstSmoothK } from './scene.js';
import { evaluateScene, raymarch } from './sdf-cpu.js';
import { buildFragmentShader, VERTEX_SHADER } from './sdf-glsl.js';
import { cross, normalize3 } from './math3.js';
import { EXAMPLES, DEFAULT_EXAMPLE_ID } from './examples.js';

const STORAGE_KEY = 'sdf-proofer:v1';
const EPS = 1e-3;

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const els = {
  probe: $('probe'),
  sceneJson: $('sceneJson'),
  sceneError: $('sceneError'),
  smoothK: $('smoothK'),
  smoothKValue: $('smoothKValue'),
  carveColor: $('carveColor'),
  maxDist: $('maxDist'),
  maxIter: $('maxIter'),
  settingsIO: $('settingsIO'),
  exampleButtons: $('exampleButtons'),
};

const state = {
  camera: { target: [0, 0, 0], yaw: 0.65, pitch: 0.3, dist: 7.5, fov: 50 },
  defaultCamera: null,
  smoothK: 0.2,
  carveColor: '#d94f4f',
  maxDist: 60,
  maxIter: 256,
  probeNdc: null,
  insideView: null,
};

let norm = null;
let evalFn = null;
let needsRender = true;

// ---------- WebGL ----------

const gl = canvas.getContext('webgl', { antialias: true });
let program = null;
let uniforms = {};
let quadBuffer = null;

function compileShader(type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function rebuildProgram() {
  const fragment = buildFragmentShader(norm);
  const next = gl.createProgram();
  gl.attachShader(next, compileShader(gl.VERTEX_SHADER, VERTEX_SHADER));
  gl.attachShader(next, compileShader(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(next);
  if (!gl.getProgramParameter(next, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(next)}`);
  }
  if (program) gl.deleteProgram(program);
  program = next;
  uniforms = {};
  for (const name of ['uRes', 'uCamPos', 'uCamFwd', 'uCamRight', 'uCamUp',
    'uFovScale', 'uMaxDist', 'uMaxIter', 'uEps', 'uColors']) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  gl.useProgram(program);
  if (!quadBuffer) {
    quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  } else {
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  }
  const aPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
}

function hexToRgb(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}

function materialColors() {
  return new Float32Array(norm.materials.flatMap((m) => hexToRgb(m.color)));
}

function cameraVectors(cam) {
  const cp = Math.cos(cam.pitch);
  const dir = [cp * Math.sin(cam.yaw), Math.sin(cam.pitch), cp * Math.cos(cam.yaw)];
  const pos = cam.target.map((t, i) => t + cam.dist * dir[i]);
  const fwd = normalize3(cam.target.map((t, i) => t - pos[i]));
  const right = normalize3(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);
  return { pos, fwd, right, up };
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    needsRender = true;
  }
}

function render() {
  if (!program) return;
  const cam = cameraVectors(state.camera);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.useProgram(program);
  gl.uniform2f(uniforms.uRes, canvas.width, canvas.height);
  gl.uniform3fv(uniforms.uCamPos, cam.pos);
  gl.uniform3fv(uniforms.uCamFwd, cam.fwd);
  gl.uniform3fv(uniforms.uCamRight, cam.right);
  gl.uniform3fv(uniforms.uCamUp, cam.up);
  gl.uniform1f(uniforms.uFovScale, Math.tan((state.camera.fov * Math.PI) / 360));
  gl.uniform1f(uniforms.uMaxDist, state.maxDist);
  gl.uniform1i(uniforms.uMaxIter, state.maxIter);
  gl.uniform1f(uniforms.uEps, EPS);
  gl.uniform3fv(uniforms.uColors, materialColors());
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function frame() {
  resizeCanvas();
  if (needsRender) {
    needsRender = false;
    render();
  }
  requestAnimationFrame(frame);
}

// ---------- Scene ----------

function applyScene() {
  try {
    const input = JSON.parse(els.sceneJson.value);
    const next = normalizeScene(input);
    overrideSmoothK(next.root, state.smoothK);
    next.materials[0].color = state.carveColor;
    norm = next;
    evalFn = evaluateScene(next);
    state.insideView = input.insideView ?? null;
    rebuildProgram();
    els.sceneError.textContent = '';
    needsRender = true;
  } catch (err) {
    els.sceneError.textContent = `场景错误：${err.message}`;
  }
}

function loadExample(id) {
  const example = EXAMPLES[id];
  els.sceneJson.value = JSON.stringify(example.scene, null, 2);
  state.camera = { ...example.camera, target: [...example.camera.target] };
  state.defaultCamera = { ...example.camera, target: [...example.camera.target] };
  state.smoothK = firstSmoothK(example.scene.root) ?? 0;
  state.carveColor = example.scene.carveColor ?? '#d94f4f';
  state.probeNdc = null;
  syncControls();
  applyScene();
  showProbe('点击画布任意位置取样。');
}

// ---------- Probe ----------

function probeRay(nx, ny) {
  const cam = cameraVectors(state.camera);
  const aspect = canvas.width / canvas.height;
  const scale = Math.tan((state.camera.fov * Math.PI) / 360);
  const rd = normalize3(cam.fwd.map((f, i) => f
    + scale * (nx * aspect * cam.right[i] + ny * cam.up[i])));
  return { ro: cam.pos, rd };
}

function runProbe(nx, ny) {
  if (!evalFn) return;
  state.probeNdc = [nx, ny];
  const { ro, rd } = probeRay(nx, ny);
  const r = raymarch(evalFn, ro, rd, {
    maxDist: state.maxDist,
    maxIter: state.maxIter,
    eps: EPS,
  });
  const where = `屏幕点 (${nx.toFixed(3)}, ${ny.toFixed(3)})`;
  if (!r.converged) {
    showProbe(`⚠ ${where}：未收敛 — ${r.iterations} 次迭代用尽预算 ${state.maxIter}，`
      + '画面中对应像素为品红诊断色。可增大迭代预算或最大距离。', 'bad');
  } else if (!r.hit) {
    showProbe(`${where}：未命中 — 射线在最大距离 ${state.maxDist} 内没有遇到表面`
      + `（${r.iterations} 次迭代，背景）。`, 'miss');
  } else {
    const mat = norm.materials[r.mat];
    const swatch = `<span class="swatch" style="background:${mat.color}"></span>`;
    showProbe(`${where}：命中 ${swatch} ${mat.name} — 距离 ${r.dist.toFixed(3)}，`
      + `${r.iterations} 次迭代${r.inside ? '，起点在实心内部（看到的是内壁）' : ''}。`,
      'hit');
  }
}

function showProbe(html, kind) {
  els.probe.className = `probe ${kind ?? ''}`;
  els.probe.innerHTML = html;
}

// ---------- Settings ----------

function collectSettings() {
  return {
    sceneText: els.sceneJson.value,
    camera: state.camera,
    smoothK: state.smoothK,
    carveColor: state.carveColor,
    maxDist: state.maxDist,
    maxIter: state.maxIter,
    probeNdc: state.probeNdc,
  };
}

function applySettings(data) {
  els.sceneJson.value = data.sceneText;
  state.camera = { ...data.camera, target: [...data.camera.target] };
  state.defaultCamera = { ...data.camera, target: [...data.camera.target] };
  state.smoothK = data.smoothK;
  state.carveColor = data.carveColor;
  state.maxDist = data.maxDist;
  state.maxIter = data.maxIter;
  state.probeNdc = data.probeNdc ?? null;
  syncControls();
  applyScene();
  if (state.probeNdc) runProbe(state.probeNdc[0], state.probeNdc[1]);
}

function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(collectSettings()));
  showProbe('已保存相机与组合设置。');
}

function loadSavedSettings() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return false;
  try {
    applySettings(JSON.parse(raw));
    return true;
  } catch {
    return false;
  }
}

// ---------- Controls ----------

function syncControls() {
  els.smoothK.value = String(state.smoothK);
  els.smoothKValue.textContent = state.smoothK.toFixed(2);
  els.carveColor.value = state.carveColor;
  els.maxDist.value = String(state.maxDist);
  els.maxIter.value = String(state.maxIter);
}

function wireControls() {
  for (const [id, example] of Object.entries(EXAMPLES)) {
    const button = document.createElement('button');
    button.textContent = example.label;
    button.addEventListener('click', () => loadExample(id));
    els.exampleButtons.append(button);
  }

  $('applyScene').addEventListener('click', applyScene);

  els.smoothK.addEventListener('input', () => {
    state.smoothK = Number(els.smoothK.value);
    els.smoothKValue.textContent = state.smoothK.toFixed(2);
    applyScene(); // k is baked into the generated shader
  });
  els.carveColor.addEventListener('input', () => {
    state.carveColor = els.carveColor.value;
    if (norm) norm.materials[0].color = state.carveColor;
    needsRender = true;
  });
  els.maxDist.addEventListener('change', () => {
    state.maxDist = Math.max(1, Number(els.maxDist.value) || 60);
    needsRender = true;
  });
  els.maxIter.addEventListener('change', () => {
    state.maxIter = Math.min(512, Math.max(16, Math.round(Number(els.maxIter.value) || 256)));
    els.maxIter.value = String(state.maxIter);
    needsRender = true;
  });

  $('insideView').addEventListener('click', () => {
    if (!state.insideView) {
      showProbe('当前场景没有 insideView 视点。', 'miss');
      return;
    }
    state.camera = { ...state.insideView, target: [...state.insideView.target] };
    needsRender = true;
  });
  $('resetCamera').addEventListener('click', () => {
    if (state.defaultCamera) {
      state.camera = { ...state.defaultCamera, target: [...state.defaultCamera.target] };
      needsRender = true;
    }
  });

  $('saveSettings').addEventListener('click', saveSettings);
  $('loadSettings').addEventListener('click', () => {
    if (!loadSavedSettings()) showProbe('没有已保存的设置。', 'miss');
  });
  $('reprobe').addEventListener('click', () => {
    if (state.probeNdc) runProbe(state.probeNdc[0], state.probeNdc[1]);
    else showProbe('还没有取样点。', 'miss');
  });
  $('exportSettings').addEventListener('click', () => {
    els.settingsIO.value = JSON.stringify(collectSettings(), null, 2);
  });
  $('importSettings').addEventListener('click', () => {
    try {
      applySettings(JSON.parse(els.settingsIO.value));
      els.sceneError.textContent = '';
    } catch (err) {
      els.sceneError.textContent = `导入失败：${err.message}`;
    }
  });
}

function wirePointer() {
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, moved: 0 };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    drag.moved += Math.abs(e.movementX) + Math.abs(e.movementY);
    state.camera.yaw -= e.movementX * 0.005;
    state.camera.pitch = Math.min(1.55, Math.max(-1.55, state.camera.pitch + e.movementY * 0.005));
    needsRender = true;
  });
  canvas.addEventListener('pointerup', (e) => {
    if (drag && drag.moved < 5) {
      const rect = canvas.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = 1 - ((e.clientY - rect.top) / rect.height) * 2;
      runProbe(nx, ny);
    }
    drag = null;
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    state.camera.dist = Math.min(200, Math.max(0.05, state.camera.dist * Math.exp(e.deltaY * 0.0012)));
    needsRender = true;
  }, { passive: false });
}

// ---------- Boot ----------

if (!gl) {
  els.sceneError.textContent = '当前浏览器不支持 WebGL。';
} else {
  wireControls();
  wirePointer();
  if (!loadSavedSettings()) loadExample(DEFAULT_EXAMPLE_ID);
  requestAnimationFrame(frame);
}

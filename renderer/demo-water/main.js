import { SAMPLES, parseGridJson, maxSpeed, flowAt, sampleScalar } from '../water/flowfield.js';
import { SimClock } from '../water/simclock.js';
import { generateTileableNoise } from '../water/noise.js';
import { WaterRenderer } from '../water/webgl-renderer.js';

const glCanvas = document.querySelector('#gl');
const overlay = document.querySelector('#overlay');
const overlayCtx = overlay.getContext('2d');
const readout = document.querySelector('#readout');
const status = document.querySelector('#status');
const clockDisplay = document.querySelector('#clock-display');

const ui = {
  play: document.querySelector('#play'),
  step: document.querySelector('#step'),
  jump: document.querySelector('#jump'),
  jumpTime: document.querySelector('#jump-time'),
  period: document.querySelector('#period'),
  flowScale: document.querySelector('#flow-scale'),
  depthRef: document.querySelector('#depth-ref'),
  foamMin: document.querySelector('#foam-min'),
  foamMax: document.querySelector('#foam-max'),
  foamEnabled: document.querySelector('#foam-enabled'),
  showArrows: document.querySelector('#show-arrows'),
  applyImport: document.querySelector('#apply-import'),
  exportFrame: document.querySelector('#export-frame'),
  exportParams: document.querySelector('#export-params'),
  fileMask: document.querySelector('#file-mask'),
  fileDepth: document.querySelector('#file-depth'),
  fileFlow: document.querySelector('#file-flow'),
};

const NOISE_SIZE = 128;
const NOISE_SEED = 7;

const renderer = new WaterRenderer(glCanvas);
const clock = new SimClock({ step: 1 / 60, period: Number(ui.period.value) });
const noise = { data: generateTileableNoise({ size: NOISE_SIZE, seed: NOISE_SEED }), size: NOISE_SIZE };

const state = {
  sampleName: 'bend',
  mask: null,
  depth: null,
  flow: null,
  depthMax: 1,
  maxSpeed: 0,
  playing: true,
  selected: null, // { col, row } in flow-grid cells
};

function loadSample(name) {
  const sample = SAMPLES[name]();
  state.sampleName = name;
  state.mask = sample.mask;
  state.depth = sample.depth;
  state.flow = sample.flow;
  state.depthMax = sample.depthMax;
  state.maxSpeed = maxSpeed(sample.flow);
  state.selected = null;
  renderer.setGrids({
    mask: state.mask, depth: state.depth, flow: state.flow,
    depthMax: state.depthMax, maxSpeed: state.maxSpeed, noise,
  });
  fitCanvasToGrid();
  drawOverlay();
  setStatus(`已载入样本「${name}」，流场 ${state.flow.width}×${state.flow.height}，最大速度 ${state.maxSpeed.toFixed(3)}`);
}

function fitCanvasToGrid() {
  const aspect = state.mask.height / state.mask.width;
  const width = 960;
  const height = Math.round(width * aspect);
  for (const canvas of [glCanvas, overlay]) {
    canvas.width = width;
    canvas.height = height;
  }
}

function params() {
  return {
    phase: clock.phase(),
    flowScale: Number(ui.flowScale.value),
    depthMax: state.depthMax,
    depthRef: Number(ui.depthRef.value),
    foamMin: Number(ui.foamMin.value),
    foamMax: Number(ui.foamMax.value),
    foamEnabled: ui.foamEnabled.checked,
    noiseTiles: [8, (8 * state.mask.height) / state.mask.width],
  };
}

function render() {
  renderer.render(params());
  clockDisplay.textContent = `t = ${clock.time.toFixed(3)}s　相位 = ${clock.phase().toFixed(4)}　周期 = ${clock.period}s`;
}

// --- Arrow overlay ---------------------------------------------------------

function drawOverlay() {
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  if (!ui.showArrows.checked || !state.flow) return;
  const { width, height } = state.flow;
  const cellW = overlay.width / width;
  const cellH = overlay.height / height;
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / 72));
  overlayCtx.strokeStyle = 'rgba(240, 248, 255, 0.75)';
  overlayCtx.fillStyle = 'rgba(240, 248, 255, 0.75)';
  overlayCtx.lineWidth = 1;
  const maxLen = Math.min(cellW, cellH) * stride * 0.45;
  for (let row = 0; row < height; row += stride) {
    for (let col = 0; col < width; col += stride) {
      if (sampleScalar(state.mask, (col + 0.5) / width, (row + 0.5) / height) <= 0.5) continue;
      const [vx, vy] = flowAt(state.flow, col, row);
      const speed = Math.hypot(vx, vy);
      const cx = (col + 0.5) * cellW;
      const cy = (row + 0.5) * cellH;
      if (speed < 1e-6 || state.maxSpeed === 0) {
        overlayCtx.beginPath();
        overlayCtx.arc(cx, cy, 1.5, 0, Math.PI * 2);
        overlayCtx.fill();
        continue;
      }
      const len = (speed / state.maxSpeed) * maxLen;
      const dx = (vx / speed) * len;
      const dy = (vy / speed) * len;
      overlayCtx.beginPath();
      overlayCtx.moveTo(cx - dx, cy - dy);
      overlayCtx.lineTo(cx + dx, cy + dy);
      overlayCtx.stroke();
      const angle = Math.atan2(dy, dx);
      overlayCtx.beginPath();
      overlayCtx.moveTo(cx + dx, cy + dy);
      overlayCtx.lineTo(cx + dx - 5 * Math.cos(angle - 0.45), cy + dy - 5 * Math.sin(angle - 0.45));
      overlayCtx.lineTo(cx + dx - 5 * Math.cos(angle + 0.45), cy + dy - 5 * Math.sin(angle + 0.45));
      overlayCtx.closePath();
      overlayCtx.fill();
    }
  }
  if (state.selected) {
    const { col, row } = state.selected;
    overlayCtx.strokeStyle = '#ffd166';
    overlayCtx.lineWidth = 2;
    overlayCtx.strokeRect(col * cellW, row * cellH, cellW, cellH);
  }
}

overlay.addEventListener('click', (event) => {
  const rect = overlay.getBoundingClientRect();
  const fx = (event.clientX - rect.left) / rect.width;
  const fy = (event.clientY - rect.top) / rect.height;
  const col = Math.min(state.flow.width - 1, Math.max(0, Math.floor(fx * state.flow.width)));
  const row = Math.min(state.flow.height - 1, Math.max(0, Math.floor(fy * state.flow.height)));
  state.selected = { col, row };
  const [vx, vy] = flowAt(state.flow, col, row);
  const u = (col + 0.5) / state.flow.width;
  const v = (row + 0.5) / state.flow.height;
  const depth = sampleScalar(state.depth, u, v);
  const water = sampleScalar(state.mask, u, v) > 0.5;
  readout.textContent = [
    `格子 (col=${col}, row=${row})`,
    `水域: ${water ? '水' : '干地'}　深度: ${depth.toFixed(3)} m`,
    `流速: vx=${vx.toFixed(4)}  vy=${vy.toFixed(4)}  |v|=${Math.hypot(vx, vy).toFixed(4)}`,
  ].join('\n');
  drawOverlay();
});

// --- Transport -------------------------------------------------------------

ui.play.addEventListener('click', () => {
  state.playing = !state.playing;
  ui.play.textContent = state.playing ? '暂停' : '播放';
});

ui.step.addEventListener('click', () => {
  state.playing = false;
  ui.play.textContent = '播放';
  clock.advance();
});

ui.jump.addEventListener('click', () => {
  const t = Number(ui.jumpTime.value);
  if (!(t >= 0)) {
    setStatus('跳转时刻必须 ≥ 0', true);
    return;
  }
  const actual = clock.jumpTo(t);
  setStatus(`已跳到 t = ${actual.toFixed(3)}s（相位由周期时间线重算，与顺播一致）`);
});

ui.period.addEventListener('change', () => {
  const p = Number(ui.period.value);
  if (!(p > 0)) {
    setStatus('周期必须 > 0', true);
    return;
  }
  clock.setPeriod(p);
  setStatus(`周期改为 ${p}s，自 t = ${clock.time.toFixed(3)}s 生效，当前相位不变`);
});

ui.showArrows.addEventListener('change', drawOverlay);

// --- Data import -----------------------------------------------------------

async function readGridFile(input, components) {
  const file = input.files[0];
  if (!file) return null;
  return parseGridJson(await file.text(), components);
}

ui.applyImport.addEventListener('click', async () => {
  try {
    const [mask, depth, flow] = await Promise.all([
      readGridFile(ui.fileMask, 1),
      readGridFile(ui.fileDepth, 1),
      readGridFile(ui.fileFlow, 2),
    ]);
    if (!mask || !depth || !flow) {
      setStatus('三个文件都要选择：水面范围、深度格、流向流速格', true);
      return;
    }
    state.sampleName = 'imported';
    state.mask = mask;
    state.depth = depth;
    state.flow = flow;
    state.depthMax = Math.max(...depth.data);
    state.maxSpeed = maxSpeed(flow);
    state.selected = null;
    renderer.setGrids({
      mask, depth, flow, depthMax: state.depthMax, maxSpeed: state.maxSpeed, noise,
    });
    fitCanvasToGrid();
    drawOverlay();
    setStatus(`已导入：掩码 ${mask.width}×${mask.height}，深度 ${depth.width}×${depth.height}，流场 ${flow.width}×${flow.height}`);
  } catch (error) {
    setStatus(`导入失败：${error.message}`, true);
  }
});

document.querySelectorAll('[data-sample]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('[data-sample]').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
    loadSample(button.dataset.sample);
  });
});

// --- Export ----------------------------------------------------------------

function download(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

ui.exportFrame.addEventListener('click', () => {
  render();
  glCanvas.toBlob((blob) => {
    download(blob, `water-frame-t${clock.time.toFixed(3)}.png`);
    setStatus(`已导出 t = ${clock.time.toFixed(3)}s 的帧`);
  }, 'image/png');
});

ui.exportParams.addEventListener('click', () => {
  const p = params();
  const doc = {
    version: 1,
    source: state.sampleName,
    clock: clock.snapshot(),
    params: {
      period: clock.period,
      flowScale: p.flowScale,
      depthMax: p.depthMax,
      depthRef: p.depthRef,
      foamMin: p.foamMin,
      foamMax: p.foamMax,
      foamEnabled: p.foamEnabled,
      noiseTiles: p.noiseTiles,
      noiseSize: NOISE_SIZE,
      noiseSeed: NOISE_SEED,
      maxSpeed: state.maxSpeed,
    },
    grids: {
      mask: { width: state.mask.width, height: state.mask.height },
      depth: { width: state.depth.width, height: state.depth.height },
      flow: { width: state.flow.width, height: state.flow.height },
    },
  };
  download(
    new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }),
    `water-params-t${clock.time.toFixed(3)}.json`,
  );
  setStatus('已保存本次参数与源格尺寸');
});

function setStatus(message, isError = false) {
  status.textContent = message;
  status.style.color = isError ? '#f0a0a0' : '#8fd0a0';
}

// --- Main loop: fixed-step simulation, deterministic in wall-clock ---------

let lastNow = performance.now();
let accumulator = 0;
function tick(now) {
  if (state.playing) {
    accumulator += Math.min(0.25, (now - lastNow) / 1000);
    while (accumulator >= clock.step) {
      clock.advance();
      accumulator -= clock.step;
    }
  }
  lastNow = now;
  render();
  requestAnimationFrame(tick);
}

loadSample('bend');
requestAnimationFrame(tick);

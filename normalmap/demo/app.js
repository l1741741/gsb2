// 浏览器交互逻辑：复用 src/ 下的纯函数核心，仅把 zlib 换成 Web Streams 实现。
import { decodePng, encodePng } from '../src/png-codec.js';
import { deflate, inflate } from './web-zlib.js';
import { decodeHeightfield } from '../src/heightfield.js';
import {
  EDGE_TILE,
  EDGE_CLAMP,
  CONVENTION_GL,
  CONVENTION_DX,
  computeNormals,
  encodeNormalMap,
  litPreview,
  lightDirectionGL,
  repeatImage,
} from '../src/normalmap.js';

const $ = (id) => document.getElementById(id);
const state = {
  sourceImage: null, // { width, height, rgba }
  field: null,
  normals: null,
  tileNormals: null,
  clampNormals: null,
  physicalSize: { width: 300, height: 150 },
  heightRange: [0, 12],
  edgeMode: EDGE_TILE,
  light: { azimuth: 315, elevation: 45 },
};

function putImage(canvas, image) {
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  const imageData = new ImageData(
    new Uint8ClampedArray(image.rgba),
    image.width,
    image.height,
  );
  ctx.putImageData(imageData, 0, 0);
}

function readNumber(id) {
  const value = Number($(id).value);
  if (!Number.isFinite(value)) throw new Error(`${id} 需要数值`);
  return value;
}

function readInputs() {
  state.physicalSize = {
    width: readNumber('size-width'),
    height: readNumber('size-height'),
  };
  state.heightRange = [readNumber('range-min'), readNumber('range-max')];
  state.light = {
    azimuth: readNumber('light-azimuth'),
    elevation: readNumber('light-elevation'),
  };
  if (!(state.physicalSize.width > 0 && state.physicalSize.height > 0)) {
    throw new Error('实物宽高必须为正数');
  }
  if (!(state.heightRange[1] > state.heightRange[0])) {
    throw new Error('高度范围 max 必须大于 min');
  }
}

function recompute() {
  if (!state.field) return;
  readInputs();
  state.tileNormals = computeNormals(state.field, {
    physicalSize: state.physicalSize,
    edgeMode: EDGE_TILE,
  });
  state.clampNormals = computeNormals(state.field, {
    physicalSize: state.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  state.normals = state.edgeMode === EDGE_TILE ? state.tileNormals : state.clampNormals;
  render();
}

function render() {
  if (!state.normals) return;
  const light = lightDirectionGL(state.light.azimuth, state.light.elevation);
  putImage($('canvas-normal-gl'), encodeNormalMap(state.normals, CONVENTION_GL));
  putImage($('canvas-normal-dx'), encodeNormalMap(state.normals, CONVENTION_DX));
  putImage($('canvas-lit'), litPreview(state.normals, { light }));

  // 铺贴对比：各 3x3，直观看到 clamp 边缘假沟槽与 tile 的连续。
  const tileLit = litPreview(state.tileNormals, { light });
  const clampLit = litPreview(state.clampNormals, { light });
  putImage($('canvas-seam-tile'), repeatImage(tileLit, 3));
  putImage($('canvas-seam-clamp'), repeatImage(clampLit, 3));

  const pixelX = state.physicalSize.width / state.field.width;
  const pixelY = state.physicalSize.height / state.field.height;
  const invalid = state.field.width * state.field.height
    - state.field.valid.reduce((sum, v) => sum + v, 0);
  $('status').textContent = `像素 ${state.field.width}x${state.field.height}，`
    + `像素间距 ${pixelX.toFixed(3)} x ${pixelY.toFixed(3)}（同单位），`
    + `边界 ${state.edgeMode === EDGE_TILE ? '环绕平铺 tile' : '夹边非平铺 clamp'}，`
    + `无数据格 ${invalid}`;
}

async function handleFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  state.sourceImage = await decodePng(bytes, inflate);
  readInputs();
  state.field = decodeHeightfield(state.sourceImage, { heightRange: state.heightRange });
  recompute();
}

function downloadBytes(filename, bytes) {
  const blob = new Blob([bytes], { type: 'image/png' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function exportNormal(convention) {
  if (!state.normals) return;
  const image = encodeNormalMap(state.normals, convention);
  const bytes = await encodePng(image, deflate);
  const suffix = convention === CONVENTION_GL ? 'normal-gl' : 'normal-dx';
  downloadBytes(`heightmap.${suffix}.${state.edgeMode}.png`, bytes);
}

$('file-input').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    await handleFile(file);
  } catch (error) {
    $('status').textContent = `加载失败：${error.message}`;
  }
});

for (const id of ['size-width', 'size-height', 'range-min', 'range-max',
  'light-azimuth', 'light-elevation']) {
  $(id).addEventListener('change', () => {
    try { recompute(); } catch (error) { $('status').textContent = error.message; }
  });
}

document.querySelectorAll('input[name="edge"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    state.edgeMode = radio.value;
    recompute();
  });
});

$('export-gl').addEventListener('click', () => exportNormal(CONVENTION_GL).catch((e) => {
  $('status').textContent = `导出失败：${e.message}`;
}));
$('export-dx').addEventListener('click', () => exportNormal(CONVENTION_DX).catch((e) => {
  $('status').textContent = `导出失败：${e.message}`;
}));

// 光源快捷方位按钮。
document.querySelectorAll('[data-azimuth]').forEach((button) => {
  button.addEventListener('click', () => {
    $('light-azimuth').value = button.dataset.azimuth;
    recompute();
  });
});

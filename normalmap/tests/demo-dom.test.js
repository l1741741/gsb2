// 用最小 DOM 桩在 Node 中执行 demo/app.js，验证浏览器接线（控件 id、事件、
// 画布渲染、导出）端到端可用。不依赖任何第三方 DOM 库；核心算法与编解码
// 仍走与浏览器相同的 src/ 模块和 demo/web-zlib.js。
//
// 本文件只含一个测试，且在 import app.js 之前完成全部全局桩安装，
// 避免 node --test 并发运行带来的模块缓存与全局状态交叉污染。
import test from 'node:test';
import assert from 'node:assert/strict';

const DEFAULT_VALUES = {
  'size-width': '300',
  'size-height': '150',
  'range-min': '0',
  'range-max': '12',
  'light-azimuth': '315',
  'light-elevation': '45',
};

const captured = { blobs: [], anchors: [] };

function makeElement(id) {
  const listeners = {};
  return {
    id,
    value: DEFAULT_VALUES[id] ?? '',
    textContent: '',
    width: 0,
    height: 0,
    files: [],
    dataset: {},
    addEventListener(type, handler) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(handler);
    },
    dispatch(type, event) {
      for (const handler of listeners[type] ?? []) handler(event);
    },
    getContext() {
      return { putImageData(imageData) { this.lastImageData = imageData; } };
    },
    click() {},
  };
}

const elements = new Map();
const get = (id) => {
  if (!elements.has(id)) elements.set(id, makeElement(id));
  return elements.get(id);
};

globalThis.document = {
  getElementById: get,
  querySelectorAll() {
    // 边界单选与方位按钮在本测试中不交互，给空监听即可。
    return [
      { value: 'tile', addEventListener() {} },
      { value: 'clamp', addEventListener() {} },
      { dataset: { azimuth: '0' }, addEventListener() {} },
    ];
  },
  createElement() {
    const anchor = { href: '', download: '', click() {} };
    captured.anchors.push(anchor);
    return anchor;
  },
};
globalThis.ImageData = class ImageData {
  constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};
globalThis.Blob = class Blob {
  constructor(parts, options) { this.parts = parts; this.options = options; captured.blobs.push(this); }
};
globalThis.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };

const waitFor = async (predicate, timeoutMs = 2000) => {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > timeoutMs) throw new Error('等待渲染超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('demo/app.js 处理上传并渲染五张画布，再导出 GL/DX PNG 并响应光源切换', async () => {
  // 桩已在模块顶层安装完毕，现在导入 app，其顶层 addEventListener 立即绑定。
  await import('../demo/app.js');

  const { encodePng } = await import('../src/png-codec.js');
  const { deflate: webDeflate } = await import('../demo/web-zlib.js');
  const { wavePattern } = await import('../src/patterns.js');
  const pattern = wavePattern({ width: 24, height: 12, cycles: 2 });
  const pngBytes = await encodePng(
    { width: pattern.width, height: pattern.height, rgba: pattern.rgba },
    webDeflate,
  );

  const fileInput = get('file-input');
  fileInput.files = [{
    arrayBuffer: async () => pngBytes.buffer.slice(
      pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength,
    ),
  }];
  fileInput.dispatch('change', { target: { files: fileInput.files } });
  await waitFor(() => get('canvas-normal-gl').width === pattern.width);

  for (const id of ['canvas-normal-gl', 'canvas-normal-dx', 'canvas-lit']) {
    const canvas = get(id);
    assert.equal(canvas.width, pattern.width, `${id} 宽度未更新`);
    assert.equal(canvas.height, pattern.height, `${id} 高度未更新`);
  }
  assert.equal(get('canvas-seam-tile').width, pattern.width * 3);
  assert.equal(get('canvas-seam-clamp').height, pattern.height * 3);
  assert.match(get('status').textContent, /像素间距/);
  assert.match(get('status').textContent, /无数据格 0/);

  get('export-gl').dispatch('click', {});
  get('export-dx').dispatch('click', {});
  await waitFor(() => captured.blobs.length === 2);
  assert.equal(captured.anchors.length, 2);
  assert.match(captured.anchors[0].download, /normal-gl/);
  assert.match(captured.anchors[1].download, /normal-dx/);
  const head = new Uint8Array(captured.blobs[0].parts[0]);
  assert.deepEqual(Array.from(head.slice(0, 4)), [137, 80, 78, 71]);

  const azimuth = get('light-azimuth');
  azimuth.value = '90';
  azimuth.dispatch('change', {});
  await waitFor(() => get('canvas-lit').width === pattern.width);
});

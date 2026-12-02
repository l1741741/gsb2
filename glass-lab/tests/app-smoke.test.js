// 应用装配冒烟测试：在 Node 中用最小 DOM + WebGL2 mock 导入 app.js，
// 验证启动接线（所有 DOM id、GL 程序/纹理/FBO 调用序列、首帧渲染、
// 自动扫描 → 指标分析 → 表格/图表渲染）不抛异常，并暴露 window.GlassLab。
// 它不验证真实 GLSL 编译/像素（那由 tools/browser-check.mjs 在 Chrome 中完成）。
import test from 'node:test';
import assert from 'node:assert/strict';

// ---- 最小 WebGL2 mock（枚举值使用标准数值；方法全部记录/空实现） ----------
const GL_CONSTANTS = {
  VERTEX_SHADER: 0x8B31, FRAGMENT_SHADER: 0x8B30,
  COMPILE_STATUS: 0x8B81, LINK_STATUS: 0x8B82,
  TEXTURE_2D: 0x0DE1, RGBA: 0x1908, RGBA8: 0x8058, UNSIGNED_BYTE: 0x1401,
  TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
  LINEAR_MIPMAP_LINEAR: 0x2703, LINEAR: 0x2601, NEAREST: 0x2600,
  TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, CLAMP_TO_EDGE: 0x812F,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  DEPTH_COMPONENT24: 0x81A6, DEPTH_COMPONENT: 0x1902, UNSIGNED_INT: 0x1405,
  FRAMEBUFFER: 0x8D40, COLOR_ATTACHMENT0: 0x8CE0, DEPTH_ATTACHMENT: 0x8D00,
  FRAMEBUFFER_COMPLETE: 0x8CD5,
  ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, STATIC_DRAW: 0x88E4, FLOAT: 0x1406,
  UNSIGNED_SHORT: 0x1403,
  TRIANGLES: 0x0004, LINE_LOOP: 0x0002,
  COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100,
  DEPTH_TEST: 0x0B71, LESS: 0x0201, BLEND: 0x0BE2, CULL_FACE: 0x0B44,
  SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303,
  TEXTURE0: 0x84C0, TEXTURE1: 0x84C1, TEXTURE2: 0x84C2, TEXTURE3: 0x84C3,
  RENDERER: 0x1F01,
};

function createMockGL(calls) {
  const gl = {
    ...GL_CONSTANTS,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: (_s, p) => p === GL_CONSTANTS.COMPILE_STATUS,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: (_p, q) => q === GL_CONSTANTS.LINK_STATUS,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    createVertexArray: () => ({}),
    bindVertexArray: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createTexture: () => ({}),
    bindTexture: () => {},
    pixelStorei: () => {},
    texImage2D: (...args) => { calls.push(['texImage2D', args.length]); },
    texParameteri: () => {},
    generateMipmap: () => {},
    createFramebuffer: () => ({}),
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => GL_CONSTANTS.FRAMEBUFFER_COMPLETE,
    bindFramebuffer: () => {},
    deleteTexture: () => {},
    deleteFramebuffer: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enable: () => {},
    disable: () => {},
    depthFunc: () => {},
    depthMask: () => {},
    useProgram: () => { calls.push(['useProgram']); },
    getUniformLocation: () => ({}),
    uniformMatrix4fv: () => {},
    uniform3fv: () => {},
    uniform1f: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    uniform4fv: () => {},
    activeTexture: () => {},
    drawElements: (...args) => { calls.push(['drawElements', args[1]]); },
    drawArrays: (...args) => { calls.push(['drawArrays', args[1]]); },
    readPixels: (_x, _y, w, h, _f, _t, buf) => {
      // 写恒定中灰，使扫描分析路径完整执行（数值断言在真实浏览器检查中进行）
      for (let i = 0; i < buf.length; i += 4) { buf[i] = 128; buf[i + 1] = 128; buf[i + 2] = 128; buf[i + 3] = 255; }
    },
    getParameter: (p) => (p === GL_CONSTANTS.RENDERER ? 'MockWebGL2-Renderer' : 'mock'),
  };
  return gl;
}

// ---- 最小 DOM stub ---------------------------------------------------------
function createCtx2d() {
  const noop = () => {};
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === 'createLinearGradient') return () => ({ addColorStop: noop });
      if (prop === 'measureText') return () => ({ width: 10 });
      if (typeof prop === 'string') return noop;
      return undefined;
    },
    set() { return true; },
  });
}

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) { if (force === undefined) force = !this.set.has(c); force ? this.add(c) : this.remove(c); return force; }
  contains(c) { return this.set.has(c); }
}

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.tagName = id === 'stage' ? 'CANVAS' : 'DIV';
    this.style = {};
    this.dataset = {};
    this.classList = new FakeClassList();
    this.children = [];
    this.listeners = {};
    this.width = id === 'chart' ? 900 : 300;
    this.height = id === 'chart' ? 300 : 150;
    this.clientWidth = 960;
    this.clientHeight = 540;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.disabled = false;
    this.checked = false;
    this._gl = null;
  }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  removeEventListener() {}
  add(opt) { this.children.push(opt); return opt; }
  appendChild(c) { this.children.push(c); return c; }
  remove() {}
  setAttribute() {}
  scrollIntoView() {}
  getContext(type) {
    if (type === 'webgl2') return this._gl;
    if (type === '2d') return createCtx2d();
    return null;
  }
}

const registry = new Map();
const calls = [];
const mockGL = createMockGL(calls);
function getElementById(id) {
  if (!registry.has(id)) {
    const el = new FakeElement(id);
    if (id === 'stage') el._gl = mockGL;
    registry.set(id, el);
  }
  return registry.get(id);
}

globalThis.ImageData = class ImageData {
  constructor(data, w, h) { this.data = data; this.width = w; this.height = h; }
};
globalThis.Option = class Option { constructor(text, value) { this.text = text; this.value = value; } };
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.window = {
  devicePixelRatio: 1,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  getElementById,
  createElement: (tag) => {
    const el = new FakeElement('created-' + tag);
    if (tag === 'canvas') el.tagName = 'CANVAS';
    return el;
  },
  querySelectorAll: () => [],
  activeElement: null,
  body: { appendChild() {} },
};

const app = await import('../src/app.js');

test('app.js 启动并暴露 GlassLab API', () => {
  assert.equal(globalThis.window.GlassLab?.ready, true);
  assert.equal(typeof globalThis.window.GlassLab.runSweep, 'function');
  assert.equal(typeof globalThis.window.GlassLab.runEdgeCheck, 'function');
  assert.equal(typeof globalThis.window.GlassLab.exportComparisonDataURL, 'function');
  // 首帧渲染应使用了 glass/lit 等程序并发起 draw
  assert.ok(calls.some((c) => c[0] === 'drawElements' || c[0] === 'drawArrays'), '首帧应有绘制调用');
  assert.ok(calls.length > 50, `GL 调用序列应完整，实际 ${calls.length}`);
});

test('材质按钮与镜头按钮被构建为 DOM 节点', () => {
  const matWrap = getElementById('materialButtons');
  const shotWrap = getElementById('shotButtons');
  assert.equal(matWrap.children.length, 6);
  assert.equal(shotWrap.children.length, 5);
  // 导出下拉框各有 6 / 1 + 5 / 3 个选项（通过 appendChild 的 Option 记录在 select 元素上）
  const ea = getElementById('exportA');
  const eb = getElementById('exportB');
  assert.equal(ea.children.length, 6);
  assert.equal(eb.children.length, 6);
});

test('自动扫描路径在 mock GL 上可完成并产出矩阵', async () => {
  // 等待 app 底部 500ms 自动扫描（mock 下 30 次渲染很快）
  await new Promise((r) => setTimeout(r, 1500));
  const rows = globalThis.window.GlassLab.getMatrix();
  assert.ok(Array.isArray(rows) && rows.length === 30, `扫描应产出 30 行，实际 ${rows?.length}`);
  assert.ok(rows.every((r) => Number.isFinite(r.bw) && r.bw >= 0 && r.bw <= 1));
  // 表格与图表容器被写入
  assert.ok(getElementById('measureTable').innerHTML.includes('黑白棋盘') || getElementById('measureTable').innerHTML.length > 100);
});

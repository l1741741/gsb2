/**
 * 浏览器产物冒烟（零依赖，Node 运行）：
 * 用最小 DOM/Canvas 桩加载构建后的 motion/web/runtime/main.js，
 * 用磁盘上的真实样张满足 fetch，等待自动加载与首帧渲染，
 * 校验：所有 getElementById 的 id 都存在于 index.html、诊断卡片已生成、
 * 帧表有 4 行、Canvas 录制到大量绘制命令。
 *
 * 运行：先 `npm run build:web`，再 `node motion/scripts/smoke-ui.mjs`
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const motionDir = join(here, '..');
const webDir = join(motionDir, 'web');
const samplesDir = join(motionDir, 'samples');

const html = readFileSync(join(webDir, 'index.html'), 'utf8');
const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));

class RecordingCtx {
  commands = [];
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  globalAlpha = 1;
  font = '';
  textAlign = '';
  textBaseline = '';
  lineJoin = '';
  lineCap = '';
  #rec(name, args) { this.commands.push([name, args]); }
  save() { this.#rec('save', []); }
  restore() { this.#rec('restore', []); }
  clearRect(...a) { this.#rec('clearRect', a); }
  fillRect(...a) { this.#rec('fillRect', a); }
  strokeRect(...a) { this.#rec('strokeRect', a); }
  rect(...a) { this.#rec('rect', a); }
  beginPath() { this.#rec('beginPath', []); }
  moveTo(...a) { this.#rec('moveTo', a); }
  lineTo(...a) { this.#rec('lineTo', a); }
  closePath() { this.#rec('closePath', []); }
  arc(...a) { this.#rec('arc', a); }
  fill() { this.#rec('fill', []); }
  stroke() { this.#rec('stroke', []); }
  setLineDash(a) { this.#rec('setLineDash', a); }
  fillText(...a) { this.#rec('fillText', a); }
  strokeText(...a) { this.#rec('strokeText', a); }
  measureText(text) { return { width: String(text).length * 6 }; }
}

const sharedCtx = new RecordingCtx();

class ElementStub {
  tagName;
  id;
  className = '';
  textContent = '';
  innerHTML = '';
  value = '';
  checked = false;
  dataset = {};
  style = {};
  children = [];
  width = 300;
  height = 150;
  #tbody = null;
  constructor(tag, id) {
    this.tagName = (tag || 'div').toUpperCase();
    this.id = id || '';
    if (id === 'ground') { this.width = 1180; this.height = 640; }
    if (id === 'timeline') { this.width = 1180; this.height = 196; }
  }
  addEventListener() {}
  removeEventListener() {}
  appendChild(child) { this.children.push(child); return child; }
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; }
  getContext() { return sharedCtx; }
  querySelector(selector) {
    if (selector === 'tbody') return (this.#tbody ??= new ElementStub('tbody'));
    return new ElementStub('div');
  }
  querySelectorAll() { return []; }
  closest() { return null; }
  dispatchEvent() { return true; }
}

const byId = new Map();
const documentStub = {
  activeElement: null,
  getElementById(id) {
    if (!htmlIds.has(id)) throw new Error(`main.js 引用了 index.html 中不存在的 id: #${id}`);
    if (!byId.has(id)) byId.set(id, new ElementStub('div', id));
    return byId.get(id);
  },
  createElement(tag) { return new ElementStub(tag); },
  createTextNode(text) { return { nodeType: 3, textContent: text }; },
  querySelectorAll() { return []; },
  addEventListener() {},
};

globalThis.document = documentStub;
globalThis.fetch = async (url) => {
  const name = String(url).split('/').pop().split('?')[0];
  const file = join(samplesDir, name);
  return { ok: true, status: 200, text: async () => readFileSync(file, 'utf8') };
};

await import(pathToFileURL(join(webDir, 'runtime', 'main.js')).href);

// 等待 loadSamples() 的 Promise 链完成（解析 + 首次 render 是同步链）
await new Promise((resolve) => setTimeout(resolve, 300));

const diag = byId.get('diagnostics');
const frameTable = byId.get('frameTable');
const tbody = frameTable?.querySelector('tbody');
const commandNames = sharedCtx.commands.map((c) => c[0]);
const texts = sharedCtx.commands.filter((c) => c[0] === 'fillText').map((c) => String(c[1][0]));

let failures = 0;
const check = (cond, label) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures += 1;
};

check(diag && diag.children.length >= 5, `诊断面板生成 ${diag?.children.length ?? 0} 张卡片（期望 ≥5）`);
check(tbody && tbody.children.length === 4, `帧表渲染 4 行（实际 ${tbody?.children.length ?? 0}）`);
check(commandNames.includes('fillRect'), 'Canvas 收到背景 fillRect');
check(commandNames.filter((n) => n === 'lineTo').length > 500, `轨迹线段绘制（lineTo ${commandNames.filter((n) => n === 'lineTo').length} 次）`);
check(texts.some((t) => t.includes('双脚约束冲突')), '画布绘制冲突标注');
check(texts.some((t) => t.includes('t=0.00') || texts.some((t) => t.startsWith('t='))), '时间轴绘制播放头 pill');

const status = byId.get('globalStatus')?.textContent ?? '';
check(/自带样张已加载/.test(status), `全局状态显示样张加载成功：${status.slice(0, 60)}…`);

if (failures > 0) {
  console.error(`\nsmoke-ui: ${failures} 项失败`);
  process.exit(1);
}
console.log('\nsmoke-ui: 浏览器产物引导与首帧渲染冒烟通过');

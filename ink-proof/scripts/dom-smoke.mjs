#!/usr/bin/env node
/**
 * DOM 冒烟测试（jsdom）：加载 index.html，用录制式 Canvas 2D 替身，
 * 导入编译后的 dist/app.js（与浏览器同一份入口），验证：
 * - 模块求值与 init() 绑定全部控件不抛错（id 缺失/接线错误会直接让 import 失败）；
 * - window.__INK_PROOF__ API 可用，seek/setBrush/setOverlay/loadText 正常；
 * - 按钮点击（播放/暂停、管线切换）、时间条 input、文件载入后 DOM 刷新正常。
 * 不验证真实栅格（那由 check:node / check:chrome 负责）。
 * 用法：npm run smoke:dom
 */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const sampleJson = readFileSync(join(root, 'samples', 'sample-ink.json'), 'utf8');

const dom = new JSDOM(html, { url: 'http://127.0.0.1:4180/', pretendToBeVisual: true });
const { window } = dom;

// ---- 全局桥接（app.js 以裸全局方式访问 document/window/...）----
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
let rafSeq = 1;
const rafTimers = new Map();
globalThis.requestAnimationFrame = (cb) => {
  const id = rafSeq++;
  const t = setTimeout(() => cb(performance.now()), 16);
  rafTimers.set(id, t);
  return id;
};
globalThis.cancelAnimationFrame = (id) => {
  const t = rafTimers.get(id);
  if (t) clearTimeout(t);
  rafTimers.delete(id);
};

// ---- 录制式 Canvas 2D 替身（每个 canvas 一个实例，canvas 指回元素）----
class MockCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this._fillStyle = '#000';
    this._strokeStyle = '#000';
    this._globalAlpha = 1;
    this._lineWidth = 1;
  }
  setTransform(...a) { this.calls.push(['setTransform', ...a]); }
  clearRect(...a) { this.calls.push(['clearRect', ...a]); }
  save() { this.calls.push(['save']); }
  restore() { this.calls.push(['restore']); }
  beginPath() { this.calls.push(['beginPath']); }
  moveTo(...a) { this.calls.push(['moveTo', ...a]); }
  lineTo(...a) { this.calls.push(['lineTo', ...a]); }
  closePath() { this.calls.push(['closePath']); }
  fill() { this.calls.push(['fill']); }
  stroke() { this.calls.push(['stroke']); }
  arc(...a) { this.calls.push(['arc', ...a]); }
  strokeRect(...a) { this.calls.push(['strokeRect', ...a]); }
  fillRect(...a) { this.calls.push(['fillRect', ...a]); }
  setLineDash() {}
  strokeText() {}
  fillText() {}
  drawImage(...a) { this.calls.push(['drawImage', a[0]?.constructor?.name ?? 'img']); }
  getImageData() { throw new Error('MockCtx 不支持 getImageData（DOM 冒烟不做像素校验）'); }
  get fillStyle() { return this._fillStyle; }
  set fillStyle(v) { this._fillStyle = v; }
  get strokeStyle() { return this._strokeStyle; }
  set strokeStyle(v) { this._strokeStyle = v; }
  get globalAlpha() { return this._globalAlpha; }
  set globalAlpha(v) { this._globalAlpha = v; }
  get lineWidth() { return this._lineWidth; }
  set lineWidth(v) { this._lineWidth = v; }
}
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return new MockCtx(this);
};

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

// ---- 导入应用入口（init() 在模块底部自动执行）----
await import(pathToFileURL(join(root, 'dist', 'app.js')).href);

const api = window.__INK_PROOF__;
check('应用暴露 __INK_PROOF__ API', !!api);
check('初始载入内置样例 6 笔', api?.getState().file.strokes.length === 6);
check('体检标记已生成', api?.getState().analysis.markers.length >= 8,
  `实际 ${api?.getState().analysis.markers.length}`);
check('侧栏统计已渲染', window.document.getElementById('file-stats').textContent.includes('6'));
check('体检数据行已渲染', window.document.getElementById('data-stats').textContent.includes('自交'));
check('问题列表条目数=聚类标记数',
  window.document.querySelectorAll('#issue-list .issue-item').length === api.getState().analysis.markers.length);
check('时间条范围覆盖样例时长', Number(window.document.getElementById('time-slider').max) > 6000);

// ---- API 交互 ----
api.seek(3000);
check('seek(3000) 后时间状态正确', Math.abs(api.getState().time - 3000) < 1);
api.setBrush({ maxWidth: 12, pipeline: 'segments' });
check('setBrush 生效并同步滑块', api.getState().brush.maxWidth === 12
  && window.document.getElementById('brush-maxWidth').value === '12');
check('管线切换到 segments', api.getState().brush.pipeline === 'segments');
api.setOverlay('points', false);
check('setOverlay 同步复选框', api.getState().overlays.points === false
  && window.document.getElementById('ov-points').checked === false);

// ---- DOM 事件：时间条 input ----
const slider = window.document.getElementById('time-slider');
slider.value = '2500';
slider.dispatchEvent(new window.Event('input', { bubbles: true }));
check('时间条 input 事件更新时间', Math.abs(api.getState().time - 2500) < 1);

// ---- DOM 事件：管线分段按钮 ----
const segBtn = window.document.querySelector('#pipeline-mode [data-pipeline="ribbon"]');
segBtn.click();
check('点击稳定 Ribbon 按钮切回 ribbon', api.getState().brush.pipeline === 'ribbon');

// ---- 播放/暂停按钮（rAF 用定时器替身）----
const playBtn = window.document.getElementById('btn-play');
playBtn.click();
check('点击播放进入 playing', api.getState().playing === true);
await new Promise((r) => setTimeout(r, 60));
playBtn.click();
check('再次点击暂停', api.getState().playing === false);

// ---- 通过 loadText 载入仓库里的样例 JSON（走完整解析→apply→UI）----
const ok = await api.loadText(sampleJson, 'sample-ink.json');
check('loadText 解析 samples/sample-ink.json 成功', ok === true);
check('载入后仍是 6 笔', api.getState().file.strokes.length === 6);
check('文件徽标更新', window.document.getElementById('file-badge').textContent.includes('sample-ink.json'));
check('解析无警告', window.document.getElementById('parse-warnings').hidden === true);

// ---- 无效文件不炸页面 ----
const okBad = await api.loadText('{"nope":true}', 'bad.json');
check('坏文件返回 false 且显示错误', okBad === false
  && window.document.getElementById('parse-warnings').className.includes('error'));

// 让 init 时调度的自检定时器跑完（其 getImageData 抛错被自检内部捕获）
await new Promise((r) => setTimeout(r, 700));

console.log(failures === 0 ? '\nDOM 冒烟全部通过' : `\nDOM 冒烟 ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);

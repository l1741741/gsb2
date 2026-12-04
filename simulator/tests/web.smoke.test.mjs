/**
 * 浏览器 app.js 的冒烟测试。
 *
 * 不引入 jsdom：app.js 用到的 DOM 面很窄，这里实现一个最小桩，
 * 足以驱动 init() → runPane() → renderPane() → runDiff() → 导出 CSV 的完整链路。
 * 渲染细节（像素、样式）仍需用 npm run demo 在真实浏览器中人工确认。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

class StubNode {
  children = [];
  listeners = new Map();
  dataset = {};
  hidden = false;
  className = '';
  innerHTML = '';
  textContent = '';
  value = '';
  clientWidth = 800;
  style = {};

  constructor(tagName = 'div') {
    this.tagName = tagName;
    const classes = new Set();
    this.classList = {
      add: (name) => { classes.add(name); this.className = [...classes].join(' '); },
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : force;
        if (on) classes.add(name); else classes.delete(name);
        this.className = [...classes].join(' ');
      },
      contains: (name) => classes.has(name),
    };
  }

  append(...kids) {
    this.children.push(...kids);
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const result = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
  scrollIntoView() {}
  click() {
    this.dispatch('click');
  }
}

function matches(node, selector) {
  if (selector.startsWith('[data-role="')) {
    return node.role === selector.slice(12, -2);
  }
  if (selector.startsWith('tr.')) return node.tagName === 'tr' && node.className.includes(selector.slice(3));
  if (selector.startsWith('#')) return node.id === selector.slice(1);
  if (selector.startsWith('button[')) {
    // 同时支持 button[data-action] 与 button[data-action="run"] 两种形式。
    const actionMatch = selector.match(/data-action(?:="(\w+)")?/);
    if (!actionMatch) return false;
    const wantedAction = actionMatch[1];
    const pane = selector.match(/data-pane="(\w+)"/)?.[1];
    return (
      node.tagName === 'button'
      && (wantedAction === undefined || node.dataset.action === wantedAction)
      && (!pane || node.dataset.pane === pane)
    );
  }
  return false;
}

class StubCanvas extends StubNode {
  width = 0;
  height = 0;
  constructor() {
    super('canvas');
  }
  getContext() {
    return new Proxy(
      {},
      {
        get: (target, prop) => {
          if (prop === 'canvas') return { width: this.width, height: this.height };
          if (prop in target) return target[prop];
          return typeof prop === 'string' ? () => {} : undefined;
        },
        set: (target, prop, value) => {
          target[prop] = value;
          return true;
        },
      },
    );
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 120 };
  }
}

function buildDom() {
  const byId = new Map();
  const make = (tag, id) => {
    const node = tag === 'canvas' ? new StubCanvas() : new StubNode(tag);
    if (id) {
      node.id = id;
      byId.set(id, node);
    }
    return node;
  };
  const body = make('body');
  const header = make('header');
  const runAll = make('button', 'run-all');
  const diffBtn = make('button', 'diff-btn');
  const banner = make('span', 'diff-banner');
  header.append(runAll, diffBtn, banner);
  const detail = make('aside', 'detail');
  const detailBody = make('div', 'detail-body');
  const detailClose = make('button', 'detail-close');
  detail.append(detailClose, detailBody);
  const panes = {};
  for (const id of ['A', 'B']) {
    const pane = make('section', `pane-${id}`);
    const configArea = make('textarea');
    configArea.role = 'config';
    const status = make('div');
    status.role = 'status';
    const stats = make('div');
    stats.role = 'stats';
    const timelines = make('div');
    timelines.role = 'timelines';
    const rows = make('tbody');
    rows.role = 'rows';
    const runButton = new StubNode('button');
    runButton.dataset = { action: 'run', pane: id };
    const exportButton = new StubNode('button');
    exportButton.dataset = { action: 'export', pane: id };
    pane.append(configArea, status, stats, timelines, rows, runButton, exportButton);
    body.append(pane);
    panes[id] = { pane, configArea, status, stats, timelines, rows, runButton, exportButton };
  }
  body.append(header, detail);
  return { body, byId, panes, detail };
}

test('页面初始化后两份结果自动推演，时间轴与事件表有内容', async () => {
  const dom = buildDom();
  const anchorCalls = [];
  const createElement = (tag) => {
    const node = tag === 'canvas' ? new StubCanvas() : new StubNode(tag);
    if (tag === 'a') {
      node.download = '';
      node.click = () => anchorCalls.push(node);
    }
    return node;
  };
  const collectAll = (selector) => {
    const result = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (matches(child, selector)) result.push(child);
        walk(child);
      }
    };
    walk(dom.body);
    return result;
  };
  globalThis.document = {
    getElementById: (id) => dom.byId.get(id) ?? null,
    createElement,
    querySelectorAll: collectAll,
  };
  globalThis.window = { devicePixelRatio: 1 };
  const downloads = [];
  globalThis.Blob = class {
    constructor(parts) {
      this.text = parts.join('');
    }
  };
  globalThis.URL = { createObjectURL: (blob) => { downloads.push(blob.text); return 'blob:x'; }, revokeObjectURL: () => {} };

  const appUrl = pathToFileURL(join(root, 'web', 'app.js')).href;
  await import(appUrl);
  // 等一个微任务周期让 init 完成。
  await new Promise((resolve) => queueMicrotask(resolve));

  assert.ok(dom.panes.A.status.className.includes('ok'));
  assert.ok(dom.panes.B.status.className.includes('ok'));
  // 两个面板都生成了路线时间轴画布与事件行。
  assert.ok(dom.panes.A.timelines.children.length > 0);
  assert.ok(dom.panes.B.rows.children.length > 0);
  const rowCountA = dom.panes.A.rows.children.length;
  const rowCountB = dom.panes.B.rows.children.length;
  assert.ok(rowCountA > 0 && rowCountB > 0);

  // 点击事件行会打开详情面板。
  dom.panes.A.rows.children[0].dispatch('click');
  assert.equal(dom.detail.hidden, false);
  assert.ok(dom.detail.children[1]?.innerHTML.includes('原计划节拍'));

  // 对比：不同种子通常存在差异，横幅必须给出第一处差异下标。
  dom.byId.get('diff-btn').dispatch('click');
  assert.ok(dom.byId.get('diff-banner').textContent.includes('差异'));

  // 导出 CSV：下载内容包含表头且事件数与结果一致。
  dom.panes.A.exportButton.dispatch('click');
  assert.equal(anchorCalls.length, 1);
  const csv = downloads[0];
  assert.ok(csv.startsWith('﻿seq,tick,kind'));
  assert.equal(csv.trim().split('\n').length - 1, rowCountA);

  // 非法配置在状态区显示带路径的校验错误，而不是抛异常。
  dom.panes.A.configArea.value = '{ "seed": 1 }';
  dom.panes.A.runButton.dispatch('click');
  assert.ok(dom.panes.A.status.className.includes('error'));
  assert.ok(dom.panes.A.status.textContent.includes('horizon'));
});

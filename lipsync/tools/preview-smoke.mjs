#!/usr/bin/env node
// 预览 bundle 的 DOM 级冒烟测试：
// jsdom 提供文档，Canvas 2D 用记录桩替代，fetch 读本地 data/ 文件。
// 沙箱里无法启动真实浏览器，此测试保证应用初始化、逐帧、切镜头、切帧率路径可用。
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = await readFile(path.join(root, 'preview/index.html'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost:4190/preview/index.html?fps=24', runScripts: 'outside-only' });
const { window } = dom;

// Canvas 2D 桩：记录调用，方法全部空实现
function makeCtxStub() {
  return new Proxy(
    { calls: [] },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return (...args) => {
          target.calls.push([String(prop), ...args]);
        };
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    },
  );
}
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return makeCtxStub();
};

// fetch 桩：只服务 data/ 下的本地文件
window.fetch = async (url) => {
  const name = url.replace(/^.*?\.\.\//, '');
  const body = await readFile(path.join(root, name), 'utf8');
  return { json: async () => JSON.parse(body) };
};

globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLCanvasElement = window.HTMLCanvasElement;
globalThis.URLSearchParams = window.URLSearchParams;
globalThis.fetch = window.fetch;
globalThis.setInterval = (fn) => setInterval(fn, 100000); // 播放测试不真正计时

await import(path.join(root, 'preview/app.bundle.js'));

const $ = (sel) => document.querySelector(sel);
const text = (sel) => $(sel).textContent;

// 1. 初始化：24fps、第 0 帧、同源核对表 7 行（7 个 viseme）
assert.equal(text('#fps-title'), '24 fps 预览');
assert.match(text('#info'), /帧号[\s\S]*0 \/ 64/);
assert.match(text('#info'), /帧率[\s\S]*24 fps/);
assert.equal(document.querySelectorAll('#diff tbody tr').length, 7);
assert.match(text('#diff'), /差值/);
// 源轨 0ms 主导 A
assert.match(text('#info'), /主导口型[\s\S]*A/);
console.log('ok 1: 初始化渲染第 0 帧，权重核对表 7 行');

// 2. 逐帧前进/后退，帧号与时间按 1000/24 变化
$('#next-frame').click();
assert.match(text('#info'), /帧号[\s\S]*1 \/ 64/);
assert.match(text('#info'), /本地时间[\s\S]*41\.667 ms/);
$('#prev-frame').click();
assert.match(text('#info'), /帧号[\s\S]*0 \/ 64/);
console.log('ok 2: 逐帧前后查看，帧时间 = 帧号×1000/24');

// 3. 切到穿重音切点镜头：第 0 帧必须显示闭唇锁
const scope = $('#scope-select');
scope.value = 'shot-cut-through-accent';
scope.dispatchEvent(new window.Event('change'));
assert.match(text('#info'), /源轨道时间[\s\S]*1450\.000 ms/);
assert.match(text('#info'), /闭唇锁[\s\S]*是/);
assert.match(text('#report'), /合唇窗 4 个/);
// 同源核对差值列应全部为 0
const badRows = document.querySelectorAll('#diff tbody tr.bad').length;
assert.equal(badRows, 0);
console.log('ok 3: 穿重音镜头首帧闭唇锁 M=1，同源权重差值全 0');

// 4. 切 60fps：帧数与帧时间规则变化
const fps = $('#fps-select');
fps.value = '60';
fps.dispatchEvent(new window.Event('change'));
assert.match(text('#info'), /60 fps（共 27 帧）/);
assert.match(text('#info'), /帧号[\s\S]*0 \/ 26/);
$('#next-frame').click();
assert.match(text('#info'), /本地时间[\s\S]*16\.667 ms/);
assert.match(text('#info'), /源轨道时间[\s\S]*1466\.667 ms/);
console.log('ok 4: 切 60fps 后同一镜头 27 帧，帧时间 = 帧号×1000/60');

// 5. 跳转：输入本地时间 100ms 应落在对应帧
$('#jump-ms').value = '100';
$('#jump-ms').dispatchEvent(new window.Event('change'));
assert.match(text('#info'), /帧号[\s\S]*6 \/ 26/); // floor(100*60/1000)=6
console.log('ok 5: 按时间跳转定位到正确帧号');

// 6. 缺标签/未知标签标记显示
assert.match(text('#report'), /s14（缺标签/);
assert.match(text('#report'), /s15（未知标签 X/);
console.log('ok 6: 缺标签与未知标签回退在界面标出');

console.log('\n预览冒烟测试全部通过');

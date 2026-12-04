#!/usr/bin/env node
// 浏览器冒烟验证（需本机 Chrome；可选 CHROME_BIN 指定路径）。
// 启动无头 Chrome（随机调试端口 + 独立 profile）-> CDP -> 注入错误收集 ->
// 加载页面 -> 检查控制台错误 -> 点击画布验证像素检查面板 -> 切换场景 ->
// 打乱实例顺序 -> 超限标记 -> 截图。用法：node scripts/browser-smoke.mjs
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const shotDir = join(root, 'output');
mkdirSync(shotDir, { recursive: true });

const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://127.0.0.1:4180/';
const profileDir = join(process.env.TMPDIR || '/tmp', `proofing-chrome-${process.pid}`);
rmSync(profileDir, { recursive: true, force: true });

const errors = [];
let chrome;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function readDebugPort(retries = 60) {
  const portFile = join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < retries; i++) {
    try {
      const txt = readFileSync(portFile, 'utf8');
      const port = Number(txt.split('\n')[0].trim());
      if (port) return port;
    } catch { /* 等待文件 */ }
    await sleep(250);
  }
  throw new Error('未读到 DevToolsActivePort');
}

function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const eventHandlers = [];
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP: ${msg.error.message}`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const h of eventHandlers) h(msg);
    }
  });
  async function send(method, params = {}) {
    await ready;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  return { send, onEvent: (h) => eventHandlers.push(h), close: () => ws.close() };
}

async function evalJs(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error(`页面求值异常: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  }
  return r.result.value;
}

async function waitForText(cdp, selector, predicate, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await evalJs(cdp, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e ? e.textContent : ''; })()`);
    if (predicate(v)) return v;
    await sleep(300);
  }
  const state = await evalJs(cdp, `JSON.stringify({ badge: document.querySelector('#badgeTL')?.textContent, errs: window.__errs })`).catch(() => '{}');
  throw new Error(`等待 ${selector} 条件超时；页面状态=${state}`);
}

async function screenshot(cdp, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const path = join(shotDir, name);
  writeFileSync(path, Buffer.from(data, 'base64'));
  console.log(`  截图 -> ${path}`);
}

async function main() {
  chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  chrome.stderr.on('data', () => { /* 静音；错误以 CDP 为准 */ });

  const port = await readDebugPort();
  console.log(`  CDP 端口=${port}`);
  await sleep(300);
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('未找到页面 target: ' + JSON.stringify(list.map((t) => t.url)));
  const cdp = cdpClient(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');

  cdp.onEvent((msg) => {
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push('page exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && !/favicon|crashpad/i.test(msg.params.entry.text)) {
      errors.push('log: ' + msg.params.entry.text);
    }
  });

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__errs=[];window.addEventListener("error",e=>window.__errs.push(String(e.message)+" @ "+(e.filename||"")+":"+(e.lineno||"")));window.addEventListener("unhandledrejection",e=>window.__errs.push("rej: "+String(e.reason&&e.reason.stack||e.reason)));',
  });

  console.log('0) 导航到校样页…');
  await cdp.send('Page.navigate', { url: APP_URL });

  console.log('1) 等待默认场景（交叉板）渲染…');
  await waitForText(cdp, '#badgeTL', (t) => t.includes('场景一') && !t.includes('加载中'));
  await sleep(2500);
  const pageErrs = await evalJs(cdp, 'window.__errs');
  if (Array.isArray(pageErrs) && pageErrs.length) errors.push(...pageErrs.map((e) => 'window.error: ' + e));
  const canvasLen = await evalJs(cdp, `document.querySelector('#view').toDataURL('image/png').length`);
  console.log(`  view PNG dataURL 长度=${canvasLen}，页面错误=${pageErrs?.length ?? 0}`);
  if (canvasLen < 5000) throw new Error('画布似乎为空');
  if (errors.length) throw new Error('页面存在脚本错误: ' + errors.join(' | '));
  await screenshot(cdp, 'smoke-1-cross.png');

  console.log('2) 点击画布中心附近（交线处），检查像素面板…');
  const rect = await evalJs(cdp, `(() => { const r = document.querySelector('#view').getBoundingClientRect(); return { x:r.x, y:r.y, w:r.width, h:r.height }; })()`);
  const clickX = rect.x + rect.w * 0.5;
  const clickY = rect.y + rect.h * 0.46;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickX, y: clickY, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickX, y: clickY, button: 'left', clickCount: 1 });
  await sleep(900);
  const layerCards = await evalJs(cdp, `document.querySelectorAll('.layer-card').length`);
  const hex = await evalJs(cdp, `document.querySelector('.swatch-meta .hex')?.textContent || ''`);
  const exportDisabled = await evalJs(cdp, `document.querySelector('#btnExportJson').disabled`);
  const consistency = await evalJs(cdp, `document.querySelector('.consistency')?.textContent || ''`);
  console.log(`  层卡片=${layerCards}，最终色=${hex}，导出禁用=${exportDisabled}`);
  console.log(`  一致性: ${consistency.slice(0, 120)}`);
  if (layerCards < 2) throw new Error('交线像素应至少列出红/蓝两个层');
  if (exportDisabled !== false) throw new Error('选中像素后导出 JSON 按钮应可用');
  if (!/完全一致/.test(consistency)) throw new Error('应显示缓冲像素一致性确认');
  await screenshot(cdp, 'smoke-2-pick.png');

  console.log('3) 切换到「不透明遮挡」场景…');
  await evalJs(cdp, `document.querySelector('.scene-card[data-scene="opaque-occluder"]').click()`);
  await waitForText(cdp, '#badgeTL', (t) => t.includes('场景二'));
  await sleep(3000);
  const meta2 = await evalJs(cdp, `document.querySelector('#sceneMeta').innerText`);
  console.log(`  元信息: ${meta2.replace(/\n/g, ' / ')}`);
  await screenshot(cdp, 'smoke-3-opaque.png');

  console.log('4) 打乱实例顺序，验证像素哈希一致…');
  await evalJs(cdp, `document.querySelector('#btnReorder').click()`);
  const status = await waitForText(cdp, '#reorderStatus', (t) => t.includes('一致') || t.includes('不一致'));
  console.log(`  重排状态: ${status}`);
  if (!status.includes('一致')) throw new Error('顺序无关验证未通过: ' + status);

  console.log('5) 切换超限标记叠加（cap=1）…');
  await evalJs(cdp, `(() => { const c = document.querySelector('#capRange'); c.value='1'; c.dispatchEvent(new Event('input', {bubbles:true})); const o=document.querySelector('#overlaySelect'); o.value='overcap'; o.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await sleep(4000);
  const badgeTR = await evalJs(cdp, `(() => { const b=document.querySelector('#badgeTR'); return { hidden: b.hidden, text: b.textContent }; })()`);
  console.log(`  超限角标: hidden=${badgeTR.hidden} text=${badgeTR.text}`);
  if (badgeTR.hidden || !/超过上限/.test(badgeTR.text)) throw new Error('cap=1 时应显示超限角标');
  await screenshot(cdp, 'smoke-4-overcap.png');

  console.log('6) 切换到近距双层（正交）…');
  await evalJs(cdp, `document.querySelector('.scene-card[data-scene="near-layers"]').click()`);
  await waitForText(cdp, '#badgeTL', (t) => t.includes('场景三'));
  await sleep(2800);
  const camMode = await evalJs(cdp, `document.querySelector('#camMode .seg.active')?.textContent`);
  const histBars = await evalJs(cdp, `document.querySelectorAll('.hist-bar').length`);
  console.log(`  镜头模式=${camMode}，直方图柱=${histBars}`);
  await screenshot(cdp, 'smoke-5-near.png');

  const finalErrs = await evalJs(cdp, 'window.__errs');
  if (Array.isArray(finalErrs) && finalErrs.length) errors.push(...finalErrs.map((e) => 'window.error: ' + e));
  console.log('\n浏览器冒烟完成，累计错误：' + errors.length);
  for (const e of errors.slice(0, 10)) console.log('  ERROR>', e);
  if (errors.length) process.exitCode = 1;
  else console.log('SMOKE OK');
  cdp.close();
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e);
  process.exitCode = 1;
}).finally(() => {
  if (chrome) { try { chrome.kill('SIGKILL'); } catch { /* */ } }
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* */ }
  setTimeout(() => process.exit(process.exitCode || 0), 800);
});

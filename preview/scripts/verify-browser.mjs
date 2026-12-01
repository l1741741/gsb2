#!/usr/bin/env node
// 浏览器冒烟/交互验证：用本机 Chromium（Playwright 缓存或 Google Chrome）以 CDP 驱动
// 打包后的 index.html（file://），自动切换场景/视口/拖动/导出，并截图到 $TMPDIR。
// 用法：node scripts/verify-browser.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '..');
const url = 'file://' + join(repoRoot, 'index.html');
const shotDir = join(process.env.TMPDIR || tmpdir(), 'camera-preview-shots');
mkdirSync(shotDir, { recursive: true });

const candidates = [
  process.env.CHROME_BIN,
  join(process.env.HOME, 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
  join(process.env.HOME, 'Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const bin = candidates.find((p) => existsSync(p));
if (!bin) {
  console.error('未找到 Chrome/Chromium，设置 CHROME_BIN 后重试');
  process.exit(64);
}
const port = 9333;
const profileDir = join(process.env.TMPDIR || tmpdir(), 'cdp-camera-preview');
const chrome = spawn(bin, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-extensions',
  '--remote-debugging-port=' + port,
  '--user-data-dir=' + profileDir,
  '--window-size=1600,1000',
  '--force-device-scale-factor=1',
  url,
], { stdio: ['ignore', 'pipe', 'pipe'] });
let chromeStderr = '';
chrome.stderr.on('data', (d) => { chromeStderr += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDevTools() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('DevTools 未启动。stderr:\n' + chromeStderr.slice(-2000));
}

await waitForDevTools();
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === 'page' && t.url.includes('index.html')) ?? targets.find((t) => t.type === 'page');
if (!page) throw new Error('未找到页面 target: ' + JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url }))));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });

let msgId = 0;
const pending = new Map();
const events = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  } else if (msg.method) {
    events.push(msg);
  }
});
function send(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
  }
  return r.result.value;
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const path = join(shotDir, name);
  writeFileSync(path, Buffer.from(r.data, 'base64'));
  console.log('  screenshot ->', path);
}

const consoleErrors = [];
await send('Runtime.enable');
await send('Page.enable');
await send('Log.enable');
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push('exception: ' + (msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text));
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    consoleErrors.push('log: ' + msg.params.entry.text);
  }
});

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ::  ' + JSON.stringify(detail).slice(0, 300) : ''}`);
}

try {
  await sleep(1800);

  const initial = await evalJs(`(() => ({
    fatalHidden: document.getElementById('fatal').classList.contains('hidden'),
    fatalText: document.getElementById('fatal').textContent,
    planCards: document.querySelectorAll('.plan-card').length,
    selectOptions: document.querySelectorAll('#scene-select option').length,
    badgePlan: document.getElementById('badge-plan').textContent,
    canvasW: document.getElementById('view').width,
    canvasH: document.getElementById('view').height,
    warnItems: document.querySelectorAll('#warn-list li').length,
    poseHasPos: document.getElementById('pose-readout').textContent.includes('位置'),
  }))()`);
  check('初始加载场景一且无致命错误', initial.fatalHidden && initial.planCards === 2 && initial.poseHasPos, initial);
  await shot('01-scene1-external.png');

  await evalJs(`document.querySelector('#view-mode button[data-mode="split"]').click()`);
  await sleep(500);
  const split = await evalJs(`(() => ({ activeMode: document.querySelector('#view-mode button.active')?.dataset.mode, fatalHidden: document.getElementById('fatal').classList.contains('hidden') }))()`);
  check('双视口切换', split.activeMode === 'split' && split.fatalHidden, split);
  await shot('02-split.png');

  // 导出场景一 t=7
  await evalJs(`(() => { const t=document.getElementById('export-time'); t.value='7'; document.getElementById('btn-export').click(); })()`);
  await sleep(200);
  const exp1 = await evalJs(`(() => {
    const pre=document.getElementById('export-json');
    let parsed=null; try { parsed=JSON.parse(pre.textContent); } catch {}
    return { visible: !pre.classList.contains('hidden'), schema: parsed?.schema, pos: parsed?.position, quatLen: parsed?.orientation?.quaternion?.length, errHidden: document.getElementById('export-error').classList.contains('hidden') };
  })()`);
  check('导出指定时刻姿态 JSON', exp1.visible && exp1.schema === 'camera-pose/v1' && exp1.quatLen === 4 && exp1.errHidden, exp1);

  // 越界导出
  await evalJs(`(() => { const t=document.getElementById('export-time'); t.value='99'; document.getElementById('btn-export').click(); })()`);
  await sleep(200);
  const oor = await evalJs(`(() => ({ shown: !document.getElementById('export-error').classList.contains('hidden'), text: document.getElementById('export-error').textContent }))()`);
  check('时间越界有清楚错误', oor.shown && /超出方案时间范围/.test(oor.text), oor.text.slice(0, 160));

  // 场景三：退化
  await evalJs(`(() => { const s=document.getElementById('scene-select'); s.value='03-up-degeneracy'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await sleep(900);
  const s3 = await evalJs(`(() => ({
    fatalHidden: document.getElementById('fatal').classList.contains('hidden'),
    planCards: document.querySelectorAll('.plan-card').length,
    warnTexts: [...document.querySelectorAll('#warn-list li')].map((li)=>li.textContent.slice(0,80)),
    badgeReli: document.getElementById('badge-reli').textContent,
  }))()`);
  check('场景三加载并提示不可靠区段', s3.fatalHidden && s3.planCards === 1 && s3.warnTexts.some((t) => t.includes('不可靠区段')), { count: s3.warnTexts.length, badge: s3.badgeReli });
  await shot('03-scene3-degeneracy.png');

  await evalJs(`(() => { const t=document.getElementById('export-time'); t.value='6.6'; document.getElementById('btn-export').click(); })()`);
  await sleep(200);
  const exp3 = await evalJs(`(() => { const p=JSON.parse(document.getElementById('export-json').textContent); return { reliable: p.reliability.reliable, reasons: p.reliability.reasons, pitch: p.orientation.eulerDeg.pitchDeg }; })()`);
  check('场景三 t=6.6 导出标记 up-parallel', exp3.reliable === false && exp3.reasons.includes('up-parallel'), exp3);

  // 场景二：暂停拖动对齐
  await evalJs(`(() => { const s=document.getElementById('scene-select'); s.value='02-pause-hold'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await sleep(900);
  await evalJs(`document.querySelector('#view-mode button[data-mode="external"]').click()`);
  await evalJs(`(() => { const sl=document.getElementById('time-slider'); sl.value='509'; sl.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await sleep(400);
  const pause = await evalJs(`(() => ({ cur: document.getElementById('time-cur').textContent, phase: document.getElementById('badge-phase').textContent, fatalHidden: document.getElementById('fatal').classList.contains('hidden') }))()`);
  check('拖到长停顿中段显示保持', pause.fatalHidden && Number(pause.cur) > 10.5 && Number(pause.cur) < 13 && /停顿/.test(pause.phase), pause);
  await shot('04-scene2-pause.png');

  await evalJs(`document.querySelector('#wrap-mode button[data-wrap="jump"]').click()`);
  const wrapBtn = await evalJs(`document.querySelector('#wrap-mode button[data-wrap="jump"]').classList.contains('active')`);
  check('循环方式可切换', wrapBtn);

  // 场景三机位视角
  await evalJs(`(() => { const s=document.getElementById('scene-select'); s.value='03-up-degeneracy'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await sleep(700);
  await evalJs(`document.querySelector('#view-mode button[data-mode="pov"]').click()`);
  await evalJs(`(() => { const sl=document.getElementById('time-slider'); sl.value='300'; sl.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await sleep(500);
  const pov = await evalJs(`(() => ({ mode: document.querySelector('#view-mode button.active')?.dataset.mode, fatalHidden: document.getElementById('fatal').classList.contains('hidden'), hud: document.querySelector('canvas') ? 'ok' : 'no' }))()`);
  check('机位视角模式', pov.mode === 'pov' && pov.fatalHidden, pov);
  await shot('05-scene3-pov.png');

  // 画布非空白像素抽查
  const pixels = await evalJs(`(() => {
    const c=document.getElementById('view'); const ctx=c.getContext('2d');
    const d=ctx.getImageData(0,0,c.width,c.height).data;
    let lit=0; const step=4*137;
    for (let i=0;i<d.length;i+=step){ if (d[i]+d[i+1]+d[i+2] > 120) lit++; }
    return { lit, sampled: Math.floor(d.length/step) };
  })()`);
  check('画布有实际绘制内容', pixels.lit > 200, pixels);

  await sleep(300);
} catch (err) {
  console.error('验证脚本异常:', err.message);
  results.push({ name: 'script', ok: false, detail: err.message });
} finally {
  await sleep(200);
  const hardErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource/i.test(e));
  console.log('\n控制台错误 (' + hardErrors.length + '):');
  for (const e of hardErrors.slice(0, 20)) console.log('  !', e.slice(0, 300));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过；截图目录 ${shotDir}`);
  ws.close();
  chrome.kill('SIGTERM');
  setTimeout(() => process.exit(failed.length || hardErrors.length ? 1 : 0), 500);
}

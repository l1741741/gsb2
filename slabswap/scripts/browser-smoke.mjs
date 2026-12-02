// 真实浏览器冒烟（零依赖）：用本机 Chrome 的 CDP 接口加载游戏页面，
// 通过真实 KeyboardEvent 跑通两道关卡、撤销继续与回放，并验证 file:// 单文件版。
// 运行：npm run smoke:browser [baseUrl]
//   默认先启动 node server.mjs 并访问 http://127.0.0.1:4199/
//   也可传 URL，例如 http://127.0.0.1:4180/ 或 file:///.../standalone.html

import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const BASE = process.argv[2] ?? `http://127.0.0.1:${PORT}/`;
const CDP_PORT = 9453;
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'google-chrome',
  'chromium',
];

const L1 = ['down', 'down', 'right', 'swap',
  'down', 'down', 'down', 'right', 'right', 'right', 'right', 'right', 'up', 'swap',
  'down', 'right'];
const L2 = ['down', 'down', 'down', 'down', 'down', 'right', 'swap',
  'left', 'up', 'up', 'up', 'up',
  'right', 'right', 'right',
  'up', 'right', 'down', 'down',
  'left', 'down', 'down', 'down', 'down', 'swap',
  'right', 'up', 'up', 'up', 'right', 'right', 'down', 'down', 'right', 'right', 'right'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fetchJson = async (url, options) => (await fetch(url, options)).json();

async function waitForDevTools(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw new Error(`DevTools 未就绪：${lastError?.message}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.eventListener = null;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (event) => reject(new Error(`WebSocket 错误 ${event.message ?? ''}`)));
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.method ?? ''})`));
        else resolve(msg.result);
      } else if (msg.method && this.eventListener) {
        this.eventListener(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return this.ready.then(() => new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    }));
  }

  onEvent(fn) { this.eventListener = fn; }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(`页面异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function resolveChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate.includes('/')) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  throw new Error('未找到 Chrome/Chromium');
}

const failures = [];
const consoleErrors = [];
const pageErrors = [];
const check = (name, condition, detail = '') => {
  console.log(`${condition ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures.push(`${name} ${detail}`);
};

// 仅当访问默认本地地址时，由脚本自己起静态服务。
let server = null;
if (BASE.includes(`127.0.0.1:${PORT}`)) {
  server = spawn(process.execPath, [join(ROOT, 'server.mjs'), String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/`);
      if (res.ok) break;
    } catch { await sleep(120); }
  }
}

const profileDir = mkdtempSync(join(tmpdir(), 'slabswap-chrome-'));
const chrome = spawn(resolveChrome(), [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-extensions',
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-allow-origins=*',
  `--user-data-dir=${profileDir}`,
  '--window-size=1440,1000',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });
chrome.stderr.on('data', () => { /* Chrome 噪声忽略，页面错误经 CDP 收集 */ });

let cdp;
const shotDir = tmpdir();
try {
  await waitForDevTools();
  const targets = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json`);
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('没有可用的 page target');
  cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  cdp.onEvent((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (!/favicon|Failed to load resource/i.test(text)) consoleErrors.push(text);
    }
  });

  const driveKeys = async (labels) => cdp.evaluate(`(async () => {
    const keyFor = (l) => l === 'swap' ? ' ' : ({ up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' })[l];
    for (const label of ${JSON.stringify(labels)}) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: keyFor(label), bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
    }
    return window.__SLABSWAP__.getState();
  })()`);

  const screenshot = async (name) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const path = join(shotDir, name);
    writeFileSync(path, Buffer.from(shot.data, 'base64'));
    console.log(`  截图：${path}`);
  };

  // ---- 1. 加载页面 ---------------------------------------------------------
  await cdp.send('Page.navigate', { url: BASE });
  await sleep(1600);
  const hookOk = await cdp.evaluate('Boolean(window.__SLABSWAP__)');
  check('游戏页面加载且 __SLABSWAP__ 钩子存在', hookOk === true);
  const canvasSize = await cdp.evaluate('(() => { const c = document.querySelector("#board"); return { w: c.width, h: c.height }; })()');
  check('Canvas 已按关卡尺寸分配像素', canvasSize.w > 100 && canvasSize.h > 100, JSON.stringify(canvasSize));
  check('加载阶段无页面异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('加载阶段无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '));
  await screenshot('slabswap-01-home.png');

  // ---- 2. 第一关：真实键盘事件通关 + 撤销继续 + 回放 -----------------------
  const l1State = await driveKeys(L1);
  check('第一关键盘序列通关', l1State.won === true && l1State.turn === 16, JSON.stringify(l1State.player));
  await screenshot('slabswap-02-l1-win-board.png');
  await sleep(500);
  await screenshot('slabswap-03-l1-victory.png');

  await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true }))`);
  await sleep(120);
  const undone = await cdp.evaluate('window.__SLABSWAP__.getState()');
  check('Z 撤销最后一步：回合 15 且不再胜利', undone.turn === 15 && undone.won === false, `turn=${undone.turn}`);
  await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`);
  await sleep(120);
  const rewon = await cdp.evaluate('window.__SLABSWAP__.getState()');
  check('撤销后按方向键从同一回合重新通关', rewon.won === true && rewon.turn === 16);

  await cdp.evaluate('window.__SLABSWAP__.startLiveReplay()');
  let rp = null;
  const rpDeadline = Date.now() + 12000;
  while (Date.now() < rpDeadline) {
    await sleep(300);
    rp = await cdp.evaluate('window.__SLABSWAP__.getReplay()');
    if (rp && rp.index === rp.total && rp.playing === false) break;
  }
  check('浏览器内回放完整播完', rp && rp.index === L1.length && rp.playing === false, JSON.stringify(rp));
  await screenshot('slabswap-04-replay.png');
  await cdp.evaluate('window.__SLABSWAP__.exitReplay()');

  // ---- 3. 第二关：跨层重量机关 --------------------------------------------
  await cdp.evaluate('window.__SLABSWAP__.loadLevel(1)');
  await sleep(200);
  const l2State = await driveKeys(L2);
  check('第二关键盘序列通关', l2State.won === true && l2State.turn === 36, `turn=${l2State.turn} msg=${l2State.message}`);
  const box = l2State.boxes[0];
  check('第二关箱子留在下层机关 (5,4,layer1)', box && box.x === 5 && box.y === 4 && box.layer === 1,
    JSON.stringify(box));
  await screenshot('slabswap-05-l2-win-board.png');

  // ---- 4. file:// 单文件版（若默认地址是本地服务则额外验证） ----------------
  const standaloneUrl = `file://${join(ROOT, 'standalone.html')}`;
  await cdp.send('Page.navigate', { url: standaloneUrl });
  await sleep(1400);
  const standaloneHook = await cdp.evaluate('Boolean(window.__SLABSWAP__)');
  check('standalone.html 单文件版可在 file:// 下加载', standaloneHook === true);
  if (standaloneHook) {
    const prefix = await driveKeys(['down', 'down', 'right', 'swap']);
    check('单文件版中交换换层生效',
      prefix.player.layer === 1 && prefix.player.x === 2 && prefix.player.y === 3,
      JSON.stringify(prefix.player));
    await screenshot('slabswap-06-standalone.png');
  }

  check('全程无页面异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('全程无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '));
} catch (error) {
  failures.push(`冒烟脚本异常：${error.stack || error.message}`);
  console.error(error);
} finally {
  cdp?.close();
  chrome.kill();
  server?.kill();
}

console.log(`\n截图目录：${shotDir}（slabswap-01..06*.png）`);
if (failures.length > 0) {
  console.log(`\nBROWSER SMOKE FAILED (${failures.length})`);
  for (const f of failures) console.log(' -', f);
  process.exit(1);
}
console.log('BROWSER SMOKE OK');

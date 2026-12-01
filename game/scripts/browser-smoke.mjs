// 浏览器冒烟测试（零依赖）：用本机 Chrome 的 CDP 接口真实加载游戏页面，
// 验证模块加载无异常、画布点击链路、四个关卡 demo 通关、tests.html 全绿，并截图。
// 运行：node game/scripts/browser-smoke.mjs [baseUrl]
// 默认 http://127.0.0.1:4175/（先启动 game/server.mjs；也可传 file://.../standalone.html）。

import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] ?? 'http://127.0.0.1:4175/';
const CDP_PORT = 9451;
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'google-chrome',
  'chromium',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  return res.json();
}

async function waitForDevTools(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    } catch (e) {
      lastError = e;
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
      this.ws.addEventListener('error', (e) => reject(new Error(`WebSocket 错误 ${e.message ?? ''}`)));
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

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(fn) { this.eventListener = fn; }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(`页面异常: ${details.exception?.description ?? details.text}`);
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
function check(name, condition, detail = '') {
  console.log(`${condition ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures.push(`${name} ${detail}`);
}

const profileDir = mkdtempSync(join(tmpdir(), 'drill-chrome-'));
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
chrome.stderr.on('data', () => { /* Chrome 噪声日志忽略；页面错误通过 CDP 收集 */ });

let cdp;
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
      if (!/favicon/i.test(text)) consoleErrors.push(text);
    }
  });

  // ---- 1. 加载游戏首页 ----
  await cdp.send('Page.navigate', { url: BASE });
  await sleep(1800); // 模块加载 + 首帧
  const hasApp = await cdp.evaluate('Boolean(window.__drill)');
  check('游戏页面加载且 __drill 钩子存在', hasApp === true);
  check('加载阶段无页面异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('加载阶段无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '));

  // ---- 2. 真实鼠标点击：L1 甲组 (1,2) 点击相邻电池格 (1,3) 中心 ----
  const rect = await cdp.evaluate(`(() => {
    const c = document.querySelector('#board');
    const r = c.getBoundingClientRect();
    const app = window.__drill;
    return {
      left: r.left, top: r.top, width: r.width, height: r.height,
      logicalW: c.width / app.dpr, logicalH: c.height / app.dpr,
    };
  })()`);
  const clickX = rect.left + (96 / rect.logicalW) * rect.width;
  const clickY = rect.top + (224 / rect.logicalH) * rect.height;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clickX, y: clickY });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: clickX, y: clickY, button: 'left', buttons: 1, clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: clickX, y: clickY, button: 'left', buttons: 0, clickCount: 1,
  });
  await sleep(300);
  const afterClick = await cdp.evaluate(`(() => {
    const app = window.__drill;
    const a = app.session.state.teams.find(t => t.id === 'A');
    return { x: a.x, y: a.y, turn: app.session.state.turn };
  })()`);
  check('真实 Canvas 点击驱动移动（命中设备格→相邻移动）',
    afterClick.x === 1 && afterClick.y === 3 && afterClick.turn === 1,
    JSON.stringify(afterClick));

  const shot1 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(tmpdir(), 'drill-l1-click.png'), Buffer.from(shot1.data, 'base64'));

  // ---- 3. 逐关同步跑标准解法 ----
  const levelResults = await cdp.evaluate(`(async () => {
    const app = window.__drill;
    const out = [];
    for (let i = 0; i < 4; i++) {
      app.loadLevel(i);
      const s = app.runDemoFast();
      out.push({ id: app.level.id, status: s.status, turn: s.turn, energy: s.battery.energy });
      if (i === 2) {
        // L3 跑完后截图前留一帧
      }
    }
    return out;
  })()`);
  for (const r of levelResults) {
    check(`关卡 ${r.id} 浏览器内 demo 通关`, r.status === 'won', `turn=${r.turn} energy=${r.energy}`);
  }
  await sleep(500);
  const shotL4 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(tmpdir(), 'drill-l4-won.png'), Buffer.from(shotL4.data, 'base64'));

  // L3 截图（切到 L3 跑 demo）
  await cdp.evaluate(`window.__drill.loadLevel(2); window.__drill.runDemoFast();`);
  await sleep(400);
  const shotL3 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(tmpdir(), 'drill-l3-won.png'), Buffer.from(shotL3.data, 'base64'));

  check('交互全程无页面异常', pageErrors.length === 0, pageErrors.join(' | '));
  check('交互全程无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '));

  // ---- 4. 规则测试页 ----
  const testsUrl = new URL('tests.html', BASE).href;
  await cdp.send('Page.navigate', { url: testsUrl });
  let testDone = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    testDone = await cdp.evaluate('Boolean(window.__ruleTestDone)');
    if (testDone) break;
  }
  const testSummary = await cdp.evaluate(`(() => ({
    done: Boolean(window.__ruleTestDone),
    results: window.__ruleTestResults ?? [],
    summary: document.querySelector('#summary')?.textContent ?? '',
  }))()`);
  check('规则测试页运行完成', testSummary.done === true);
  const failedChecks = testSummary.results.filter((r) => !r.ok);
  check('浏览器规则检查全部通过', failedChecks.length === 0,
    failedChecks.map((r) => r.name).join('；'));
  console.log(`  规则页摘要：${testSummary.summary}`);
  const shotTests = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(tmpdir(), 'drill-tests.png'), Buffer.from(shotTests.data, 'base64'));
} catch (error) {
  failures.push(`冒烟脚本异常：${error.stack || error.message}`);
  console.error(error);
} finally {
  cdp?.close();
  chrome.kill();
}

console.log(`\n截图已写入 $TMPDIR：drill-l1-click.png / drill-l3-won.png / drill-l4-won.png / drill-tests.png`);
if (failures.length > 0) {
  console.log(`\nBROWSER SMOKE FAILED (${failures.length})`);
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
console.log('BROWSER SMOKE OK');

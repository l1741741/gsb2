#!/usr/bin/env node
/**
 * 端到端无头校验（需要本机 Chrome / Chromium）：
 * 1. 启动零依赖静态服务器；
 * 2. 用 Chrome 无头打开校样页，连接 CDP；
 * 3. 调用页面内 window.__INK_PROOF__.runSelfCheck()（真实 Canvas 像素断言）；
 * 4. 截图 UI，并导出 3×/4× 高分辨率图与关键区域裁剪，写入 $TMPDIR/ink-proof-verify/；
 * 5. 打印报告；自检全部通过则退出码 0。
 *
 * 用法：node scripts/headless-check.mjs
 * 可用 CHROME_BIN 指定浏览器路径。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import os from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const verifyDir = join(process.env.TMPDIR || os.tmpdir(), 'ink-proof-verify');
mkdirSync(verifyDir, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForUrl(url, { tries = 60, interval = 500 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404) return res;
    } catch {
      /* 尚未起来 */
    }
    await sleep(interval);
  }
  throw new Error(`等待 ${url} 超时`);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      readFileSync(p);
      return p;
    } catch {
      /* next */
    }
  }
  throw new Error('未找到 Chrome/Chromium，可用 CHROME_BIN 指定路径');
}

/** 极简 CDP 客户端（Node 22 内置 WebSocket 与 fetch） */
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.events = [];
    this.console = [];
    this.exceptions = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('CDP WebSocket 错误')));
      this.ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    });
  }

  onMessage(data) {
    const msg = JSON.parse(data.toString());
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP ${msg.method ?? ''} 错误: ${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
      this.console.push(`${msg.params.type}: ${text}`);
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      this.exceptions.push(d.exception?.description ?? d.text ?? 'exception');
    }
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: 120000,
    });
    if (r.exceptionDetails) {
      throw new Error(`页面脚本异常: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function saveDataUrl(name, dataUrl) {
  const b64 = dataUrl.startsWith('data:') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
  const out = join(verifyDir, name);
  writeFileSync(out, Buffer.from(b64, 'base64'));
  return out;
}

async function main() {
  const chromeBin = findChrome();
  const PORT = await freePort();
  const CDP_PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}/index.html`;
  console.log(`[check] Chrome: ${chromeBin}`);
  console.log(`[check] 端口: 服务器 ${PORT} / CDP ${CDP_PORT}`);
  console.log(`[check] 产物目录: ${verifyDir}`);

  const server = spawn(process.execPath, [join(root, 'serve.mjs'), String(PORT)], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on('data', (d) => process.stderr.write(`[server-err] ${d}`));

  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-device-scale-factor=1',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${join(verifyDir, 'chrome-profile')}`,
      '--window-size=1440,900',
      '--hide-scrollbars',
      BASE,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  chrome.stderr.on('data', (d) => {
    const s = d.toString();
    if (/DevTools listening|ERROR|error/i.test(s)) process.stderr.write(`[chrome] ${s}`);
  });

  let cdp;
  try {
    await waitForUrl(`http://127.0.0.1:${PORT}/`);
    console.log('[check] 静态服务器已就绪');
    await waitForUrl(`http://127.0.0.1:${CDP_PORT}/json/version`);
    await sleep(800);

    // 找到校样页 target
    let targets;
    for (let i = 0; i < 30; i++) {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.url.includes('index.html'));
      if (page?.webSocketDebuggerUrl) {
        cdp = new Cdp(page.webSocketDebuggerUrl);
        await cdp.connect();
        break;
      }
      await sleep(500);
    }
    if (!cdp) throw new Error('未找到 Chrome 页面 target / CDP websocket');

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 等待应用 API 就绪
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.eval('!!(window.__INK_PROOF__ && window.__INK_PROOF__.runSelfCheck)');
      if (ready) break;
      await sleep(250);
    }
    const apiReady = await cdp.eval('!!window.__INK_PROOF__');
    if (!apiReady) throw new Error('window.__INK_PROOF__ 未暴露，应用可能未加载（检查 dist/app.js 是否构建）');
    console.log('[check] 页面 API 就绪');

    // UI 截图
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const uiPath = saveDataUrl('ui-overview.png', shot.data);
    console.log(`[check] UI 截图: ${uiPath}`);

    // 运行像素自检
    console.log('[check] 运行页面内像素自检…');
    const report = await cdp.eval('window.__INK_PROOF__.runSelfCheck()');
    writeFileSync(join(verifyDir, 'selfcheck-report.json'), JSON.stringify(report, null, 2));
    for (const r of report.results) {
      console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.id} — ${r.name}`);
      console.log(`        ${r.detail}`);
    }
    if (cdp.console.length) {
      console.log('[check] 页面 console（末尾 10 条）:');
      for (const line of cdp.console.slice(-10)) console.log(`  ${line}`);
    }
    if (cdp.exceptions.length) {
      console.log('[check] 页面异常:');
      for (const e of cdp.exceptions) console.log(`  ${String(e).split('\n')[0]}`);
    }

    // 导出高分辨率图与关键区域裁剪（默认稳定 Ribbon 设置）
    const crops = await cdp.eval(`(async () => {
      const api = window.__INK_PROOF__;
      const ribbon3 = api.renderExportCanvas(3);
      const naive4 = api.renderExportCanvas(4, undefined, 'segments');
      const regions = {
        'crop-turn-ribbon-3x': { canvas: ribbon3, scale: 3, r: { x: 60, y: 105, w: 390, h: 190 } },
        'crop-loop-cross-ribbon-3x': { canvas: ribbon3, scale: 3, r: { x: 560, y: 270, w: 190, h: 130 } },
        'crop-junction-ribbon-3x': { canvas: ribbon3, scale: 3, r: { x: 60, y: 450, w: 540, h: 150 } },
        'crop-sparse-ribbon-3x': { canvas: ribbon3, scale: 3, r: { x: 580, y: 440, w: 200, h: 170 } },
        'crop-turn-naive-4x': { canvas: naive4, scale: 4, r: { x: 60, y: 105, w: 390, h: 190 } },
        'crop-cross-naive-4x': { canvas: naive4, scale: 4, r: { x: 560, y: 270, w: 190, h: 130 } },
      };
      const out = {};
      for (const [name, spec] of Object.entries(regions)) {
        const { canvas, scale, r } = spec;
        const c = document.createElement('canvas');
        c.width = Math.round(r.w * scale);
        c.height = Math.round(r.h * scale);
        const ctx = c.getContext('2d');
        ctx.drawImage(canvas, r.x * scale, r.y * scale, r.w * scale, r.h * scale, 0, 0, c.width, c.height);
        out[name] = c.toDataURL('image/png');
      }
      out['full-ribbon-2x'] = api.renderExportCanvas(2).toDataURL('image/png');
      return out;
    })()`);
    for (const [name, dataUrl] of Object.entries(crops)) {
      const p = saveDataUrl(`${name}.png`, dataUrl);
      console.log(`[check] 导出图: ${p}`);
    }

    cdp.close();
    const ok = report.ok && cdp.exceptions.length === 0;
    console.log(`[check] 结论: ${report.ok ? '自检全部通过' : '自检存在失败项'}；页面异常 ${cdp.exceptions.length} 个`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    try {
      process.kill(-chrome.pid, 'SIGTERM');
    } catch {
      chrome.kill('SIGTERM');
    }
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {
      server.kill('SIGTERM');
    }
    await sleep(300);
  }
}

main().catch((err) => {
  console.error('[check] 致命错误:', err);
  process.exitCode = 1;
});

#!/usr/bin/env node
// 可选的端到端验收：启动本地静态服务器 + 本机 Chrome（CDP），
// 驱动页面内 window.GlassLab 完成：
//   1) 6 材质 × 5 分辨率对比度扫描（断言排序与分离）
//   2) 边缘一致性自检（覆盖外像素零泄漏）
//   3) 双材质对照图导出（校验 PNG）
//   4) 保存页面截图与若干镜头帧到 $TMPDIR/glass-lab-check/
// 不依赖任何 npm 包（Node >= 22，内置 fetch / WebSocket）。
// 用法：node glass-lab/tools/browser-check.mjs   （可用 CHROME_BIN 指定浏览器）

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const OUT = path.join(process.env.TMPDIR || os.tmpdir(), 'glass-lab-check');
fs.mkdirSync(OUT, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

// --- 静态服务器（仓库根） ---------------------------------------------------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  let rel = decodeURIComponent(u.pathname);
  if (rel === '/') rel = '/glass-lab/index.html';
  const fp0 = path.normalize(path.join(ROOT, rel));
  let fp = fp0;
  try { if (fs.statSync(fp).isDirectory()) fp = path.join(fp0, 'index.html'); } catch { /* ignore */ }
  if (!fp.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] ?? 'application/octet-stream' });
    res.end(data);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/glass-lab/`;

// --- 找 Chrome ---------------------------------------------------------------
const candidates = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const chrome = candidates.find((f) => { try { return fs.existsSync(f); } catch { return false; } });
if (!chrome) {
  console.log('SKIP: 未找到 Chrome/Chromium；请设置 CHROME_BIN 后重试。');
  server.close();
  process.exit(0);
}

const profileDir = path.join(OUT, 'chrome-profile');
fs.rmSync(profileDir, { recursive: true, force: true });
const chromeArgs = [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-first-run-ui',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-crash-reporter',
  '--disable-breakpad',
  `--user-data-dir=${profileDir}`,
  '--remote-debugging-port=0',
  pageUrl,
];
const child = spawn(chrome, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
let devToolsWs = null;
const onData = (chunk) => {
  const s = chunk.toString();
  const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
  if (m && !devToolsWs) devToolsWs = m[1];
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, { timeout = 90000, interval = 500, label = 'condition' } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await predicate()) return true; } catch { /* retry */ }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}`);
}

// 等 DevTools 端口并找到页面 target
await waitFor(() => devToolsWs, { label: 'DevTools endpoint' });
const dbgUrl = new URL(devToolsWs);
const base = `http://${dbgUrl.host}`;
const targets = await waitFor(async () => {
  const res = await fetch(`${base}/json`);
  const list = await res.json();
  return Array.isArray(list) && list.some((t) => t.type === 'page' && t.url.includes('/glass-lab/')) ? list : null;
}, { label: 'page target' });
const pageTarget = targets.find((t) => t.type === 'page' && t.url.includes('/glass-lab/'));

// --- 极简 CDP 客户端 ---------------------------------------------------------
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('CDP WebSocket error')), { once: true });
});
let msgId = 0;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? 'exception');
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
});
function cdp(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evalJs(expression, { awaitPromise = true } = {}) {
  const r = await cdp('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true, timeout: 240000,
  });
  if (r.exceptionDetails) throw new Error('page eval error: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails));
  return r.result.value;
}

await cdp('Runtime.enable');
await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await cdp('Page.navigate', { url: pageUrl });

await waitFor(async () => {
  const ready = await evalJs('!!(window.GlassLab && window.GlassLab.ready === true)');
  return ready === true;
}, { timeout: 60000, label: 'GlassLab ready' });
const glError = await evalJs('window.GlassLab && window.GlassLab.error ? window.GlassLab.error : null');
if (glError) throw new Error('app init error: ' + glError);
await sleep(1500); // 让首帧与纹理上传完成

const report = { artifacts: [], checks: {}, consoleErrors };

function saveDataURL(dataUrl, filename) {
  const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error('not a png dataURL: ' + filename);
  const buf = Buffer.from(m[1], 'base64');
  const fp = path.join(OUT, filename);
  fs.writeFileSync(fp, buf);
  report.artifacts.push({ file: fp, bytes: buf.length });
  return buf;
}

// 1) 扫描
console.log('— running sweep (6 materials × 5 profiles) …');
const rows = await evalJs('window.GlassLab.runSweep()');
report.checks.sweepRowCount = rows.length;
const byKey = new Map(rows.map((r) => [`${r.materialId}/${r.profileId}`, r]));
const desk = ['none', 'clear', 'frost1', 'frost2', 'frost3', 'frost4'].map((id) => byKey.get(`${id}/desktop`));
report.desktop = desk.map((r) => ({ material: r.materialId, bw: Number(r.bw.toFixed(4)), mappingError: Number(r.checkerExpectedError.toFixed(2)) }));
console.table(report.desktop);

// 2) 边缘自检
console.log('— edge consistency check …');
const edge = await evalJs('window.GlassLab.runEdgeCheck()');
report.edge = edge;
console.log(edge);

// 3) 对照图导出（当前舞台视角 → 用 main 预设保证构图确定）
console.log('— export comparison …');
const compareUrl = await evalJs(`window.GlassLab.exportComparisonDataURL({materialA:'clear', materialB:'frost3', shotId:'main', width:1280, height:720})`);
const compareBuf = saveDataURL(compareUrl, 'compare-clear-vs-frost3.png');
const pngSig = compareBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
report.checks.comparePngSignature = pngSig;
report.checks.compareBytes = compareBuf.length;

// 4) 额外镜头帧 + 页面截图
for (const [name, args] of [
  ['frame-clear-main.png', { materialId: 'clear', shotId: 'main', width: 1280, height: 720 }],
  ['frame-frost4-edge.png', { materialId: 'frost4', shotId: 'edge', width: 1280, height: 720 }],
  ['frame-frost3-occlusion.png', { materialId: 'frost3', shotId: 'occlusion', width: 1280, height: 720 }],
]) {
  const url = await evalJs(`window.GlassLab.renderShotDataURL(${JSON.stringify(args)})`);
  saveDataURL(url, name);
}
const shot = await cdp('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(OUT, 'page-ui.png'), Buffer.from(shot.data, 'base64'));
report.artifacts.push({ file: path.join(OUT, 'page-ui.png') });

fs.writeFileSync(path.join(OUT, 'check-report.json'), JSON.stringify(report, null, 2));

// --- 断言 -------------------------------------------------------------------
const failures = [];
if (rows.length !== 30) failures.push(`sweep rows=${rows.length}, expected 30`);
if (desk.some((r) => !r)) failures.push('missing desktop rows');
else {
  const bw = desk.map((r) => r.bw);
  if (bw[0] < 0.95) failures.push(`none desktop bw=${bw[0]} < 0.95（映射/采样可能有误）`);
  for (let i = 1; i < bw.length; i++) {
    if (bw[i - 1] < bw[i] - 0.08) failures.push(`ordering violated at ${desk[i].material}: ${bw[i - 1]} vs ${bw[i]}`);
  }
  if (bw[2] - bw[5] < 0.25) failures.push(`frost1→frost4 separation ${(bw[2] - bw[5]).toFixed(3)} < 0.25`);
  const frostGaps = [bw[2] - bw[3], bw[3] - bw[4], bw[4] - bw[5]];
  if (Math.min(...frostGaps) < -0.08) failures.push(`frost ladder not monotonic: ${frostGaps.map((g) => g.toFixed(3)).join(', ')}`);
}
if (!edge.pass) failures.push(`edge check failed: leaks=${edge.leakPixels}`);
if (!pngSig) failures.push('export is not a valid PNG');
if (consoleErrors.length) report.consoleErrors = consoleErrors.slice(0, 10);

console.log('\n=== browser-check summary ===');
console.log('artifacts dir:', OUT);
console.log('report:', path.join(OUT, 'check-report.json'));
if (failures.length) {
  console.error('FAIL:\n - ' + failures.join('\n - '));
  child.kill();
  server.close();
  ws.close();
  process.exit(1);
}
console.log('PASS: sweep ordering/separation, edge zero-leak, PNG export.');
child.kill();
server.close();
ws.close();
process.exit(0);

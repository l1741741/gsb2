/**
 * 浏览器冒烟测试（可选，不包含在 `npm test` 的 node:test 集合中）。
 *
 * 用法：先 `npm run build`，再 `node tests/browser.smoke.mjs`
 * （或 `npm run test:browser`）。
 *
 * 它启动本地静态服务器 + 无头 Chromium，通过 CDP 驱动真实页面：
 *  - 验证页面无 JS 异常、Canvas 有实际像素输出与双机配色；
 *  - 通过 window.__craneYard.execute 走完整 UI 路径跑完两张内置方案；
 *  - 验证步数/DOM/胜利浮层/失败不耗步/回放面板；
 *  - 截图到 $TMPDIR 供人工查看。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const PORT = 4177;
const CDP_PORT = 9337;
const shotDir = process.env.TMPDIR ?? '/tmp';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);
    const pathname = decodeURIComponent(url.pathname);
    const filePath = path.join(projectRoot, pathname === '/' ? 'index.html' : pathname);
    if (!filePath.startsWith(projectRoot)) {
      response.writeHead(403);
      response.end('forbidden');
      return;
    }
    fs.stat(filePath, (error, stat) => {
      if (error || !stat.isFile()) {
        response.writeHead(404);
        response.end('not found');
        return;
      }
      response.writeHead(200, { 'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      fs.createReadStream(filePath).pipe(response);
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

function findChrome() {
  const home = process.env.HOME ?? '';
  const candidates = [
    `${home}/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
    `${home}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

async function connectCdp(port) {
  const started = Date.now();
  let targets = [];
  while (Date.now() - started < 8000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      targets = await response.json();
      if (targets.some((t) => t.type === 'page')) break;
    } catch {
      /* 浏览器还没起来 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('CDP 未发现页面目标');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('CDP WebSocket 打开失败'));
  });
  let nextId = 0;
  const pending = new Map();
  const events = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      events.push(message);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return {
    send,
    events,
    close: () => socket.close(),
  };
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(`页面脚本异常: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value;
}

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`  ✓ ${name}`);
  else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function screenshot(client, name) {
  const shot = await client.send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(shotDir, `${name}.png`);
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log(`  📸 截图 ${out}`);
}

const server = await startServer();
const chromePath = findChrome();
if (!chromePath) {
  server.close();
  console.log('未找到 Chrome / Playwright Chromium，跳过浏览器冒烟（引擎与构建测试已覆盖逻辑）。');
  process.exit(0);
}
console.log(`使用浏览器: ${chromePath}`);

const profileDir = fs.mkdtempSync(path.join(shotDir, 'crane-smoke-'));
const isHeadlessShell = chromePath.includes('chrome-headless-shell');
const browser = spawn(
  chromePath,
  [
    `--user-data-dir=${profileDir}`,
    `--disk-cache-dir=${path.join(profileDir, 'cache')}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    // 本会话的 Seatbelt 沙箱会阻止 Chromium 多进程 Mach 会合端口；
    // --single-process 让无头 shell 可在沙箱内启动并开放 CDP。
    '--single-process',
    '--hide-crash-restore-bubble',
    '--window-size=1440,1000',
    `--remote-debugging-port=${CDP_PORT}`,
    ...(isHeadlessShell ? [] : ['--headless=new']),
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
browser.stderr.on('data', () => { /* 保留管道防止阻塞 */ });

let client;
try {
  client = await connectCdp(CDP_PORT);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Log.enable');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });

  const readyDeadline = Date.now() + 12000;
  let ready = false;
  while (Date.now() < readyDeadline) {
    try {
      ready = await evaluate(
        client,
        `Boolean(window.__craneYard && document.querySelectorAll('.cmd-btn').length >= 6 && document.querySelectorAll('.goal-item').length >= 1)`,
      );
      if (ready) break;
    } catch { /* 页面模块尚未加载 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  check('页面与 UI 钩子就绪（指令按钮/目标列表已渲染）', ready === true);

  // 收集页面 JS 异常与 error 级控制台输出
  const pageErrors = [];
  for (const ev of client.events) {
    if (ev.method === 'Runtime.exceptionThrown') {
      pageErrors.push(ev.params.exceptionDetails?.exception?.description ?? ev.params.exceptionDetails?.text ?? 'exception');
    }
  }
  await new Promise((r) => setTimeout(r, 300));

  const initialDom = await evaluate(client, `(() => ({
    level: window.__craneYard.levelId,
    tabs: document.querySelectorAll('.level-tab').length,
    cmdButtons: document.querySelectorAll('.cmd-btn').length,
    goals: document.querySelectorAll('.goal-item').length,
    step: document.querySelector('#stepCount').textContent,
    message: document.querySelector('#messageBar').className,
  }))()`);
  check('默认加载关卡一', initialDom.level === 'l1-handover', JSON.stringify(initialDom));
  check('两个关卡标签', initialDom.tabs === 2);
  check('单机指令按钮 7 个（6 指令+交接）', initialDom.cmdButtons === 7, `实际 ${initialDom.cmdButtons}`);
  check('关卡一目标 2 个', initialDom.goals === 2, `实际 ${initialDom.goals}`);
  check('初始步数为 0', initialDom.step === '0');

  const pixels0 = await evaluate(client, `(() => {
    const cv = document.querySelector('#board');
    const d = cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
    let nonBg=0, sky=0, amber=0;
    for (let i=0;i<d.length;i+=4) {
      const r=d[i],g=d[i+1],b=d[i+2];
      if (Math.abs(r-11)+Math.abs(g-22)+Math.abs(b-34) > 70) nonBg++;
      if (Math.abs(r-56)<45 && Math.abs(g-189)<45 && Math.abs(b-248)<45) sky++;
      if (Math.abs(r-251)<50 && Math.abs(g-146)<50 && Math.abs(b-60)<55) amber++;
    }
    return { nonBg, sky, amber };
  })()`);
  check('Canvas 有大量非背景像素', pixels0.nonBg > 20000, JSON.stringify(pixels0));
  check('画面含 1 号机蓝色', pixels0.sky > 200, `sky=${pixels0.sky}`);
  check('画面含 2 号机橙色', pixels0.amber > 200, `amber=${pixels0.amber}`);
  await screenshot(client, 'crane-yard-l1-initial');

  // ---- 通过完整 UI 入口跑完关卡一内置方案 ----
  const l1Result = await evaluate(client, `(async () => {
    const api = window.__craneYard;
    const actions = api.solutions['l1-handover'];
    const trace = [];
    for (const a of actions) {
      const r = api.execute(a);
      trace.push(r.ok);
      if (!r.ok) return { ok:false, at: trace.length, code:r.code, reason:r.reason, steps: api.state.steps };
    }
    return { ok:true, count: actions.length, steps: api.state.steps, status: api.state.status,
      domStep: document.querySelector('#stepCount').textContent,
      winVisible: !document.querySelector('#winOverlay').classList.contains('hidden'),
      goalsDone: document.querySelectorAll('.goal-item.done').length };
  })()`);
  check('关卡一 24 条 UI 指令全部成功', l1Result.ok === true, JSON.stringify(l1Result));
  check('关卡一步数=24 且 DOM 同步', l1Result.steps === 24 && l1Result.domStep === '24', JSON.stringify(l1Result));
  check('关卡一状态 won 且胜利浮层显示', l1Result.status === 'won' && l1Result.winVisible === true, JSON.stringify(l1Result));
  check('关卡一两个目标均标记完成', l1Result.goalsDone === 2, `done=${l1Result.goalsDone}`);
  await new Promise((r) => setTimeout(r, 500));
  await screenshot(client, 'crane-yard-l1-solved');

  // 失败指令不消耗步数（终局 B 已空钩，release 必失败）
  const failAfterWin = await evaluate(client, `(() => {
    const api = window.__craneYard;
    const before = api.state.steps;
    const r = api.execute({ kind:'release', crane:'B' });
    return { before, after: api.state.steps, ok:r.ok, code:r.code,
      barError: document.querySelector('#messageBar').className.includes('error') };
  })()`);
  check('通关后失败指令被拒绝且不耗步', failAfterWin.ok === false && failAfterWin.code === 'CRANE_EMPTY' && failAfterWin.after === 24, JSON.stringify(failAfterWin));
  check('冲突原因显示在消息栏', failAfterWin.barError === true);

  // ---- 切换关卡二并跑完双机方案 ----
  const l2Result = await evaluate(client, `(async () => {
    const api = window.__craneYard;
    api.switchLevel('l2-sync-heavy');
    await new Promise(r => setTimeout(r, 100));
    const actions = api.solutions['l2-sync-heavy'];
    for (const a of actions) {
      const r = api.execute(a);
      if (!r.ok) return { ok:false, code:r.code, reason:r.reason, at: actions.indexOf(a)+1 };
    }
    return { ok:true, count: actions.length, steps: api.state.steps, status: api.state.status,
      level: api.levelId, goalsDone: document.querySelectorAll('.goal-item.done').length };
  })()`);
  check('关卡二 14 条 UI 指令全部成功（含 6 次同步移动）', l2Result.ok === true, JSON.stringify(l2Result));
  check('关卡二步数=14 且通关', l2Result.steps === 14 && l2Result.status === 'won' && l2Result.level === 'l2-sync-heavy', JSON.stringify(l2Result));
  check('关卡二目标完成', l2Result.goalsDone === 1);

  const pixels2 = await evaluate(client, `(() => {
    const cv = document.querySelector('#board');
    const d = cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
    let amber=0, green=0;
    for (let i=0;i<d.length;i+=4) {
      const r=d[i],g=d[i+1],b=d[i+2];
      if (Math.abs(r-245)<55 && Math.abs(g-158)<55 && Math.abs(b-11)<70) amber++;
      if (Math.abs(r-52)<50 && Math.abs(g-211)<50 && Math.abs(b-153)<50) green++;
    }
    return { amber, green };
  })()`);
  check('关卡二画面含金色大件/吊车橙色像素', pixels2.amber > 300, JSON.stringify(pixels2));
  check('关卡二画面含绿色坑位像素', pixels2.green > 100, JSON.stringify(pixels2));
  await new Promise((r) => setTimeout(r, 500));
  await screenshot(client, 'crane-yard-l2-solved');

  // ---- 回放面板：打开内置通关回放，进度条帧数正确并自动播放 ----
  const replayUi = await evaluate(client, `(async () => {
    document.querySelector('#btnSolution').click();
    await new Promise(r => setTimeout(r, 1600));
    return {
      max: document.querySelector('#rpScrub').max,
      frame: document.querySelector('#rpFrame').textContent,
      source: document.querySelector('#rpSource').textContent,
      jsonLen: document.querySelector('#rpJson').value.length,
    };
  })()`);
  check('回放进度条 max=14（L2 14 动作）', replayUi.max === '14', JSON.stringify(replayUi));
  check('回放已自动推进（帧文本不是 0/14）', !replayUi.frame.startsWith('帧 0 /'), replayUi.frame);
  check('回放来源与 JSON 文本已填充', replayUi.source.includes('内置') && replayUi.jsonLen > 100, JSON.stringify(replayUi));
  await screenshot(client, 'crane-yard-replay');

  // 拖到第 8 帧：L2 方案中 beam 正同步移动到 x=6、从低箱上方越过
  const seekFrame = await evaluate(client, `(() => {
    const scrub = document.querySelector('#rpScrub');
    scrub.value = '8';
    scrub.dispatchEvent(new Event('input', { bubbles: true }));
    return document.querySelector('#rpFrame').textContent;
  })()`);
  await new Promise((r) => setTimeout(r, 400));
  check('回放可拖拽到指定帧', seekFrame === '帧 8 / 14', seekFrame);
  await screenshot(client, 'crane-yard-replay-mid');

  // 撤销按钮在终局后可用（L2 会话有 14 步历史）
  const undoOk = await evaluate(client, `(() => {
    const btn = document.querySelector('#btnUndo');
    const disabledBefore = btn.disabled;
    btn.click();
    return { disabledBefore, stepsAfter: window.__craneYard.state.steps };
  })()`);
  check('撤销按钮可用且点击后步数回退', undoOk.disabledBefore === false && undoOk.stepsAfter === 13, JSON.stringify(undoOk));

  // 页面异常汇总（在所有交互之后再扫一次事件）
  await new Promise((r) => setTimeout(r, 200));
  for (const ev of client.events) {
    if (ev.method === 'Runtime.exceptionThrown') {
      const desc = ev.params.exceptionDetails?.exception?.description ?? ev.params.exceptionDetails?.text ?? 'exception';
      if (!pageErrors.includes(desc)) pageErrors.push(desc);
    }
  }
  check('浏览器页面无未捕获 JS 异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 500));
} catch (error) {
  failures.push(`冒烟脚本异常: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  console.error(error);
} finally {
  try { client?.close(); } catch { /* ignore */ }
  browser.kill();
  server.close();
}

console.log(`\n浏览器冒烟结果：${failures.length === 0 ? '全部通过 ✅' : `${failures.length} 项失败 ❌`}`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(failures.length === 0 ? 0 : 1);

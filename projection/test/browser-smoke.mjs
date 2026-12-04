/*!
 * 浏览器环境自检（可选）：用 jsdom 加载 index.html 并执行 lib/core.js、lib/app.js，
 * 在无真实浏览器的 CI / 沙箱中验证 UI 接线与交互逻辑。
 *
 * 运行：
 *   npm install jsdom        # 在 projection/ 下安装可选依赖
 *   npm run smoke
 * 或指定 jsdom 所在目录：JSDOM_DIR=/path/to/jsdom-parent npm run smoke
 *
 * 退出码非 0 表示自检失败。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadJsdom() {
  return (async () => {
    try {
      const mod = await import('jsdom');
      return { JSDOM: mod.JSDOM, VirtualConsole: mod.VirtualConsole };
    } catch {
      const candidates = [
        process.env.JSDOM_DIR ? path.join(process.env.JSDOM_DIR, 'node_modules') : null,
        path.join(process.env.TMPDIR || os.tmpdir(), 'jsdom-env', 'node_modules'),
      ].filter(Boolean);
      for (const nm of candidates) {
        try {
          const req = createRequire(path.join(nm, 'probe.js'));
          const jsdom = req('jsdom');
          return { JSDOM: jsdom.JSDOM, VirtualConsole: jsdom.VirtualConsole };
        } catch { /* try next */ }
      }
      throw new Error('未找到 jsdom：请在 projection/ 下 `npm install jsdom`，或设置 JSDOM_DIR');
    }
  })();
}

const { JSDOM, VirtualConsole } = await loadJsdom();

const html = readFileSync(path.join(root, 'index.html'), 'utf8');
const coreSrc = readFileSync(path.join(root, 'lib', 'core.js'), 'utf8');
const appSrc = readFileSync(path.join(root, 'lib', 'app.js'), 'utf8');

const jsErrors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => jsErrors.push('jsdomError: ' + (e.detail?.stack || e.message || e)));
vc.on('error', (...a) => jsErrors.push('console.error: ' + a.join(' ')));

const dom = new JSDOM(html, {
  url: 'file://' + path.join(root, 'index.html'),
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole: vc,
});
const { window } = dom;
const doc = window.document;

// ---- 画布 / 布局 / 观测器桩（jsdom 无渲染引擎）----
window.ImageData = class ImageData {
  constructor(data, w, h) { this.data = data; this.width = w; this.height = h; }
};
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 });
Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 720 });

function makeCtx() {
  const target = {};
  const noop = () => {};
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (prop === 'measureText') return () => ({ width: 42 });
      if (prop === 'createPattern') return () => ({ pattern: true });
      if (prop === 'createImageData') return (w, h) => {
        const W = typeof w === 'number' ? w : w.width;
        const H = typeof h === 'number' ? h : h.height;
        return { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
      };
      return noop;
    },
    set(t, prop, val) { t[prop] = val; return true; },
  });
}
window.HTMLCanvasElement.prototype.getContext = function getContext(type) {
  if (type === '2d') {
    this.__ctx = this.__ctx || makeCtx();
    return this.__ctx;
  }
  return null;
};

// ---- 执行两份脚本（以内联 <script> 注入，等价于 file:// 下的经典脚本加载）----
const injectScript = (src) => {
  const s = doc.createElement('script');
  s.textContent = src;
  doc.body.appendChild(s);
};
injectScript(coreSrc);
injectScript(appSrc);
await sleep(300); // 让 rAF 帧跑完重建/绘制

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  PASS  ${name}`); }
  else { failures++; console.error(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

const PS = window.ProjectionStudio;
check('app 暴露 ProjectionStudio 调试接口', !!PS);
check('核心库挂载到 window.ProjCore', !!window.ProjCore);

check('16 个角点坐标输入框已生成（两台 × 4 角 × X/Y）',
  doc.querySelectorAll('#cornersA input, #cornersB input').length === 16);
check('分辨率输入初值正确', doc.getElementById('A-w').value === '1920' && doc.getElementById('B-h').value === '720');
check('样例标定通过校验', PS.C.validateCalibration(PS.committed).ok === true);
check('墙面合成缓冲已生成', !!PS.wallDual && PS.wallDual.width === 1100);
const cov = PS.wallDual.coverage;
let covMax = 0, hasZero = false, hasTwo = false;
for (let i = 0; i < cov.length; i++) { covMax = Math.max(covMax, cov[i]); if (cov[i] === 0) hasZero = true; if (cov[i] === 2) hasTwo = true; }
check('双机合成中存在重叠像素(coverage=2)', hasTwo);
check('样例四周存在未覆盖像素(coverage=0)并打标', hasZero);
check('剖面统计已计算', /平均偏差/.test(doc.getElementById('profileStats').textContent));

// ---- 模式切换 ----
doc.querySelector('#modeSeg button[data-mode="B"]').click();
await sleep(120);
check('切换单机 B：state.mode=B', PS.state.mode === 'B');
const covB = PS.wallActive.coverage;
let maxB = 0;
for (const v of covB) maxB = Math.max(maxB, v);
check('单机 B 缓冲覆盖计数 ≤1', maxB <= 1, 'max=' + maxB);
doc.querySelector('#modeSeg button[data-mode="composite"]').click();
await sleep(120);

// ---- 表单事件接线：改 A-TL 的 X ----
const ax = doc.querySelector('input[data-key="A-c0-x"]');
ax.value = '100';
ax.dispatchEvent(new window.Event('input', { bubbles: true }));
await sleep(120);
check('角点输入事件写入 state', PS.state.projectors[0].corners[0].x === 100);
check('合法修改已提交到 committed', PS.committed.projectors[0].corners[0].x === 100);

// ---- 无效标定：把 A 的 TR 拖成交叉位置，必须保留上次有效结果 ----
PS.state.projectors[0].corners[1] = { x: 40, y: 2380 };
PS.refresh();
await sleep(150);
const banner = doc.getElementById('validBanner');
check('无效修改时红色横幅显示', banner.classList.contains('show'));
check('横幅指明投影机 A', /投影机 A/.test(banner.textContent));
check('committed 保住上一次可用 A-TR(3350,60)',
  PS.committed.projectors[0].corners[1].x === 3350 && PS.committed.projectors[0].corners[1].y === 60,
  JSON.stringify(PS.committed.projectors[0].corners[1]));
check('校验面板列出 A 的错误', doc.querySelectorAll('#errA li').length >= 1);

// ---- 恢复样例 ----
PS.resetAllSample();
await sleep(150);
check('重置后横幅消失', !banner.classList.contains('show'));
check('重置后 A-TR 恢复样例', PS.committed.projectors[0].corners[1].x === 3350);
check('表单值同步恢复', doc.querySelector('input[data-key="A-c1-x"]').value === '3350');

// ---- 回读复验链路（用原生渲染缓冲充当“导出 PNG 解码结果”）----
const C = PS.C;
const calib = PS.committed;
const entries = calib.projectors.map((p) => ({
  pid: p.id,
  image: C.renderProjectorImage(PS.state.mural, calib, p.id),
}));
await PS.runVerify(entries, 'jsdom 自检（原生缓冲回读）');
await sleep(50);
const vr = doc.getElementById('verifyResult').textContent;
check('复验结果包含“一致”', /一致/.test(vr));
check('复验结果包含“通过”', /通过/.test(vr));
check('差异热图已显示', doc.getElementById('diffCanvas').hidden === false);

// ---- 标定 JSON 往返（经页面内核心）----
const json = C.serializeCalibration(PS.committed, { sourceName: 'smoke.png', imageDataUrl: 'data:image/png;base64,xx' });
const back = C.parseCalibration(JSON.parse(JSON.stringify(json)));
check('标定序列化/解析往返', back.calib.projectors.length === 2 && back.sourceName === 'smoke.png');

check('页面执行期间无未捕获 JS 错误', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | '));

console.log(`\n${failures === 0 ? '✅ browser-smoke 全部通过' : '❌ browser-smoke 有 ' + failures + ' 项失败'}`);
process.exit(failures === 0 ? 0 : 1);

// 报告 bundle 的无浏览器冒烟测试：抽取 report.html 内联模块，去掉 ESM export
// 关键字后在 vm 中用极简 DOM 桩执行初始化与滑块重分段渲染路径。
// 用法: node tests/smoke_report_dom.mjs [report.html]
import { readFileSync } from "node:fs";
import vm from "node:vm";

const reportPath = process.argv[2] || "output/demo/report.html";
const html = readFileSync(reportPath, "utf8");
const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
if (!m) { console.error("未找到内联 module 脚本"); process.exit(2); }
let code = m[1].replace(/^export\s+/gm, "");

// 万能 canvas 2D 上下文桩
const ctxStub = new Proxy({}, {
  get(_t, prop) {
    if (prop === "canvas") return {};
    return () => {};
  },
  set() { return true; },
});

function makeElement(id) {
  const sliderValues = { slMinStable: "450", slMargin: "0.08", slEvidence: "0.6" };
  return {
    id,
    value: sliderValues[id] ?? "",
    innerHTML: "",
    textContent: "",
    clientWidth: 1180,
    width: 0,
    height: 0,
    style: {},
    dataset: {},
    addEventListener() {},
    removeEventListener() {},
    getContext: () => ctxStub,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 150 }),
    play: () => Promise.resolve(),
    pause() {},
    set currentTime(_v) {},
    get currentTime() { return 0; },
  };
}

const elementCache = new Map();
const documentStub = {
  getElementById: (id) => {
    if (!elementCache.has(id)) elementCache.set(id, makeElement(id));
    return elementCache.get(id);
  },
  addEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => makeElement("created"),
};
const windowStub = { devicePixelRatio: 2, addEventListener() {}, innerWidth: 1280 };

const sandbox = {
  document: documentStub,
  window: windowStub,
  console,
  setTimeout, clearTimeout,
  Promise, Math, JSON, Map, Array, Object, String, Number, Boolean, RegExp, Date,
  encodeURIComponent,
};
sandbox.globalThis = sandbox;

code += `
;globalThis.__smoke = {
  initialCards: () => document.getElementById('sections').innerHTML.length,
  rerunSlider: () => {
    const opts = { minStableMs: 1200, margin: 0.2, evidenceMin: 0.5 };
    const ivs = segmentFromTrace(DATA.trace, opts);
    const h = sectionsHtml(ivs, true);
    drawTimeline(ivs);
    renderCounts(ivs);
    return { n: ivs.length, htmlLen: h.length, cards: (h.match(/class="iv-card/g) || []).length,
             ambiguous: ivs.filter(i => i.category === 'ambiguous').length };
  },
  defaultRender: () => sectionsHtml(DATA.intervals, false).length,
  frameRows: () => { renderFrameTable(''); return document.getElementById('frameTableBody').innerHTML.length; },
};`;

try {
  vm.runInNewContext(code, sandbox, { filename: "report-inline-bundle.js", timeout: 30000 });
} catch (err) {
  console.error("报告 bundle 执行失败:", err);
  process.exit(1);
}

const smoke = sandbox.__smoke;
const results = {
  defaultServerHtmlLen: smoke.defaultRender(),
  frameTableHtmlLen: smoke.frameRows(),
  slider: smoke.rerunSlider(),
};
console.log(JSON.stringify(results, null, 2));
const ok = results.defaultServerHtmlLen > 5000
  && results.frameTableHtmlLen > 10000
  && results.slider.n === 17
  && results.slider.cards === 17
  && results.slider.htmlLen > 5000;
console.log(ok ? "REPORT DOM SMOKE OK" : "REPORT DOM SMOKE FAILED");
process.exit(ok ? 0 : 1);

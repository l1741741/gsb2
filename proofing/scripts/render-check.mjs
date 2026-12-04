#!/usr/bin/env node
// 离线对照批处理：渲染三组内置场景的固定镜头 PNG，输出统计报告，
// 并校验关键不变量：实例重排像素逐字节一致、交线两侧次序翻转、
// 不透明截断、透明压不透明、近层不相交双层、上限告警不丢层、BVH 与暴力求交一致。
// 用法：node scripts/render-check.mjs   （先 npm run build）
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  parseSceneJSON,
  parseSceneFile,
  rebuildWorldForOrder,
  Bvh,
  renderFrame,
  inspectPixel,
  collectBruteForce,
  sortRawHits,
  DEFAULT_MERGE_EPS,
  DEFAULT_CAP,
} from '../dist/engine/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const scenesDir = join(root, 'scenes');
const outDir = join(root, 'output');
mkdirSync(outDir, { recursive: true });

const W = 1280;
const H = 720;
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------- 最小 PNG 编码器（RGBA -> PNG） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// 确定性伪随机（LCG），用于实例重排。
function seededShuffle(arr, seed) {
  const a = arr.slice();
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const baseOpts = (camera, extra = {}) => ({
  width: W,
  height: H,
  camera,
  mergeEps: DEFAULT_MERGE_EPS,
  mergeSameMaterial: true,
  cap: DEFAULT_CAP,
  overlay: 'none',
  backgroundOverride: 'scene',
  ...extra,
});

function nameOf(layer) {
  return `${layer.instanceName}|${layer.materialName}`;
}

const report = { generatedAt: new Date().toISOString(), resolution: [W, H], scenes: [] };

const files = readdirSync(scenesDir).filter((f) => f.endsWith('.json')).sort();
for (const file of files) {
  const id = file.replace('.json', '');
  const text = readFileSync(join(scenesDir, file), 'utf8');
  const scene = parseSceneJSON(text, file);
  const bvh = new Bvh(scene.triangles);
  console.log(`\n=== ${scene.name} (${file}) — ${scene.triangles.length} 三角形 / ${scene.instances.length} 实例 / ${scene.fixedCamera.mode} ===`);

  const frame = await renderFrame(scene, bvh, baseOpts(scene.fixedCamera));
  writeFileSync(join(outDir, `${id}-fixed.png`), encodePNG(W, H, frame.data));
  console.log(`  渲染 ${frame.stats.renderMs.toFixed(0)}ms，最大透明层 ${frame.stats.maxTransparentLayers}，超限像素 ${frame.stats.overCapPixels}`);

  // ---- 不变量 1：实例顺序重排后像素逐字节一致 ----
  const shuffled = seededShuffle(scene.instances, 20261205);
  const sceneShuf = rebuildWorldForOrder(scene, shuffled);
  const bvhShuf = new Bvh(sceneShuf.triangles);
  const frameShuf = await renderFrame(sceneShuf, bvhShuf, baseOpts(sceneShuf.fixedCamera));
  let sameBytes = frame.data.length === frameShuf.data.length;
  let diffBytes = 0;
  if (sameBytes) {
    for (let i = 0; i < frame.data.length; i++) {
      if (frame.data[i] !== frameShuf.data[i]) { sameBytes = false; diffBytes++; }
    }
  }
  check(`[${id}] 打乱实例顺序后画面逐字节一致`, sameBytes, diffBytes ? `${diffBytes} 字节不同` : `${frame.data.length} 字节全部相同`);

  const reversed = rebuildWorldForOrder(scene, scene.instances.slice().reverse());
  const frameRev = await renderFrame(reversed, new Bvh(reversed.triangles), baseOpts(reversed.fixedCamera));
  let revSame = true;
  for (let i = 0; i < frame.data.length; i++) if (frame.data[i] !== frameRev.data[i]) { revSame = false; break; }
  check(`[${id}] 实例顺序完全反转后画面逐字节一致`, revSame);

  // ---- 不变量 2：cap 只影响告警，不改变像素（不丢层） ----
  const frameCap1 = await renderFrame(scene, bvh, baseOpts(scene.fixedCamera, { cap: 1 }));
  let capPixelsSame = true;
  for (let i = 0; i < frame.data.length; i++) if (frame.data[i] !== frameCap1.data[i]) { capPixelsSame = false; break; }
  check(`[${id}] cap=1 与 cap=8 的合成像素完全相同（绝不静默丢层）`, capPixelsSame,
    `cap=1 时超限像素 ${frameCap1.stats.overCapPixels}，最多 ${frameCap1.stats.overCapMaxLayers} 层`);
  check(`[${id}] cap=1 能统计出超限像素`, frameCap1.stats.overCapPixels > 0 || frame.stats.maxTransparentLayers <= 1,
    `overCap=${frameCap1.stats.overCapPixels}, maxLayers=${frameCap1.stats.maxTransparentLayers}`);

  // ---- BVH 与暴力求交一致性（固定网格像素） ----
  let bvhParity = true;
  let parityChecked = 0;
  for (const [px, py] of [[100, 100], [640, 360], [1200, 600], [300, 500], [900, 200]]) {
    const r = inspectPixel(scene, bvh, baseOpts(scene.fixedCamera, { width: W, height: H }), px, py);
    const brute = sortRawHits(collectBruteForce(scene.triangles, r.ray));
    if (brute.length !== r.rawHits.length) { bvhParity = false; break; }
    for (let i = 0; i < brute.length; i++) {
      if (Math.abs(brute[i].t - r.rawHits[i].t) > 1e-9) { bvhParity = false; break; }
    }
    parityChecked++;
  }
  check(`[${id}] BVH 收集的命中与暴力求交一致（${parityChecked} 个探针像素）`, bvhParity);

  // ---- 场景特定断言（网格探针） ----
  const probe = (px, py, opts = {}) => inspectPixel(scene, bvh, baseOpts(scene.fixedCamera, { width: W, height: H, ...opts }), px, py);
  const grid = [];
  for (let y = 8; y < H; y += 16) for (let x = 8; x < W; x += 16) grid.push([x, y]);

  if (id === 'cross-plates') {
    let redNear = 0;
    let blueNear = 0;
    let both = 0;
    for (const [x, y] of grid) {
      const r = probe(x, y);
      const plateLayers = r.layers.filter((l) => l.instanceName.includes('红') || l.instanceName.includes('蓝'));
      const hasR = plateLayers.some((l) => l.instanceName.includes('红'));
      const hasB = plateLayers.some((l) => l.instanceName.includes('蓝'));
      if (hasR && hasB) both++;
      const near = plateLayers[0];
      if (near?.instanceName.includes('红')) redNear++;
      else if (near?.instanceName.includes('蓝')) blueNear++;
    }
    check('[cross] 交线两侧都存在“红片最近”与“蓝片最近”的像素', redNear > 80 && blueNear > 80,
      `红近=${redNear}, 蓝近=${blueNear}, 两片同屏=${both}`);

    // 中心行扫描：在画面中线附近应出现一次近层身份翻转，且翻转位置靠近屏幕中心（交线投影）。
    const rowY = 360;
    const seq = [];
    for (let x = 0; x < W; x += 2) {
      const r = probe(x, rowY);
      const nearPlate = r.layers.find((l) => l.instanceName.includes('红') || l.instanceName.includes('蓝'));
      seq.push({ x, who: nearPlate ? (nearPlate.instanceName.includes('红') ? 'R' : 'B') : '.' });
    }
    const transitions = [];
    for (let i = 1; i < seq.length; i++) {
      if (seq[i - 1].who !== '.' && seq[i].who !== '.' && seq[i - 1].who !== seq[i].who) {
        transitions.push((seq[i - 1].x + seq[i].x) / 2);
      }
    }
    const nearCenter = transitions.filter((tx) => Math.abs(tx - W / 2) < 140);
    check('[cross] 中心行在交线投影附近发生红/蓝近层次序翻转', nearCenter.length >= 1,
      `翻转位置=${transitions.map((t) => t.toFixed(0)).join(',') || '无'}`);

    // 取翻转两侧各一个像素，验证混色顺序确实不同（步骤顺序相反）且最终色不同。
    if (nearCenter.length) {
      const tx = nearCenter[0];
      const left = probe(Math.round(tx - 60), rowY);
      const right = probe(Math.round(tx + 60), rowY);
      const leftNear = left.layers[0]?.instanceName.includes('红') ? '红' : '蓝';
      const rightNear = right.layers[0]?.instanceName.includes('红') ? '红' : '蓝';
      check('[cross] 交线左右最近片身份相反', leftNear !== rightNear, `左=${leftNear} 右=${rightNear}`);
      check('[cross] 交线两侧最终像素颜色不同（顺序影响混色）',
        Math.abs(left.finalRGBA[0] - right.finalRGBA[0]) + Math.abs(left.finalRGBA[2] - right.finalRGBA[2]) > 12,
        `左 RGBA=${left.finalRGBA.join(',')} 右 RGBA=${right.finalRGBA.join(',')}`);
    }
  }

  if (id === 'opaque-occluder') {
    let truncated = 0;
    let truncMaxColorDiff = 0;
    let blendedOverCounter = 0;
    let blendStepBad = 0;
    let redDirect = 0;
    const COUNTER_IDS = new Set(['inst-counter', 'inst-counter-top']);
    for (const [x, y] of grid) {
      const r = probe(x, y);
      const nearest = r.layers[0];
      const hasRedBehind = r.layers.some((l) => l.instanceId === 'inst-red-back');
      // 情况 A：最近层就是不透明柜台（而非名字里带“柜台”的红板），且红板在更远层。
      if (nearest && COUNTER_IDS.has(nearest.instanceId) && hasRedBehind) {
        truncated++;
        const cm = nearest.rgb;
        const d = Math.abs(r.finalRGBA[0] - cm[0]) + Math.abs(r.finalRGBA[1] - cm[1]) + Math.abs(r.finalRGBA[2] - cm[2]);
        if (d > truncMaxColorDiff) truncMaxColorDiff = d;
      }
      // 情况 B：前方蓝板最近，柜台在更远层 —— 蓝板必须压在柜台底色上。
      const blueNear = nearest && nearest.instanceId === 'inst-blue-front';
      const counterBehind = r.layers.some((l) => COUNTER_IDS.has(l.instanceId));
      if (blueNear && counterBehind) {
        blendedOverCounter++;
        const blueStep = r.steps.find((s) => s.label.includes('蓝板（柜台前方）'));
        const counterBaseColors = [[238, 239, 242], [122, 130, 142]];
        const baseIsCounter = blueStep && counterBaseColors.some(
          (c) => blueStep.before.every((v, i) => Math.abs(v - c[i]) <= 2),
        );
        // 校验 source-over 算术：after = src*a + before*(1-a)（字节舍入误差 <=1）。
        const blendArithmeticOk = blueStep && blueStep.afterFloat.every((v, i) =>
          Math.abs(v - (blueStep.sourceRgb[i] * blueStep.sourceAlpha +
            blueStep.before[i] * (1 - blueStep.sourceAlpha))) <= 1.5);
        if (!baseIsCounter || !blendArithmeticOk) blendStepBad++;
      }
      if (nearest && nearest.instanceId === 'inst-red-back' && r.layers.length === 1) redDirect++;
    }
    check('[occluder] 存在“不透明柜台在前、红板在后方”的像素且红板被截断（最终=柜台色）',
      truncated > 60 && truncMaxColorDiff <= 2, `像素数=${truncated}, 最大色差=${truncMaxColorDiff}`);
    check('[occluder] 存在“半透明蓝板压在不透明柜台”的像素且混色前底色确为柜台色',
      blendedOverCounter > 40 && blendStepBad === 0, `像素数=${blendedOverCounter}, 步骤不符=${blendStepBad}`);
    check('[occluder] 红板未被遮挡区域直接参与合成', redDirect > 40, `像素数=${redDirect}`);
  }

  if (id === 'near-layers') {
    let twoLayers = 0;
    let oneLayer = 0;
    let orderOk = true;
    for (const [x, y] of grid) {
      const r = probe(x, y);
      const plates = r.layers.filter((l) => l.instanceName.includes('琥珀') || l.instanceName.includes('青蓝'));
      if (plates.length === 2) {
        twoLayers++;
        if (!(plates[0].instanceName.includes('青蓝') && plates[1].instanceName.includes('琥珀'))) orderOk = false;
      } else if (plates.length === 1) {
        oneLayer++;
      }
    }
    check('[near] 重叠区像素稳定合成两层（透明层数=2）', twoLayers > 200, `双层像素=${twoLayers}`);
    check('[near] 视差边缘存在只命中单层的像素（两层确实分离、未相交）', oneLayer > 30, `单层像素=${oneLayer}`);
    check('[near] 所有双层像素的近/远顺序一致（青前琥珀后，正交投影）', orderOk);
    check('[near] 两层间距 0.14 大于默认合并容差 1e-4，未被错误合并', frame.stats.maxTransparentLayers === 2,
      `maxTransparent=${frame.stats.maxTransparentLayers}`);
  }

  report.scenes.push({
    id,
    file,
    triangles: scene.triangles.length,
    instances: scene.instances.length,
    camera: scene.fixedCamera,
    resolution: [W, H],
    stats: frame.stats,
    outputPng: `output/${id}-fixed.png`,
  });
}

const failed = checks.filter((c) => !c.ok);
report.checks = checks;
report.summary = { total: checks.length, passed: checks.length - failed.length, failed: failed.length };
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n对照图与报告已写入 ${outDir}`);
console.log(`检查汇总：${report.summary.passed}/${report.summary.total} 通过`);
if (failed.length) {
  console.error(`\n${failed.length} 项检查失败：`);
  for (const f of failed) console.error(`  - ${f.name} ${f.detail}`);
  process.exit(1);
}

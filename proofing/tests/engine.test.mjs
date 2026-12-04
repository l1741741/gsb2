// 引擎单元 / 不变量测试（node --test，零依赖）。运行：npm test（需先 npm run build）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Bvh,
  buildLayers,
  collectBruteForce,
  computePixelRay,
  DEFAULT_MERGE_EPS,
  parseSceneJSON,
  parseSceneFile,
  rayForPixel,
  rebuildWorldForOrder,
  renderFrame,
  sortRawHits,
} from '../dist/engine/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const scenesDir = join(here, '..', 'scenes');

function loadScene(file) {
  return parseSceneJSON(readFileSync(join(scenesDir, file), 'utf8'), file);
}

const opts = (camera, w = 320, h = 180, extra = {}) => ({
  width: w,
  height: h,
  camera,
  mergeEps: DEFAULT_MERGE_EPS,
  mergeSameMaterial: true,
  cap: 8,
  overlay: 'none',
  backgroundOverride: 'scene',
  ...extra,
});

test('三组内置场景均可解析且生成世界三角形', () => {
  for (const f of readdirSync(scenesDir).filter((x) => x.endsWith('.json'))) {
    const s = loadScene(f);
    assert.ok(s.triangles.length >= 3, `${f} 应有三角形`);
    assert.ok(s.instances.length >= 1);
    for (const t of s.triangles) {
      assert.ok(Number.isFinite(t.normal[0]) && Number.isFinite(t.normal[1]) && Number.isFinite(t.normal[2]));
      assert.ok(t.material.alpha >= 0 && t.material.alpha <= 1);
    }
  }
});

test('透视相机中心像素射线穿过 target', () => {
  const s = loadScene('cross-plates.json');
  const cam = { ...s.fixedCamera, mode: 'perspective' };
  // 像素中心约定为 i+0.5；取连续光学中心对应参数 px=W/2-0.5。
  const ray = rayForPixel(cam, 320, 180, 159.5, 89.5);
  // 中心射线 = forward；原点到 target 的向量应与 dir 同向。
  const toTarget = [cam.target[0] - ray.origin[0], cam.target[1] - ray.origin[1], cam.target[2] - ray.origin[2]];
  const len = Math.hypot(...toTarget);
  const dot = (toTarget[0] * ray.dir[0] + toTarget[1] * ray.dir[1] + toTarget[2] * ray.dir[2]) / len;
  assert.ok(dot > 0.999999, `中心射线应指向 target，dot=${dot}`);
});

test('正交相机所有像素射线方向平行', () => {
  const s = loadScene('near-layers.json');
  const cam = s.fixedCamera;
  assert.equal(cam.mode, 'ortho');
  const r1 = rayForPixel(cam, 320, 180, 10, 10);
  const r2 = rayForPixel(cam, 320, 180, 300, 170);
  assert.ok(Math.abs(r1.dir[0] - r2.dir[0]) < 1e-12);
  assert.ok(Math.abs(r1.dir[1] - r2.dir[1]) < 1e-12);
  assert.ok(Math.abs(r1.dir[2] - r2.dir[2]) < 1e-12);
});

test('BVH 与暴力求交在所有场景的探针上一致', () => {
  for (const f of ['cross-plates.json', 'opaque-occluder.json', 'near-layers.json']) {
    const s = loadScene(f);
    const bvh = new Bvh(s.triangles);
    for (const [x, y] of [[0, 0], [160, 90], [319, 179], [80, 120], [240, 60]]) {
      const ray = rayForPixel(s.fixedCamera, 320, 180, x, y);
      const viaBvh = [];
      bvh.collect(ray, viaBvh);
      const brute = sortRawHits(collectBruteForce(s.triangles, ray));
      assert.equal(viaBvh.length, brute.length, `${f} @${x},${y} 命中数`);
      const sortedBvh = sortRawHits(viaBvh);
      for (let i = 0; i < brute.length; i++) {
        assert.ok(Math.abs(sortedBvh[i].t - brute[i].t) < 1e-9, `${f} @${x},${y} t 一致`);
      }
    }
  }
});

test('实例打乱与反转后渲染像素逐字节一致（顺序无关）', async () => {
  for (const f of ['cross-plates.json', 'opaque-occluder.json', 'near-layers.json']) {
    const s = loadScene(f);
    const a = await renderFrame(s, new Bvh(s.triangles), opts(s.fixedCamera));
    const shuffled = s.instances.slice().reverse();
    const s2 = rebuildWorldForOrder(s, shuffled);
    const b = await renderFrame(s2, new Bvh(s2.triangles), opts(s2.fixedCamera));
    assert.equal(a.data.length, b.data.length);
    let diff = 0;
    for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) diff++;
    assert.equal(diff, 0, `${f} 重排后 ${diff} 字节不同`);
  }
});

test('交叉场景：交线两侧最近片身份相反且颜色不同', () => {
  const s = loadScene('cross-plates.json');
  const bvh = new Bvh(s.triangles);
  const W = 640;
  const H = 360;
  const rowY = 180;
  let flipX = -1;
  let prev = '.';
  for (let x = 0; x < W; x++) {
    const r = computePixelRay(s, bvh, rayForPixel(s.fixedCamera, W, H, x, rowY), x, rowY, opts(s.fixedCamera, W, H));
    const plate = r.layers.find((l) => l.instanceName.includes('红') || l.instanceName.includes('蓝'));
    const who = plate ? (plate.instanceName.includes('红') ? 'R' : 'B') : '.';
    if (prev !== '.' && who !== '.' && prev !== who) { flipX = x; break; }
    if (who !== '.') prev = who;
  }
  assert.ok(flipX > W / 2 - 60 && flipX < W / 2 + 60, `翻转位置应靠近中心，实际 ${flipX}`);
});

test('相接三角面共享边的同材质重复命中被合并为一层', () => {
  // 手工构造一个由两个三角形组成的四边形（同一材质），射线恰好穿过共享对角线附近。
  const sceneFile = {
    name: 'edge',
    background: { kind: 'solid', rgb: [255, 255, 255] },
    camera: { mode: 'perspective' },
    materials: [{ id: 'm', rgb: [200, 30, 30], alpha: 0.5, side: 'double' }],
    meshes: [{
      id: 'q',
      positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
      indices: [0, 1, 2, 0, 2, 3],
      material: 'm',
    }],
    instances: [{ id: 'i1', mesh: 'q', position: [0, 0, 0] }],
  };
  const s = parseSceneFile(sceneFile);
  const bvh = new Bvh(s.triangles);
  // 相机在 +Z 正对四边形；取像素中心正对共享对角线中点 (0,0,0)。
  const cam = {
    mode: 'perspective', target: [0, 0, 0],
    yawDeg: 0, pitchDeg: 0, distance: 4, fovDeg: 40, orthoHeight: 2, near: 0.01, far: 100,
  };
  const W = 200;
  const H = 200;
  // 直接构造穿过共享对角线中点 (0,0,0) 的射线：该点同时属于两个三角形的公共边，
  // 求交容差下两个三角形都会命中（模拟像素中心恰好压在相接边上）。
  const edgeRay = { origin: [0, 0, 4], dir: [0, 0, -1] };
  const r = computePixelRay(s, bvh, edgeRay, W / 2, H / 2, opts(cam, W, H));
  assert.ok(r.rawHits.length === 2, `共享边应产生 2 个原始命中，实际 ${r.rawHits.length}`);
  // 同材质深度簇合并后该材质只有一层且不重复叠色。
  const redLayers = r.layers.filter((l) => l.materialKey === 'mat:m');
  assert.equal(redLayers.length, 1);
  assert.equal(r.layers[0].rawHitCount, 2);
  // 单层 α=0.5 压白底：结果应为 255*0.5 + 200*0.5 = 227.5 -> 228（R），G/B = 142.5 -> 143。
  assert.ok(Math.abs(r.finalRGBA[0] - 228) <= 1, `R=${r.finalRGBA[0]}`);
  assert.ok(Math.abs(r.finalRGBA[1] - 143) <= 1, `G=${r.finalRGBA[1]}`);
});

test('不同材质同深重合不合并，且确定性排序与实例顺序无关', () => {
  const sceneFile = {
    name: 'coincident',
    background: { kind: 'solid', rgb: [255, 255, 255] },
    materials: [
      { id: 'r', rgb: [220, 40, 40], alpha: 0.5, side: 'double' },
      { id: 'b', rgb: [40, 90, 220], alpha: 0.5, side: 'double' },
    ],
    meshes: [{ id: 'p', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] }],
    instances: [
      { id: 'ir', mesh: 'p', material: 'r' },
      { id: 'ib', mesh: 'p', material: 'b' },
    ],
  };
  const cam = {
    mode: 'perspective', target: [0, 0, 0],
    yawDeg: 0, pitchDeg: 0, distance: 4, fovDeg: 40, orthoHeight: 2, near: 0.01, far: 100,
  };
  const s1 = parseSceneFile(sceneFile);
  const W = 100;
  const H = 100;
  const ray = rayForPixel(cam, W, H, 50, 50);
  const r1 = computePixelRay(s1, new Bvh(s1.triangles), ray, 50, 50, opts(cam, W, H, { mergeEps: 1e-4 }));
  assert.equal(r1.layers.length, 2, '两块重合不同材质应保持两层');
  assert.ok(r1.layers.some((l) => l.tie), '应标记同深 tie');

  const reversed = { ...sceneFile, instances: sceneFile.instances.slice().reverse() };
  const s2 = parseSceneFile(reversed);
  const r2 = computePixelRay(s2, new Bvh(s2.triangles), ray, 50, 50, opts(cam, W, H));
  assert.deepEqual(r1.finalRGBA, r2.finalRGBA, '重合面的确定性次序不应受实例顺序影响');
  assert.equal(r1.layers[0].instanceId, r2.layers[0].instanceId, '近层身份应一致（确定性键）');
});

test('关闭合并时相接边会产生重复命中（开关行为可审计）', () => {
  const s = loadScene('cross-plates.json');
  const bvh = new Bvh(s.triangles);
  const W = 160;
  const H = 90;
  // 扫描若干像素，确认关闭合并后层数 >= 开启合并（原始命中都保留为层）。
  let rawLayerSum = 0;
  let mergedLayerSum = 0;
  for (let y = 10; y < H; y += 20) {
    for (let x = 10; x < W; x += 20) {
      const ray = rayForPixel(s.fixedCamera, W, H, x, y);
      const raw = computePixelRay(s, bvh, ray, x, y, opts(s.fixedCamera, W, H, { mergeSameMaterial: false }));
      const merged = computePixelRay(s, bvh, ray, x, y, opts(s.fixedCamera, W, H, { mergeSameMaterial: true }));
      rawLayerSum += raw.layers.length;
      mergedLayerSum += merged.layers.length;
    }
  }
  assert.ok(rawLayerSum >= mergedLayerSum);
});

test('上限统计：cap=1 时双层像素计为超限，但像素不因 cap 改变', async () => {
  const s = loadScene('near-layers.json');
  const bvh = new Bvh(s.triangles);
  const full = await renderFrame(s, bvh, opts(s.fixedCamera, 320, 180, { cap: 8 }));
  const capped = await renderFrame(s, bvh, opts(s.fixedCamera, 320, 180, { cap: 1 }));
  assert.ok(capped.stats.overCapPixels > 0);
  assert.equal(capped.stats.overCapMaxLayers, 2);
  for (let i = 0; i < full.data.length; i++) assert.equal(full.data[i], capped.data[i]);
  assert.ok(full.stats.layerHistogram[2] > 0);
});

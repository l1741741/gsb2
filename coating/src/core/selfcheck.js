// 端到端自检：对全部自生成样例运行与浏览器完全相同的核心管线
// （createModel -> resolveSeed -> floodRegion -> computeStats -> 相机拾取），
// 比对解析已知值，并从大量视角点击同一起始面，验证结果与视角无关。
// 浏览器“运行自检”按钮与 Node 测试 / verify 脚本都调用这里。

import { buildSampleDescriptors } from './samples.js';
import { createModel, resolveSeed } from './model.js';
import { Selection, floodRegion, computeStats, statsSignature } from './selection.js';
import { createCamera, frameCamera, projectPoint, screenRay } from './camera.js';
import { pickFace } from './picking.js';
import { buildSelectionDocument, parseSelectionDocument, applySelectionDocument } from './serialize.js';

const AREA_TOL_REL = 1e-7;
const AREA_TOL_ABS = 1e-6;

function approx(got, expected) {
  return Number.isFinite(got) && Math.abs(got - expected) <= AREA_TOL_ABS + AREA_TOL_REL * Math.max(1, Math.abs(expected));
}

function fmt(v) {
  return Number(v).toFixed(4);
}

// 从密集轨道视角中，找到所有“射线命中指定起始面”的视角，
// 每个视角都跑一遍 拾取->泛洪->统计，返回统计签名集合与命中视角数。
function viewInvarianceCheck(model, seed, options, canonicalSignature, check) {
  const cam = createCamera();
  frameCamera(cam, model, 1280, 800);
  const node = model.nodeById.get(seed.nodeId);
  const c = [
    node.faceCentroid[seed.face * 3],
    node.faceCentroid[seed.face * 3 + 1],
    node.faceCentroid[seed.face * 3 + 2],
  ];

  const signatures = new Set();
  let hits = 0;
  const YAW_STEPS = 32;
  const PITCHES = [-1.15, -0.7, -0.3, 0.05, 0.4, 0.75, 1.05, 1.3];

  for (let iy = 0; iy < YAW_STEPS; iy++) {
    cam.yaw = (iy / YAW_STEPS) * Math.PI * 2 + 0.17;
    for (const pitch of PITCHES) {
      cam.pitch = pitch;
      const proj = projectPoint(cam, c, 1280, 800);
      if (!proj) continue;
      const ray = screenRay(cam, proj.x, proj.y, 1280, 800);
      const hit = pickFace(model, ray);
      if (!hit || hit.nodeId !== seed.nodeId || hit.face !== seed.face) continue;
      hits++;
      const keys = floodRegion(model, seed.nodeId, seed.face, options);
      const stats = computeStats(model, new Selection(model, keys));
      signatures.add(statsSignature(stats));
    }
  }

  const okHits = hits >= 6;
  check('多视角可点中起始面', okHits, `256 个候选视角中 ${hits} 个视角的射线首先命中起始面（要求 ≥6）`);
  const okSame = signatures.size === 1 && signatures.has(canonicalSignature);
  check(
    '换视角后选区/面积/边界完全不变',
    okSame,
    okSame
      ? `${hits} 个视角得到同一统计签名 ${[...signatures][0]}`
      : `签名集合 ${signatures.size} 种：${[...signatures].join(' || ')}；基准 ${canonicalSignature}`,
  );
  return okHits && okSame;
}

export function runSelfCheck() {
  const results = [];
  const check = (group, name, ok, detail = '') => results.push({ group, name, ok: Boolean(ok), detail });

  const samples = buildSampleDescriptors();

  for (const sample of samples) {
    const model = createModel(sample.descriptor);
    const g = sample.id;

    // 描述符 JSON 往返（模拟 samples/*.json 文件重新载入）。
    let roundtripModel = null;
    try {
      const cloned = JSON.parse(JSON.stringify(sample.descriptor));
      roundtripModel = createModel(cloned);
      check(g, '描述符 JSON 往返可重建', roundtripModel.totalFaces === model.totalFaces,
        `面数 ${model.totalFaces} -> ${roundtripModel.totalFaces}`);
    } catch (err) {
      check(g, '描述符 JSON 往返可重建', false, err.message);
    }

    // 拓扑预期。
    const tt = sample.expectTopology ?? {};
    if (tt.totalFaces !== undefined) {
      check(g, `三角面总数 = ${tt.totalFaces}`, model.totalFaces === tt.totalFaces, `实际 ${model.totalFaces}`);
    }
    if (tt.nonManifoldEdges !== undefined) {
      check(g, `非流形边数 = ${tt.nonManifoldEdges}`, model.nonManifoldEdges.length === tt.nonManifoldEdges,
        `实际 ${model.nonManifoldEdges.length}：${model.nonManifoldEdges.map((e) => `#${e.edgeId}(${e.count}面)`).join(', ')}`);
      if (tt.nonManifoldEdgeCount !== undefined) {
        const e = model.nonManifoldEdges[0];
        check(g, `非流形边关联面数 = ${tt.nonManifoldEdgeCount}`, e && e.count === tt.nonManifoldEdgeCount,
          e ? `实际 ${e.count}` : '未找到非流形边');
      }
    }
    if (tt.vertexContacts !== undefined) {
      check(g, `仅顶点接触点 = ${tt.vertexContacts}`, model.vertexContacts.length === tt.vertexContacts,
        `实际 ${model.vertexContacts.length}（${model.vertexContacts.map((c) => `${c.nodeId}@(${c.world.map(fmt).join(',')}) ${c.components}分量`).join('; ')}）`);
    }

    let firstFloodKeys = null;
    let firstFloodSeed = null;
    let firstFloodOptions = null;

    for (const sc of sample.scenarios) {
      const label = `${sc.id}：${sc.name}`;
      try {
        if (sc.mode === 'all') {
          const sel = Selection.empty(model);
          sel.selectAll();
          const stats = computeStats(model, sel);
          const okArea = approx(stats.areaUnit2, sc.expected.area);
          const okLen = approx(stats.boundaryLengthUnit, sc.expected.boundary ?? 0);
          const okCount = sc.expected.faceCount === undefined || stats.faceCount === sc.expected.faceCount;
          check(g, `${label} — 面积`, okArea, `得到 ${fmt(stats.areaUnit2)} mm²，期望 ${fmt(sc.expected.area)}`);
          check(g, `${label} — 边界长度`, okLen, `得到 ${fmt(stats.boundaryLengthUnit)} mm，期望 ${fmt(sc.expected.boundary ?? 0)}`);
          check(g, `${label} — 面数`, okCount, `得到 ${stats.faceCount}，期望 ${sc.expected.faceCount}`);
          continue;
        }

        const seed = resolveSeed(model, sc.seed);
        const keys = floodRegion(model, seed.nodeId, seed.face, sc.options);
        const sel = new Selection(model, keys);
        const stats = computeStats(model, sel);
        const sig = statsSignature(stats);

        const okArea = approx(stats.areaUnit2, sc.expected.area);
        const okLen = approx(stats.boundaryLengthUnit, sc.expected.boundary);
        const okCount = sc.expected.faceCount === undefined || stats.faceCount === sc.expected.faceCount;
        check(g, `${label} — 面积 ${fmt(sc.expected.area)} mm²`, okArea,
          `计算 ${fmt(stats.areaUnit2)}（差 ${Math.abs(stats.areaUnit2 - sc.expected.area).toExponential(2)}）；选中 ${stats.faceCount} 面`);
        check(g, `${label} — 边界长度 ${fmt(sc.expected.boundary)} mm`, okLen,
          `计算 ${fmt(stats.boundaryLengthUnit)}（${stats.boundaryEdgeCount} 条边界边）`);
        check(g, `${label} — 选中面数`, okCount, `得到 ${stats.faceCount}，期望 ${sc.expected.faceCount}`);

        if (!firstFloodKeys) {
          firstFloodKeys = keys;
          firstFloodSeed = seed;
          firstFloodOptions = sc.options;
        }

        // 换视角不变性（仅对面积/边界已比对通过的场景也照样跑，失败会单独记录）。
        viewInvarianceCheck(model, seed, sc.options, sig, (name, ok, detail) => {
          check(g, `${label} — ${name}`, ok, detail);
        });
      } catch (err) {
        check(g, label, false, `异常：${err.stack ?? err.message}`);
      }
    }

    // 选区文件导出 -> 重新解析 -> 在全新模型上应用 -> 结果一致。
    if (firstFloodKeys) {
      try {
        const sel = new Selection(model, firstFloodKeys);
        const doc = buildSelectionDocument(model, sel, firstFloodOptions, null, '2026-01-01T00:00:00.000Z');
        const text = JSON.stringify(doc);
        const reparsed = parseSelectionDocument(text);
        const freshModel = createModel(JSON.parse(JSON.stringify(sample.descriptor)));
        const restored = applySelectionDocument(freshModel, reparsed);
        const a = computeStats(model, sel);
        const b = computeStats(freshModel, restored);
        const sameKeys = restored.size === sel.size && [...sel.keys].every((k) => restored.keys.has(k));
        check(g, '选区导出/重开往返一致', sameKeys && statsSignature(a) === statsSignature(b),
          `导出 ${sel.size} 面，重开 ${restored.size} 面；签名 ${statsSignature(a)} == ${statsSignature(b)}`);
        check(g, '选区文件内嵌网格自包含', Boolean(reparsed.mesh?.descriptor?.positions || reparsed.mesh?.descriptor?.geometry),
          'selection 文档包含 mesh.descriptor');
      } catch (err) {
        check(g, '选区导出/重开往返一致', false, err.message);
      }
    }
  }

  return results;
}

export function selfCheckSummary(results) {
  const total = results.length;
  const passed = results.filter((r) => r.ok).length;
  return { total, passed, failed: total - passed, allPassed: passed === total };
}

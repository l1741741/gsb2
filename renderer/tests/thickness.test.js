import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAllFixtures, buildFixture, FIXTURE_ORDER } from '../src/fixtures.js';
import { validateMesh } from '../src/validate.js';
import { measureThickness, sampleGroup, classifyThickness, measureSamples } from '../src/thickness.js';
import { meshToJson, meshToObj, parseMeshText, parseMeshBuffer, createMesh } from '../src/mesh.js';

const approx = (actual, expected, tol = 1e-6) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol * Math.max(1, Math.abs(expected)),
    `期望 ${expected} ± ${tol}，实际 ${actual}`,
  );
};

function runProbe(meta, probe, extra = {}) {
  const validation = validateMesh(meta.mesh);
  return measureThickness(meta.mesh, { faceId: probe.faceId, point: probe.point, source: 'probe', label: probe.label }, { validation, ...extra });
}

test('六个内置夹具均可构建，且闭合夹具拓扑校验干净', () => {
  const metas = buildAllFixtures();
  assert.equal(metas.length, FIXTURE_ORDER.length);
  const byKey = Object.fromEntries(metas.map((m) => [m.key, m]));

  for (const key of ['equal-box', 'eccentric-shell', 'pocket-block', 'wedge-prism', 'tetra-vertex']) {
    const v = validateMesh(byKey[key].mesh);
    assert.equal(v.status, 'clean', `${key} 应无校验问题，实际: ${v.issues.map((i) => i.message).join('；')}`);
  }

  const missing = validateMesh(byKey['missing-box'].mesh);
  assert.equal(missing.counts.openEdges, 4, '缺面盒应有 4 条开放边');
  assert.equal(missing.status, 'issues');
  assert.ok(missing.openEdges.every((e) => e.a >= 0));

  const shell = validateMesh(byKey['eccentric-shell'].mesh);
  assert.equal(shell.componentCount, 2, '外壳与内腔是两个分离分量');
});

test('等厚盒：三对相对面读数等于已知边长且两边一致', () => {
  const meta = buildFixture('equal-box');
  const results = meta.probes.map((p) => runProbe(meta, p));
  for (const r of results) {
    assert.equal(r.status, 'measured', `${r.label ?? r.startFaceId} 应测得厚度: ${r.messages.map((m) => m.message).join(';')}`);
    assert.equal(r.trust, 'high', `探针应面内可信: ${r.label} trust=${r.trust}`);
  }
  const byLabel = Object.fromEntries(meta.probes.map((p, i) => [p.label, results[i]]));
  approx(byLabel['顶面 +Z → 底面 -Z（已知 6.0）'].distance, 6);
  approx(byLabel['底面 -Z → 顶面 +Z（已知 6.0，对边一致）'].distance, 6);
  approx(byLabel['+X 面 → -X 面（已知 10.0）'].distance, 10);
  approx(byLabel['-X 面 → +X 面（已知 10.0，对边一致）'].distance, 10);
  approx(byLabel['+Y 面 → -Y 面（已知 8.0）'].distance, 8);
  approx(byLabel['-Y 面 → +Y 面（已知 8.0，对边一致）'].distance, 8);
  // 起点面不能是退出面，且结果坐标在模型坐标系内。
  const top = byLabel['顶面 +Z → 底面 -Z（已知 6.0）'];
  assert.notEqual(top.startFaceId, top.exitFaceIds[0]);
  assert.equal(top.exitPoint[2], -3, 1e-9);
});

test('偏心壳体：六向已知壁厚正确，第一击后交点不计入，内腔反向选面也能判对实体侧', () => {
  const meta = buildFixture('eccentric-shell');
  const validation = validateMesh(meta.mesh);
  for (const probe of meta.probes) {
    const r = runProbe(meta, probe);
    assert.equal(r.status, 'measured', `${probe.label}: ${r.messages.map((m) => m.message).join(';')}`);
    approx(r.distance, probe.expect.distance, 1e-5);
    if (probe.expect.exitGroup) {
      assert.ok(r.exitGroups.includes(probe.expect.exitGroup), `${probe.label} 退出组应为 ${probe.expect.exitGroup}，实际 ${r.exitGroups.join(',')}`);
    }
    if (probe.expect.laterMin) {
      assert.ok(r.laterHitCount >= probe.expect.laterMin, `${probe.label} 应记录至少 ${probe.expect.laterMin} 个后续交点，实际 ${r.laterHitCount}`);
      assert.ok(r.flags.includes('later-hits-truncated'));
    }
  }
  const rightX = runProbe(meta, meta.probes[0]);
  // 1.5 是最薄墙；退出面属于内腔，而不是后来到达的外壳。
  assert.ok(rightX.exitFaceIds.every((id) => meta.mesh.faceById.get(id).group.startsWith('内腔')));
  assert.ok(rightX.distance < 2);
  // 从内腔壁反向选面时，方向应判到材料侧（朝向外壳），距离仍是 1.5。
  const inner = runProbe(meta, meta.probes[6]);
  assert.ok(inner.startGroup.startsWith('内腔'));
  assert.ok(inner.exitGroups.includes('外壳·+X 面'));
  approx(inner.distance, 1.5);
});

test('缺面盒：底面射线逸出标不可用；开放边命中给待确认读数；侧面内点仍得已知距离', () => {
  const meta = buildFixture('missing-box');
  const validation = validateMesh(meta.mesh);
  assert.equal(validation.counts.openEdges, 4);

  const escape = runProbe(meta, meta.probes[0]);
  assert.equal(escape.status, 'unavailable');
  assert.equal(escape.trust, 'unavailable');
  assert.equal(escape.reason, 'no-exit-hit');
  assert.ok(escape.messages.some((m) => /开放边|缺面/.test(m.message)));

  const rim = runProbe(meta, meta.probes[1]);
  assert.equal(rim.status, 'measured');
  approx(rim.distance, 10, 1e-6);
  assert.equal(rim.hitKind, 'edge');
  assert.equal(rim.trust, 'pending');
  assert.ok(rim.flags.includes('open-edge-exit'));
  assert.ok(rim.flags.includes('start-on-open-edge'));

  const side = runProbe(meta, meta.probes[2]);
  assert.equal(side.status, 'measured');
  approx(side.distance, 10, 1e-6);
});

test('缺面盒批量采样：方向策略不因开放边误判外侧，仅底面逸出点不可用', () => {
  const meta = buildFixture('missing-box');
  const validation = validateMesh(meta.mesh);
  const samples = sampleGroup(meta.mesh, { group: '__all__', count: 60, strategy: 'area-random', seed: 7 });
  const records = measureSamples(meta.mesh, samples, { validation });
  assert.equal(records.length, 60);
  for (const r of records) {
    if (r.status === 'unavailable') {
      // 只有 -Z 底面的内法向射线会从缺失的 +Z 顶面逸出。
      assert.equal(r.startGroup, '-Z 底面', `意外的不可用侧面读数: ${r.startFaceId}(${r.startGroup})`);
      assert.equal(r.reason, 'no-exit-hit');
    } else {
      // 有拓扑缺陷的网格上，按惯例方向得到的读数一律列为待确认。
      assert.equal(r.trust, 'pending', `${r.startFaceId} 应因网格缺陷为待确认，实际 ${r.trust}`);
      if (r.startGroup.includes('X')) approx(r.distance, 10, 1e-5);
      if (r.startGroup.includes('Y')) approx(r.distance, 8, 1e-5);
      if (r.startGroup.includes('Z')) {
        // 底面上的点不应测得数值（已在上面的 unavailable 分支覆盖）。
        assert.fail('底面采样不应产生 measured 记录');
      }
    }
  }
  const unavailableGroups = [...new Set(records.filter((r) => r.status === 'unavailable').map((r) => r.startGroup))];
  assert.deepEqual(unavailableGroups, ['-Z 底面']);
  // 严格模式下所有待确认读数升级为不可用，但数值保留。
  const strict = measureSamples(meta.mesh, samples.slice(0, 10), { validation, strictDefects: true });
  assert.ok(strict.every((r) => r.trust === 'unavailable'));
});

test('楔块：垂足射线命中纵棱为共边（2 面），端面点命中顶点标记 vertex', () => {
  const meta = buildFixture('wedge-prism');
  const ridge = runProbe(meta, meta.probes[0]);
  assert.equal(ridge.status, 'measured');
  approx(ridge.distance, 2.4, 1e-6);
  assert.equal(ridge.hitKind, 'edge');
  assert.ok(ridge.tieCount >= 2, `共边应至少 2 个并列面，实际 ${ridge.tieCount}`);
  assert.equal(ridge.trust, 'edge');
  assert.ok(ridge.flags.includes('edge-hit'));

  const vertex = runProbe(meta, meta.probes[1]);
  approx(vertex.distance, 2.4, 1e-6);
  assert.equal(vertex.hitKind, 'vertex');
  assert.equal(vertex.trust, 'edge');

  const clean = runProbe(meta, meta.probes[2]);
  approx(clean.distance, 1.875, 1e-6);
  assert.equal(clean.hitKind, 'face');
  assert.equal(clean.trust, 'high');
});

test('挖槽块：槽底薄层 1.2 与侧壁余量 4.0/3.5、总高 6 均正确', () => {
  const meta = buildFixture('pocket-block');
  const v = validateMesh(meta.mesh);
  assert.equal(v.status, 'clean', v.issues.map((i) => i.message).join('；'));
  for (const probe of meta.probes) {
    const r = runProbe(meta, probe);
    assert.equal(r.status, 'measured', `${probe.label}: ${r.messages.map((m) => m.message).join(';')}`);
    approx(r.distance, probe.expect.distance, 1e-5);
    if (probe.expect.hitKind) assert.equal(r.hitKind, probe.expect.hitKind, `${probe.label} hitKind=${r.hitKind}`);
  }
  const floor = runProbe(meta, meta.probes[0]);
  assert.equal(classifyThickness(floor.distance, { thinMax: 2, thickMin: 4 }), 'thin');
});

test('四面体：面重心射线命中对顶点，收集 3 个共用面', () => {
  const meta = buildFixture('tetra-vertex');
  const r = runProbe(meta, meta.probes[0]);
  assert.equal(r.status, 'measured', r.messages.map((m) => m.message).join(';'));
  approx(r.distance, (4 * Math.sqrt(3)) / 3, 1e-6);
  assert.equal(r.hitKind, 'vertex');
  assert.ok(r.tieCount >= 3, `顶点应由 3 个面共用，实际并列 ${r.tieCount}: ${r.exitFaceIds.join(',')}`);
});

test('面组采样确定性可复现，且面积加权覆盖所选面组', () => {
  const meta = buildFixture('equal-box');
  const s1 = sampleGroup(meta.mesh, { group: '+Z 面', count: 20, seed: 42 });
  const s2 = sampleGroup(meta.mesh, { group: '+Z 面', count: 20, seed: 42 });
  assert.equal(s1.length, 20);
  assert.deepEqual(s1.map((s) => s.point), s2.map((s) => s.point));
  assert.ok(s1.every((s) => s.group === '+Z 面'));
  const centers = sampleGroup(meta.mesh, { group: '+Z 面', strategy: 'face-center' });
  assert.equal(centers.length, 2, '该面组含两个三角形，面心策略各取一点');
  const records = measureSamples(meta.mesh, s1, { idPrefix: 'B' });
  assert.equal(records.length, 20);
  assert.ok(records.every((r) => r.status === 'measured'));
  for (const r of records) approx(r.distance, 6, 1e-5);
});

test('阈值分类边界正确', () => {
  assert.equal(classifyThickness(1.5, { thinMax: 2, thickMin: 4 }), 'thin');
  assert.equal(classifyThickness(2, { thinMax: 2, thickMin: 4 }), 'thin');
  assert.equal(classifyThickness(3, { thinMax: 2, thickMin: 4 }), 'medium');
  assert.equal(classifyThickness(4, { thinMax: 2, thickMin: 4 }), 'thick');
  assert.equal(classifyThickness(null), 'unreliable');
});

test('严格模式把缺陷关联的待确认读数升级为不可用但保留数值', () => {
  const meta = buildFixture('missing-box');
  const lenient = runProbe(meta, meta.probes[1]);
  const strict = runProbe(meta, meta.probes[1], { strictDefects: true });
  assert.equal(lenient.trust, 'pending');
  assert.equal(strict.trust, 'unavailable');
  assert.equal(strict.status, 'measured', '严格模式保留几何数值');
  approx(strict.distance, 10);
});

test('JSON 主格式与 OBJ 导出可往返解析并保留面编号/单位/组', () => {
  const meta = buildFixture('equal-box');
  const json = meshToJson(meta.mesh);
  const reparsed = parseMeshText(json, { filename: 'equal-box.json' });
  assert.equal(reparsed.unit, 'mm');
  assert.equal(reparsed.faces.length, meta.mesh.faces.length);
  assert.equal(reparsed.faceById.get('EB-PZ-000')?.group ?? reparsed.faces.find((f) => f.id.startsWith('EB-PZ'))?.group, '+Z 面');
  // 用解析后的网格再测一次，答案不变。
  const probe = meta.probes[0];
  const r = measureThickness(reparsed, { faceId: probe.faceId, point: probe.point }, { validation: validateMesh(reparsed) });
  approx(r.distance, 6, 1e-5);

  const obj = meshToObj(meta.mesh);
  const objMesh = parseMeshText(obj, { filename: 'equal-box.obj' });
  assert.equal(objMesh.sourceFormat, 'obj');
  assert.equal(objMesh.unit, 'mm');
  assert.ok(objMesh.groups.includes('+Z_面') || objMesh.groups.some((g) => g.includes('Z')));
  assert.equal(objMesh.faces.length, meta.mesh.faces.length);
  const v = validateMesh(objMesh);
  assert.equal(v.status, 'clean', `OBJ 往返后应闭合一致: ${v.issues.map((i) => i.message).join('；')}`);
});

test('解析器识别 ASCII STL 与二进制 STL（含顶点焊接）', () => {
  // 构造一个最小 ASCII STL 三角形盒？用两个三角形拼成一个矩形面不足以闭合；
  // 这里直接验证解析与焊接：ASCII STL 中同一坐标重复出现应焊接为共享索引。
  const ascii = [
    'solid t',
    'facet normal 0 0 1',
    'outer loop',
    'vertex 0 0 0', 'vertex 1 0 0', 'vertex 0 1 0',
    'endloop', 'endfacet',
    'facet normal 0 0 1',
    'outer loop',
    'vertex 1 0 0', 'vertex 1 1 0', 'vertex 0 1 0',
    'endloop', 'endfacet',
    'endsolid t',
  ].join('\n');
  const m = parseMeshText(ascii, { filename: 't.stl', unit: 'mm' });
  assert.equal(m.sourceFormat, 'stl-ascii');
  assert.equal(m.vertices.length, 4, '共面矩形两三角的 4 个角点应焊接');
  assert.equal(m.faces.length, 2);

  // 二进制 STL：一个三角形。
  const buf = new ArrayBuffer(84 + 50);
  const dv = new DataView(buf);
  dv.setUint32(80, 1, true);
  let o = 84;
  dv.setFloat32(o + 0, 0, true); dv.setFloat32(o + 4, 0, true); dv.setFloat32(o + 8, 1, true); o += 12;
  const verts = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  for (const p of verts) {
    dv.setFloat32(o, p[0], true); dv.setFloat32(o + 4, p[1], true); dv.setFloat32(o + 8, p[2], true);
    o += 12;
  }
  dv.setUint16(o, 0, true);
  const bm = parseMeshBuffer(buf, { filename: 't.stl' });
  assert.equal(bm.sourceFormat, 'stl-binary');
  assert.equal(bm.faces.length, 1);
  assert.equal(bm.unit, 'mm');
});

test('校验器报告退化面与朝向冲突', () => {
  const degenerate = createMesh({
    name: 'degenerate', unit: 'mm',
    vertices: [[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0, 1]],
    faces: [
      { id: 'D1', v: [0, 1, 2], group: 'g' }, // 共线
      { id: 'D2', v: [0, 1, 3], group: 'g' },
    ],
  });
  const vd = validateMesh(degenerate);
  assert.ok(vd.degenerateFaceIds.includes('D1'));
  assert.ok(vd.issues.some((i) => i.code === 'degenerate-face'));
  const r = measureThickness(degenerate, { faceId: 'D1', point: [1, 0, 0] }, { validation: vd });
  assert.equal(r.trust, 'unavailable');

  // 两个三角形共享边但同向绕经 → 朝向冲突。
  const conflict = createMesh({
    name: 'conflict', unit: 'mm',
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0.5, 0.5, 1]],
    faces: [
      { id: 'C1', v: [0, 1, 2], group: 'g' },
      { id: 'C2', v: [1, 3, 2], group: 'g' }, // 共享边 1-2：C1 经 1→2，C2 也经 2? 检查方向
    ],
  });
  const vc = validateMesh(conflict);
  // C1 边 (1,2) 方向 1→2（direction +1，lo=1 hi=2）；C2=[1,3,2] 的边包含 (2,1)：
  // 边 k=2: face.v[2]=2 → face.v[0]=1 即 2→1，方向 -1 → 实际相反，不冲突。
  // 构造真正同向：
  const conflict2 = createMesh({
    name: 'conflict2', unit: 'mm',
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    faces: [
      { id: 'C1', v: [0, 1, 2], group: 'g' },
      { id: 'C2', v: [0, 2, 3], group: 'g' }, // 共享对角线 0-2：C1 有边 2→0；C2 有边 0→2 → 相反，正常
    ],
  });
  const ok = validateMesh(conflict2);
  assert.equal(ok.orientationConflicts.length, 0);
  const bad = createMesh({
    name: 'bad', unit: 'mm',
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    faces: [
      { id: 'B1', v: [0, 1, 2], group: 'g' },
      { id: 'B2', v: [2, 0, 3], group: 'g' }, // 共享边 0-2：B1 经 2→0；B2=[2,0,3] 经 2→0（边 k=0: 2→0）同向 → 冲突
    ],
  });
  const vb = validateMesh(bad);
  assert.equal(vb.orientationConflicts.length, 1);
  assert.equal(vb.status, 'invalid');
});

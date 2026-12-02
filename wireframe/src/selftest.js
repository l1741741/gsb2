// 自检：同一套断言同时被浏览器「自检」面板和 Node node:test 运行。
// 覆盖需求 3、5 的可核实性质：局部遮挡分段、共面边分类、同视角两次一致性、
// SVG 坐标合法性、退化投影、图层开关、OBJ/STL 解析，以及精确拆分的合成用例。

import {
  createSteppedBlock,
  createHoledPlate,
  createMesh,
  parseOBJ,
  parseSTL,
  edgeGeometryClass,
} from './mesh.js';
import { cameraBasis } from './math.js';
import { analyzeVisibility, mergeRuns } from './visibility.js';
import { buildDrawing, renderSVG } from './drawing.js';

const STAIR_VIEW = { yaw: 30, pitch: 18 };
const PLATE_VIEW = { yaw: 20, pitch: 15 };

function check(id, name, fn) {
  try {
    const detail = fn() || '';
    return { id, name, ok: true, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) };
  } catch (err) {
    return { id, name, ok: false, detail: err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : String(err) };
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** 在指定视角下找“硬边且可见/隐藏游程都足够长”的边，返回最佳记录。 */
function findSubstantialMixedHardEdge(mesh, view, minFrac = 0.1) {
  const cam = cameraBasis(view.yaw, view.pitch);
  const analysis = analyzeVisibility(mesh, cam, mesh.bounds.center);
  let best = null;
  for (const r of analysis.edgeResults) {
    if (r.degenerate) continue;
    const geo = edgeGeometryClass(r.edge, 28);
    if (geo !== 'hard' && geo !== 'boundary') continue;
    const runs = mergeRuns(r.parts);
    const vis = runs.filter((x) => !x.hidden).reduce((s, x) => s + x.frac, 0);
    const hid = runs.filter((x) => x.hidden).reduce((s, x) => s + x.frac, 0);
    if (vis >= minFrac && hid >= minFrac) {
      const score = Math.min(vis, hid);
      if (!best || score > best.score) {
        best = { edgeId: r.edge.id, dihedralDeg: (r.edge.dihedral * 180) / Math.PI, visFrac: vis, hidFrac: hid, runs };
      }
    }
  }
  return best;
}

function svgLineCount(svg) {
  return (svg.match(/<line\b/g) || []).length;
}

function svgCoordsFinite(svg) {
  const re = /\b[xy][12]="([^"]+)"/g;
  let m;
  while ((m = re.exec(svg)) !== null) {
    const v = Number(m[1]);
    if (!Number.isFinite(v)) return false;
  }
  return true;
}

function syntheticWallMesh() {
  // 目标边 E = P0(0,0,0) -> P1(4,0,0)，作为三角形 T0 的边界边。
  const positions = [
    0, 0, 0, // 0 P0
    4, 0, 0, // 1 P1
    0, 1, 0, // 2 Q
    // 平直遮挡墙 z=1，覆盖 x[1,3] y[-1,1]
    1, -1, 1, // 3 W0
    3, -1, 1, // 4 W1
    3, 1, 1, // 5 W2
    1, 1, 1, // 6 W3
  ];
  const triangles = [
    [0, 1, 2],
    [3, 4, 5],
    [3, 5, 6],
  ];
  return createMesh(positions, triangles, 'synthetic-wall');
}

function syntheticTiltedMesh() {
  // 倾斜遮挡面 z = x - 1.5：与 E(z=0) 在 x=1.5（t=0.375）处深度交叉。
  const positions = [
    0, 0, 0,
    4, 0, 0,
    0, 1, 0,
    1, -1, -0.5,
    3, -1, 1.5,
    3, 1, 1.5,
    1, 1, -0.5,
  ];
  const triangles = [
    [0, 1, 2],
    [3, 4, 5],
    [3, 5, 6],
  ];
  return createMesh(positions, triangles, 'synthetic-tilt');
}

const OBJ_CUBE = `# 立方体 OBJ（含四边形面与负索引）
v -1 -1 -1
v  1 -1 -1
v  1  1 -1
v -1  1 -1
v -1 -1  1
v  1 -1  1
v  1  1  1
v -1  1  1
f 1 2 3 4
f 5 8 7 6
f 1 5 6 2
f 2 6 7 3
f 3 7 8 4
f 4 8 5 -8
`;

function asciiSTLtriangle() {
  return `solid test
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 1 0 0
    vertex 0 1 0
  endloop
endfacet
endsolid test`;
}

export function runSelfChecks() {
  const results = [];
  const stair = createSteppedBlock();
  const plate = createHoledPlate();

  results.push(check('builtin-topology', '自带模型拓扑：闭合流形、边数与构造一致', () => {
    assert(stair.vertexCount === 16 && stair.triangles.length === 28 && stair.edges.length === 42,
      `阶梯块计数异常 V=${stair.vertexCount} T=${stair.triangles.length} E=${stair.edges.length}`);
    assert(plate.vertexCount === 160 && plate.triangles.length === 320 && plate.edges.length === 480,
      `带孔件计数异常 V=${plate.vertexCount} T=${plate.triangles.length} E=${plate.edges.length}`);
    for (const [name, m] of [['阶梯块', stair], ['带孔件', plate]]) {
      const bad = m.edges.filter((e) => e.faces.length !== 2);
      assert(bad.length === 0, `${name} 存在 ${bad.length} 条非二流形边`);
    }
    return `阶梯块 16V/28T/42E；带孔件 160V/320T/480E；所有边均邻接 2 个面`;
  }));

  results.push(check('winding-outward', '面绕序一致（共享边反向）且整体有符号体积为正（朝外）', () => {
    const signedVolume = (m) => {
      let sum = 0;
      for (const t of m.triangles) {
        const a = [m.pos[t[0] * 3], m.pos[t[0] * 3 + 1], m.pos[t[0] * 3 + 2]];
        const b = [m.pos[t[1] * 3], m.pos[t[1] * 3 + 1], m.pos[t[1] * 3 + 2]];
        const c = [m.pos[t[2] * 3], m.pos[t[2] * 3 + 1], m.pos[t[2] * 3 + 2]];
        sum += (a[0] * (b[1] * c[2] - b[2] * c[1])
          - a[1] * (b[0] * c[2] - b[2] * c[0])
          + a[2] * (b[0] * c[1] - b[1] * c[0]));
      }
      return sum / 6;
    };
    for (const [name, m] of [['阶梯块', stair], ['带孔件', plate]]) {
      // 每条边的两个邻面必须以相反方向遍历共享边（一致绕序的硬不变量）。
      for (const e of m.edges) {
        if (e.faces.length !== 2) continue;
        const dirOf = (fi) => {
          const t = m.triangles[fi];
          const dirs = [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]];
          for (const [u, v] of dirs) {
            const pair = u < v ? `${u}|${v}` : `${v}|${u}`;
            if (pair === e.key) return u === e.u && v === e.v ? 1 : -1;
          }
          return 0;
        };
        const d1 = dirOf(e.faces[0]);
        const d2 = dirOf(e.faces[1]);
        assert(d1 !== 0 && d2 !== 0 && d1 * d2 < 0, `${name} 边 #${e.id} 共享绕向不一致`);
      }
      const vol = signedVolume(m);
      assert(vol > 1, `${name} 有符号体积应为正（朝外），实际 ${vol.toFixed(3)}`);
    }
    return '两个模型每条共享边的邻面绕向相反，且有符号体积均为正（法向朝外）';
  }));

  results.push(check('coplanar-classification', '共面边归为三角分割线、90° 边归为折边', () => {
    const countClass = (m, deg) => {
      const c = { boundary: 0, hard: 0, coplanar: 0 };
      for (const e of m.edges) c[edgeGeometryClass(e, deg)]++;
      return c;
    };
    const cs = countClass(stair, 28);
    const cp = countClass(plate, 28);
    assert(cs.coplanar === 18 && cs.hard === 24, `阶梯块分类异常 ${JSON.stringify(cs)}`);
    assert(cp.coplanar === 316 && cp.hard === 164, `带孔件分类异常 ${JSON.stringify(cp)}`);
    // 阈值降到 5° 时，孔壁 10° 分面线应升级为折边。
    const cpLow = countClass(plate, 5);
    assert(cpLow.hard > cp.hard + 30, `降低阈值后孔壁分面未被识别为折边：${JSON.stringify(cpLow)}`);
    // 默认不显示三角线：成图中没有可见 mesh 段；打开后出现。
    const dOff = buildDrawing(stair, { yaw: STAIR_VIEW.yaw, pitch: STAIR_VIEW.pitch, showMesh: false });
    assert(dOff.segments.every((s) => s.hidden || s.kind !== 'mesh'), '默认图层出现了可见三角分割线');
    const dOn = buildDrawing(stair, { yaw: STAIR_VIEW.yaw, pitch: STAIR_VIEW.pitch, showMesh: true });
    assert(dOn.segments.some((s) => !s.hidden && s.kind === 'mesh'), '打开三角线图层后仍无 mesh 段');
    return `28° 阈值：阶梯块 24 折边/18 共面；带孔件 164 折边/316 共面；5° 时带孔件折边升至 ${cpLow.hard}。默认隐藏三角线，开启后可见`;
  }));

  results.push(check('stair-local-occlusion', '阶梯块：同一硬边被阶梯局部挡住并按段拆分', () => {
    const best = findSubstantialMixedHardEdge(stair, STAIR_VIEW);
    assert(best, '阶梯块在测试视角下没有找到两侧均 ≥10% 的混合硬边');
    const d = buildDrawing(stair, { ...STAIR_VIEW });
    const segs = d.segments.filter((s) => s.edgeId === best.edgeId);
    const flags = [...new Set(segs.map((s) => s.hidden))];
    assert(flags.includes(true) && flags.includes(false), `成图中边 ${best.edgeId} 未同时含可见/隐藏段`);
    return `视角 yaw=${STAIR_VIEW.yaw} pitch=${STAIR_VIEW.pitch}；边 #${best.edgeId}（二面角 ${best.dihedralDeg.toFixed(0)}°）合并游程：可见 ${(best.visFrac * 100).toFixed(0)}% / 遮挡 ${(best.hidFrac * 100).toFixed(0)}%；成图拆出 ${segs.length} 段`;
  }));

  results.push(check('plate-hole-occlusion', '带孔件：孔口/孔壁局部遮挡与内孔轮廓', () => {
    // 内孔环边：两端 XY 半径 ≈0.9。
    let innerRimEdges = 0;
    for (const e of plate.edges) {
      const r = (vi) => Math.hypot(plate.pos[vi * 3], plate.pos[vi * 3 + 1]);
      if (Math.abs(r(e.u) - 0.9) < 1e-4 && Math.abs(r(e.v) - 0.9) < 1e-4) innerRimEdges++;
    }
    assert(innerRimEdges >= 70, `内孔环边数量异常：${innerRimEdges}`);
    const best = findSubstantialMixedHardEdge(plate, PLATE_VIEW);
    assert(best, '带孔件在测试视角下没有找到显著混合硬边（孔后缘应部分透过孔可见）');
    return `内孔环边 ${innerRimEdges} 条（前/后孔口）；视角 yaw=${PLATE_VIEW.yaw} pitch=${PLATE_VIEW.pitch}；边 #${best.edgeId}（二面角 ${best.dihedralDeg.toFixed(1)}°）：可见 ${(best.visFrac * 100).toFixed(0)}% / 遮挡 ${(best.hidFrac * 100).toFixed(0)}%`;
  }));

  results.push(check('determinism-identical-view', '两次相同视角（含两个独立视图对象）结果完全一致', () => {
    for (const [name, m, view] of [['阶梯块', stair, STAIR_VIEW], ['带孔件', plate, PLATE_VIEW]]) {
      const a = buildDrawing(m, { ...view, showMesh: true });
      const b = buildDrawing(m, { yaw: view.yaw, pitch: view.pitch, showMesh: true });
      const ja = JSON.stringify(a.segments);
      const jb = JSON.stringify(b.segments);
      assert(ja === jb, `${name} 两次成图段数据不一致`);
      const sa = renderSVG(a);
      const sb = renderSVG(b);
      assert(sa === sb, `${name} 两次 SVG 不一致`);
      const cam1 = cameraBasis(view.yaw, view.pitch);
      const cam2 = cameraBasis(view.yaw, view.pitch);
      assert(JSON.stringify(cam1.c) === JSON.stringify(cam2.c), '相机基元不确定');
    }
    return '两个模型各以相同视角计算两次：segments JSON 与 SVG 字符串逐字节一致';
  }));

  results.push(check('svg-matches-preview-data', 'SVG 线段数与预览分段一致且坐标全部合法', () => {
    const combos = [
      { ...STAIR_VIEW },
      { ...STAIR_VIEW, showMesh: true },
      { ...PLATE_VIEW, showMesh: true },
      { ...STAIR_VIEW, showHidden: false },
      { ...STAIR_VIEW, showOutline: false, showCrease: true, showMesh: true },
    ];
    for (const opt of combos) {
      const d = buildDrawing(stair, opt);
      const svg = renderSVG(d);
      assert(!/NaN|Infinity|undefined/.test(svg), 'SVG 含 NaN/Infinity/undefined');
      assert(svgCoordsFinite(svg), 'SVG 存在非有限坐标');
      assert(svgLineCount(svg) === d.segments.length,
        `SVG 行数 ${svgLineCount(svg)} != 分段数 ${d.segments.length}（opt=${JSON.stringify(opt)}）`);
      assert(svg.startsWith('<?xml') && svg.endsWith('</svg>\n'), 'SVG 声明/闭合不完整');
    }
    return '5 组图层/视角组合下，SVG <line> 数均等于 buildDrawing 分段数，坐标全部有限';
  }));

  results.push(check('degenerate-projection', '正视投影退化边被跳过且不产生无效坐标', () => {
    const ds = buildDrawing(stair, { yaw: 0, pitch: 0 });
    const dp = buildDrawing(plate, { yaw: 0, pitch: 0 });
    assert(ds.stats.degenerateEdges === 8, `阶梯块正视退化边应为 8，实际 ${ds.stats.degenerateEdges}`);
    assert(dp.stats.degenerateEdges === 80, `带孔件正视退化边应为 80，实际 ${dp.stats.degenerateEdges}`);
    assert(ds.stats.invalidCoords === 0 && dp.stats.invalidCoords === 0, '存在非有限坐标');
    for (const d of [ds, dp]) {
      const svg = renderSVG(d);
      assert(svgLineCount(svg) === d.segments.length, '退化视角 SVG 行数不匹配');
      assert(svgCoordsFinite(svg), '退化视角 SVG 坐标非法');
    }
    return `阶梯块 ${ds.stats.degenerateEdges} 条沿视线的 Z 向边、带孔件 ${dp.stats.degenerateEdges} 条孔/外壁纵向边投影退化为点，均跳过；无无效坐标`;
  }));

  results.push(check('layer-and-hidden-toggles', '图层与遮挡开关正确过滤预览/SVG 同源数据', () => {
    const base = { ...STAIR_VIEW };
    const offHidden = buildDrawing(stair, { ...base, showHidden: false });
    assert(offHidden.segments.every((s) => !s.hidden), '关闭遮挡边后仍有 hidden 段');
    assert(!renderSVG(offHidden).includes('is-hidden'), '关闭遮挡边后 SVG 仍含 is-hidden');
    const offOutline = buildDrawing(stair, { ...base, showOutline: false });
    assert(offOutline.segments.every((s) => s.hidden || s.kind !== 'outline'), '关闭轮廓后仍有可见 outline 段');
    const onlyOutlineHidden = buildDrawing(stair, { ...base, showCrease: false, showMesh: false });
    assert(onlyOutlineHidden.segments.every((s) => s.kind === 'outline'), '仅轮廓图层时出现其他类别');
    const all = buildDrawing(stair, { ...base, showMesh: true });
    const svgAll = renderSVG(all);
    for (const gid of ['id="silhouette-outline"', 'id="crease-hard-edges"', 'id="mesh-triangulation"', 'id="occluded-hidden"']) {
      assert(svgAll.includes(gid), `SVG 缺少分组 ${gid}`);
    }
    return 'showHidden/showOutline/showCrease/showMesh 开关在分段数据与 SVG 中同步生效；SVG 含四个命名分组';
  }));

  results.push(check('parser-obj-stl', 'OBJ（四边形/负索引）与 ASCII/二进制 STL 解析', () => {
    const cube = parseOBJ(OBJ_CUBE, 'cube.obj');
    assert(cube.triangles.length === 12, `OBJ 立方体三角数应为 12，实际 ${cube.triangles.length}`);
    // 6 个四边形各扇形剖分：12 条立方体棱 + 6 条面内对角线 = 18 条边。
    assert(cube.edges.length === 18, `OBJ 立方体焊接后边数应为 18（12 棱+6 对角线），实际 ${cube.edges.length}`);
    assert(cube.edges.every((e) => e.faces.length === 2), 'OBJ 立方体存在非二流形边');
    const cubeClass = { hard: 0, coplanar: 0 };
    for (const e of cube.edges) cubeClass[edgeGeometryClass(e, 28)]++;
    assert(cubeClass.hard === 12 && cubeClass.coplanar === 6, `立方体边分类异常 ${JSON.stringify(cubeClass)}`);
    const ascii = parseSTL(new TextEncoder().encode(asciiSTLtriangle()).buffer, 't.stl');
    assert(ascii.triangles.length === 1 && ascii.edges.length === 3, 'ASCII STL 三角形解析失败');
    // 手工构造二进制 STL（1 个三角面）。
    const buf = new ArrayBuffer(84 + 50);
    const dv = new DataView(buf);
    const header = new TextEncoder().encode('binary stl test'.padEnd(80, ' '));
    new Uint8Array(buf, 0, 80).set(header);
    dv.setUint32(80, 1, true);
    let off = 84;
    off += 12; // normal
    const verts = [0, 0, 0, 1, 0, 0, 0, 1, 0];
    for (const v of verts) {
      dv.setFloat32(off, v, true);
      off += 4;
    }
    dv.setUint16(off, 0, true);
    const bin = parseSTL(buf, 'b.stl');
    assert(bin.triangles.length === 1 && bin.vertexCount === 3, '二进制 STL 解析失败');
    return 'OBJ 立方体 → 12 三角/18 边（12 棱+6 剖分对角线）且全部二流形；ASCII STL 与二进制 STL 各解析出 1 个三角面';
  }));

  results.push(check('synthetic-exact-splitting', '合成遮挡：按覆盖区间与深度交叉精确拆段（非整条平均深度）', () => {
    const wall = syntheticWallMesh();
    const cam0 = cameraBasis(0, 0);
    const aw = analyzeVisibility(wall, cam0, wall.bounds.center);
    const e0 = aw.edgeResults.find((r) => r.edge.id === 0);
    assert(e0 && !e0.degenerate, '合成边 E 未进入分析');
    const runsW = mergeRuns(e0.parts);
    const patW = runsW.map((r) => (r.hidden ? 'H' : 'V')).join('');
    assert(patW === 'VHV', `平直墙拆分模式应为 VHV，实际 ${patW}（${JSON.stringify(runsW.map((r) => [r.t0, r.t1, r.hidden]))}）`);
    assert(Math.abs(runsW[0].t1 - 0.25) < 1e-6 && Math.abs(runsW[1].t1 - 0.75) < 1e-6,
      `平直墙拆分点应在 t=0.25/0.75，实际 ${runsW.map((r) => r.t1).join(',')}`);

    const tilt = syntheticTiltedMesh();
    const at = analyzeVisibility(tilt, cam0, tilt.bounds.center);
    const et = at.edgeResults.find((r) => r.edge.id === 0);
    const runsT = mergeRuns(et.parts);
    const patT = runsT.map((r) => (r.hidden ? 'H' : 'V')).join('');
    assert(patT === 'VH V'.replace(' ', ''), `倾斜交叉面拆分模式应为 VHV，实际 ${patT}`);
    // 深度过零根 t=0.375 必须成为游程边界。
    const boundaries = runsT.map((r) => r.t0).concat(runsT[runsT.length - 1].t1);
    assert(boundaries.some((b) => Math.abs(b - 0.375) < 1e-6),
      `深度交叉根 t=0.375 未成为拆分点，边界=${boundaries.map((b) => b.toFixed(4)).join(',')}`);
    return '平直墙：E 的 t∈[.25,.75] 被挡 → V/H/V，断点精确在 1/4、3/4；倾斜面：深度差在 t=.375 过零 → 根点显式拆段';
  }));

  const failed = results.filter((r) => !r.ok);
  return { ok: failed.length === 0, results, passed: results.length - failed.length, total: results.length };
}

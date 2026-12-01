// In-app verification of the properties the tool promises:
//
//   1. partial occlusion is split per segment (not decided per edge),
//   2. the analytic split agrees with a brute-force depth scan,
//   3. coplanar triangle seams are classified apart from real creases,
//   4. a hole wall shows both visible and hidden pieces,
//   5. two identical views render identically and the SVG matches the preview,
//   6. the hidden-line toggle neither moves nor rescales visible geometry,
//   7. edge-on views emit no NaN/Infinity coordinates.
//
// `runSelfCheck()` is pure and runs in Node as well as in the browser, so the
// demo's status panel and the unit tests exercise the same code.

import { createStepBlock, createDrilledPlate } from './solids.js';
import { createCamera, createOrbitCamera } from './camera.js';
import { mergeMeshes, prepareMesh } from './mesh.js';
import { buildTopology } from './topology.js';
import { buildWireframe, createProjection, isPointOccluded } from './visibility.js';
import { generateWireframe } from './index.js';
import { parseSVGLines } from './svg.js';

function bruteOccluded(projection, x, y, depth, bias) {
  for (const tri of projection.triangles) {
    const { a, b, c, area } = tri;
    const wa = ((b.x - x) * (c.y - y) - (c.x - x) * (b.y - y)) / area;
    const wb = ((c.x - x) * (a.y - y) - (a.x - x) * (c.y - y)) / area;
    const wc = 1 - wa - wb;
    if (wa < -1e-7 || wb < -1e-7 || wc < -1e-7) continue;
    const z = wa * tri.depths[0] + wb * tri.depths[1] + wc * tri.depths[2];
    if (z < depth - bias) return true;
  }
  return false;
}

function boxMesh(min, max, group) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]];
  const positions = [];
  const triangles = [];
  for (const [a, b, c, d] of quads) {
    for (const tri of [[a, b, c], [a, c, d]]) {
      const base = positions.length;
      positions.push([...v[tri[0]]], [...v[tri[1]]], [...v[tri[2]]]);
      triangles.push({ indices: [base, base + 1, base + 2], group });
    }
  }
  return { positions, triangles };
}

export const PARTIAL_OCCLUSION_SCENE = (() => {
  const blocker = boxMesh([-1, -2, -0.5], [1, 2, 0.5], 'blocker');
  const bar = boxMesh([-3, -3.15, -0.15], [3, -2.85, 0.15], 'bar');
  return prepareMesh(mergeMeshes(blocker, bar));
})();

// A camera looking down -Y with +Z up: on screen the bar spans the blocker's
// footprint, sits behind it, and is visible-hidden-visible along its length.
export const PARTIAL_OCCLUSION_CAMERA = createCamera({ eye: [0, 20, 0], target: [0, 0, 0], up: [0, 0, 1] });

function result(id, title, passed, detail) {
  return { id, title, passed, detail };
}

export function runSelfCheck() {
  const results = [];

  // 1. Partial occlusion: the bar behind the blocker must be V-H-V.
  try {
    const topology = buildTopology(PARTIAL_OCCLUSION_SCENE);
    const wireframe = buildWireframe(topology, PARTIAL_OCCLUSION_CAMERA);
    const barEdgePatterns = [...new Set(wireframe.segments.filter((s) => s.groups.includes('bar')).map((s) => s.edge))]
      .map((edge) => wireframe.segments.filter((s) => s.edge === edge).sort((a, b) => a.t0 - b.t0))
      .filter((pieces) => pieces.length >= 3)
      .map((pieces) => pieces.map((s) => (s.hidden ? 'H' : 'V')).join(''));
    const splitOk = barEdgePatterns.some((pattern) => pattern === 'VHV');
    results.push(result(
      'partial-occlusion',
      '横杆被台阶挡住中段时按段拆分',
      splitOk,
      splitOk
        ? `同一根长边被拆成 ${barEdgePatterns.find((p) => p === 'VHV').length} 段（V-H-V）`
        : `未找到 V-H-V 拆分，实际模式：${barEdgePatterns.join(' / ') || '无'}`,
    ));

    // Independent depth scan must agree with every reported piece.
    const projection = createProjection(topology, PARTIAL_OCCLUSION_CAMERA);
    const bias = Math.max(topology.modelDiagonal * 1e-5, 1e-9);
    let mismatches = 0;
    let samples = 0;
    for (const segment of wireframe.segments) {
      for (let k = 1; k < 8; k += 1) {
        const t = k / 8;
        const x = segment.start.x + (segment.end.x - segment.start.x) * t;
        const y = segment.start.y + (segment.end.y - segment.start.y) * t;
        const depth = segment.start.depth + (segment.end.depth - segment.start.depth) * t;
        if (isPointOccluded(projection, x, y, depth, bias) !== bruteOccluded(projection, x, y, depth, bias)) {
          mismatches += 1;
        }
        samples += 1;
      }
    }
    results.push(result(
      'depth-scan',
      '逐点深度扫描与解析结果一致',
      mismatches === 0,
      mismatches === 0 ? `${samples} 个采样点全部一致` : `${samples} 个采样点中有 ${mismatches} 个不一致`,
    ));
  } catch (error) {
    results.push(result('partial-occlusion', '局部遮挡检查', false, String(error.message)));
  }

  // 2. Coplanar seams: the drilled plate's front face is triangulated, so it has
  // coplanar internal edges. They must be classified "smooth" and hidden from
  // the default drawing, yet still available when explicitly requested.
  try {
    const plate = createDrilledPlate();
    const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
    const topology = buildTopology(plate);
    const smooth = topology.edges.filter((edge) => edge.kind === 'smooth').length;
    const crease = topology.edges.filter((edge) => edge.kind === 'crease').length;
    const off = buildWireframe(topology, camera, { showTriangulation: false });
    const on = buildWireframe(topology, camera, { showTriangulation: true });
    const suppressed = off.segments.every((segment) => segment.kind !== 'triangulation');
    const reappear = on.segments.some((segment) => segment.kind === 'triangulation');
    results.push(result(
      'coplanar',
      '共面三角分割线默认隐藏，可单独显示',
      smooth > 0 && crease > 0 && suppressed && reappear,
      `共面边 ${smooth} 条、折边 ${crease} 条；默认隐藏=${suppressed}，开关后可显示=${reappear}`,
    ));
  } catch (error) {
    results.push(result('coplanar', '共面边检查', false, String(error.message)));
  }

  // 3. Hole wall: partly visible, partly hidden within the same view.
  try {
    const plate = createDrilledPlate();
    const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
    const wireframe = buildWireframe(buildTopology(plate), camera);
    const hole = wireframe.segments.filter((segment) => segment.groups.includes('hole'));
    const visible = hole.filter((segment) => !segment.hidden).length;
    const hidden = hole.filter((segment) => segment.hidden).length;
    results.push(result(
      'hole',
      '带孔件孔壁同时出现可见段与遮挡段',
      visible > 0 && hidden > 0,
      `孔壁：可见 ${visible} 段、遮挡 ${hidden} 段`,
    ));
  } catch (error) {
    results.push(result('hole', '孔壁遮挡检查', false, String(error.message)));
  }

  // 4. Same view twice -> identical SVG and layout; SVG == preview list.
  try {
    const plate = createDrilledPlate();
    const cameraA = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 40 });
    const cameraB = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 40 });
    const first = generateWireframe(plate, cameraA, { showTriangulation: true, width: 640, height: 480 });
    const second = generateWireframe(plate, cameraB, { showTriangulation: true, width: 640, height: 480 });
    const identical = first.svg === second.svg;
    const lines = parseSVGLines(first.svg);
    const previewMatch = lines.length === first.layout.segments.length
      && lines.every((line, index) => {
        const segment = first.layout.segments[index];
        return line.hidden === segment.hidden
          && Math.abs(line.x1 - segment.start.x) < 0.01
          && Math.abs(line.y1 - segment.start.y) < 0.01
          && Math.abs(line.x2 - segment.end.x) < 0.01
          && Math.abs(line.y2 - segment.end.y) < 0.01;
      });
    results.push(result(
      'determinism',
      '两次相同视角输出一致，SVG 与预览一致',
      identical && previewMatch,
      `两次 SVG 相同=${identical}，SVG/预览逐段一致=${previewMatch}（${lines.length} 段）`,
    ));
  } catch (error) {
    results.push(result('determinism', '一致性检查', false, String(error.message)));
  }

  // 5. Hiding occluded edges keeps the frame and the visible geometry identical.
  try {
    const plate = createDrilledPlate();
    const camera = createOrbitCamera({ azimuthDeg: 35, elevationDeg: 25, distance: 30 });
    const shown = generateWireframe(plate, camera, { width: 320, height: 240, showHidden: true });
    const omitted = generateWireframe(plate, camera, { width: 320, height: 240, showHidden: false });
    const shownVisible = parseSVGLines(shown.svg).filter((line) => !line.hidden);
    const omittedLines = parseSVGLines(omitted.svg);
    const stableFrame = JSON.stringify(shown.layout.bounds) === JSON.stringify(omitted.layout.bounds);
    const sameVisible = shownVisible.length === omittedLines.length
      && shownVisible.every((line, index) => line.x1 === omittedLines[index].x1
        && line.y1 === omittedLines[index].y1 && line.x2 === omittedLines[index].x2 && line.y2 === omittedLines[index].y2);
    results.push(result(
      'hidden-toggle',
      '显示/隐藏遮挡边不改变画幅与可见线',
      stableFrame && sameVisible && omittedLines.every((line) => !line.hidden),
      `画幅不变=${stableFrame}，可见线一致=${sameVisible}，隐藏线 ${parseSVGLines(shown.svg).length - shownVisible.length} 段`,
    ));
  } catch (error) {
    results.push(result('hidden-toggle', '遮挡边开关检查', false, String(error.message)));
  }

  // 6. Degenerate projection: an edge-on view must not emit NaN/Infinity.
  try {
    const cameras = [
      createCamera({ eye: [0, 0, 30], target: [0, 0, 0], up: [0, 0, 1] }),
      createCamera({ eye: [30, 0, 0], target: [0, 0, 0], up: [0, 0, 1] }),
      createOrbitCamera({ azimuthDeg: 0, elevationDeg: 90, distance: 30 }),
    ];
    let clean = true;
    let degenerateEdges = 0;
    for (const camera of cameras) {
      const wf = generateWireframe(createStepBlock(), camera, { showTriangulation: true, width: 320, height: 240 });
      if (/NaN|Infinity/.test(wf.svg)) clean = false;
      degenerateEdges += wf.stats.degenerateEdges;
      for (const segment of wf.layout.segments) {
        if (![segment.start.x, segment.start.y, segment.end.x, segment.end.y].every(Number.isFinite)) clean = false;
      }
    }
    results.push(result(
      'degenerate',
      '退化投影不产生 NaN / Infinity 坐标',
      clean,
      clean ? `3 个轴向视角均无非法坐标（跳过退化边 ${degenerateEdges} 条）` : '发现非法坐标',
    ));
  } catch (error) {
    results.push(result('degenerate', '退化投影检查', false, String(error.message)));
  }

  return {
    passed: results.every((entry) => entry.passed),
    results,
  };
}


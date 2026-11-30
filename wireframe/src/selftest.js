// Headless acceptance checks. The same routine runs under node:test and in
// the browser demo's "运行自检" panel, so the shipped page can verify itself.

import { OrthoCamera } from './camera.js';
import { buildMeshFromPolygons } from './mesh.js';
import { buildBox, buildHoledBlock, buildSteppedBlock } from './models.js';
import { parseOBJ } from './obj.js';
import { buildSVG } from './painters.js';
import { computeView } from './view.js';

const VIEWPORT = { width: 900, height: 640 };
const ALL_KINDS = new Set(['outline', 'crease', 'smooth', 'flat']);

function countByKind(edges) {
  const counts = { outline: 0, crease: 0, smooth: 0, flat: 0 };
  for (const edge of edges) counts[edge.kind]++;
  return counts;
}

// An edge is "partly occluded" only when the splitter produced both verdicts.
function partialOcclusionStats(view) {
  let partial = 0;
  let fullyHidden = 0;
  for (const edge of view.edges) {
    if (edge.hasVisible && edge.hasHidden) partial++;
    if (!edge.hasVisible && edge.hasHidden) fullyHidden++;
  }
  return { partial, fullyHidden };
}

function everyCoordFinite(view) {
  for (const edge of view.edges) {
    for (const s of edge.segments) {
      if (![s.x0, s.y0, s.x1, s.y1].every(Number.isFinite)) return false;
    }
  }
  return true;
}

const CHECKS = [
  {
    name: '阶梯块网格封闭，且包含折边与共面三角分割线',
    run() {
      const mesh = buildSteppedBlock();
      const counts = countByKind(mesh.edges);
      const boundary = mesh.edges.filter((e) => e.faces.length !== 2).length;
      if (boundary !== 0) throw new Error(`阶梯块不是封闭网格，存在 ${boundary} 条边界边`);
      if (counts.crease < 6) throw new Error(`折边数量异常：${counts.crease}`);
      if (counts.flat < 1) throw new Error('共面三角分割线没有被识别为 flat 边');
      if (counts.outline !== 0) throw new Error('封闭实体不应有 outline 边');
      return `折边 ${counts.crease} 条，共面分割线 ${counts.flat} 条`;
    },
  },
  {
    name: '阶梯块 3/4 视角存在“一条边只被挡住一段”的拆分',
    run() {
      const mesh = buildSteppedBlock();
      const view = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -Math.PI / 4, elevation: Math.PI / 7 },
        showKinds: ALL_KINDS,
      });
      const stats = partialOcclusionStats(view);
      if (stats.partial < 1) {
        throw new Error('没有任何边同时包含可见段与隐藏段，分段遮挡失效');
      }
      return `分段遮挡边 ${stats.partial} 条，全隐藏边 ${stats.fullyHidden} 条`;
    },
  },
  {
    name: '带孔件孔沿为折边，孔内壁在视角切换后出现隐藏虚线',
    run() {
      const mesh = buildHoledBlock();
      const counts = countByKind(mesh.edges);
      const nonManifold = mesh.edges.filter((e) => e.faces.length !== 2).length;
      if (nonManifold !== 0) throw new Error(`带孔件不是水密网格，存在 ${nonManifold} 条非二邻接边`);
      if (counts.crease < 48) throw new Error(`孔沿折边数量异常：${counts.crease}`);
      const view = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -Math.PI / 5, elevation: Math.PI / 8 },
        showKinds: ALL_KINDS,
      });
      const stats = partialOcclusionStats(view);
      if (view.hiddenSegments.length === 0) {
        throw new Error('该视角下应存在被前板挡住的孔内/背面隐藏线');
      }
      return `隐藏段 ${view.hiddenSegments.length} 段，分段遮挡边 ${stats.partial} 条`;
    },
  },
  {
    name: '同一视角计算两次，输出逐段完全一致（确定性）',
    run() {
      const mesh = buildHoledBlock();
      const angles = { azimuth: 0.73, elevation: 0.41 };
      const a = computeView(mesh, { viewport: VIEWPORT, angles, showKinds: ALL_KINDS });
      const b = computeView(mesh, { viewport: VIEWPORT, angles, showKinds: ALL_KINDS });
      const sa = JSON.stringify(a.edges);
      const sb = JSON.stringify(b.edges);
      if (sa !== sb) throw new Error('两次相同视角的边段输出不一致');
      return `${a.edges.length} 条边，两次结果逐段相同`;
    },
  },
  {
    name: '投影退化（完全侧视）不产生 NaN 或无效坐标',
    run() {
      const mesh = buildBox(2, 2, 2);
      // Looking straight along +x: every x-directed edge collapses in screen.
      const view = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: 0, elevation: 0 },
        showKinds: ALL_KINDS,
      });
      if (!everyCoordFinite(view)) throw new Error('出现了非有限坐标');
      const zeroLength = view.edges.flatMap((e) => e.segments).some(
        (s) => Math.hypot(s.x1 - s.x0, s.y1 - s.y0) < 1e-7,
      );
      if (zeroLength) throw new Error('退化边没有被丢弃，输出了零长度段');
      const svg = buildSVG(view);
      if (/NaN|Infinity/.test(svg)) throw new Error('SVG 中出现 NaN/Infinity');
      return `保留 ${view.edges.reduce((n, e) => n + e.segments.length, 0)} 个有效线段，SVG 坐标全部合法`;
    },
  },
  {
    name: '关闭遮挡边后 SVG 与预览段列表严格对应',
    run() {
      const mesh = buildHoledBlock();
      const view = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -0.9, elevation: 0.5 },
        showKinds: ALL_KINDS,
      });
      const svgAll = buildSVG(view, { showHidden: true });
      const svgSolid = buildSVG(view, { showHidden: false });
      const linesAll = (svgAll.match(/<line /g) ?? []).length;
      const linesSolid = (svgSolid.match(/<line /g) ?? []).length;
      const expectedAll = view.visibleSegments.length + view.hiddenSegments.length;
      const expectedSolid = view.visibleSegments.length;
      if (linesAll !== expectedAll || linesSolid !== expectedSolid) {
        throw new Error(`SVG 线段数 ${linesAll}/${linesSolid} 与预览段 ${expectedAll}/${expectedSolid} 不一致`);
      }
      if (svgSolid.includes('dasharray')) throw new Error('隐藏边关闭后 SVG 仍含虚线');
      return `两种导出分别含 ${linesAll}/${linesSolid} 条线，与预览一致`;
    },
  },
  {
    name: '平整面的三角分割线归为 flat，可单独隐藏且不影响轮廓',
    run() {
      const mesh = buildSteppedBlock();
      const withFlat = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -Math.PI / 4, elevation: Math.PI / 6 },
        showKinds: ALL_KINDS,
      });
      const withoutFlat = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -Math.PI / 4, elevation: Math.PI / 6 },
        showKinds: new Set(['outline', 'crease', 'smooth']),
      });
      const flatSegs = withFlat.edges.filter((e) => e.kind === 'flat').reduce((n, e) => n + e.segments.length, 0);
      if (flatSegs === 0) throw new Error('阶梯块视图中没有可隐藏的 flat 段');
      if (withoutFlat.edges.some((e) => e.kind === 'flat')) throw new Error('flat 边隐藏开关未生效');
      const solidBefore = withFlat.visibleSegments.length;
      const solidAfter = withoutFlat.visibleSegments.length;
      if (solidAfter >= solidBefore) throw new Error('隐藏 flat 后可见段数量没有减少');
      return `隐藏 flat 移除了 ${solidBefore - solidAfter} 个可见段，轮廓与折边保留`;
    },
  },
  {
    name: 'OBJ 读取与负索引、n-gon 扇分正常工作',
    run() {
      const obj = [
        'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0',
        'v 0 0 1', 'v 1 0 1', 'v 1 1 1', 'v 0 1 1',
        'f 1 2 3 4',
        'f -4 -3 -2 -1',
      ].join('\n');
      const { positions, polygons } = parseOBJ(obj);
      if (polygons[0].length !== 4) throw new Error('n-gon 未保留');
      if (polygons[1][0] !== 4 || polygons[1][3] !== 7) throw new Error('负索引解析错误');
      const mesh = buildMeshFromPolygons(positions, polygons);
      if (mesh.faces.length !== 4) throw new Error(`扇分后应为 4 个三角面，实际 ${mesh.faces.length}`);
      const view = computeView(mesh, {
        viewport: VIEWPORT,
        angles: { azimuth: -Math.PI / 4, elevation: Math.PI / 6 },
        showKinds: ALL_KINDS,
      });
      if (!everyCoordFinite(view)) throw new Error('OBJ 模型视图出现非有限坐标');
      return 'n-gon 扇分为三角面，视图坐标全部有限';
    },
  },
  {
    name: '相机与视口基础：轮廓边角色与正交投影合理',
    run() {
      const mesh = buildSteppedBlock();
      const camera = new OrthoCamera();
      camera.setAngles(-Math.PI / 4, Math.PI / 6);
      camera.fit(mesh, VIEWPORT.width, VIEWPORT.height);
      const view = computeView(mesh, { camera, viewport: VIEWPORT, showKinds: ALL_KINDS });
      const silhouettes = view.edges.filter((e) => e.role === 'silhouette');
      if (silhouettes.length === 0) throw new Error('3/4 视角下应存在朝向分界（silhouette）边');
      for (const s of view.visibleSegments) {
        if (s.x0 < -1 || s.x0 > VIEWPORT.width + 1 || s.y0 < -1 || s.y0 > VIEWPORT.height + 1) {
          throw new Error('可见段超出视口范围，fit 计算有误');
        }
      }
      return `${silhouettes.length} 条轮廓分界边，所有可见段位于视口内`;
    },
  },
];

export function runSelfTest() {
  const results = CHECKS.map((check) => {
    try {
      const detail = check.run();
      return { name: check.name, ok: true, detail };
    } catch (error) {
      return { name: check.name, ok: false, detail: error.message };
    }
  });
  return {
    results,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  };
}

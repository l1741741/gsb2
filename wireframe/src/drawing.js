// 把网格 + 相机 + 显示选项编译成与渲染器无关的矢量分段，
// Canvas 预览与 SVG 导出都消费同一份 segments，保证“所见即所导”。

import { cameraBasis, projectToCamera } from './math.js';
import { analyzeVisibility } from './visibility.js';
import { edgeGeometryClass } from './mesh.js';

export const LOGICAL_WIDTH = 1200;
export const LOGICAL_HEIGHT = 800;
const PADDING = 56;
const FACE_EPS = 1e-4;

export const DEFAULT_STYLE = {
  outline: { color: '#141c2b', width: 2.6, dash: '', opacity: 1 },
  crease: { color: '#3d4a5f', width: 1.7, dash: '', opacity: 1 },
  mesh: { color: '#9aa7b8', width: 0.9, dash: '', opacity: 0.9 },
  hidden: { color: '#b3402f', width: 1.6, dash: '8 6', opacity: 0.95 },
};

export const DEFAULT_OPTIONS = {
  yaw: 32,
  pitch: 20,
  zoom: 1,
  panX: 0,
  panY: 0,
  creaseAngleDeg: 28,
  showOutline: true,
  showCrease: true,
  showMesh: false,
  showHidden: true,
  style: DEFAULT_STYLE,
  disabledEdges: null, // Set<number>：用户在工具里手动隐藏的边 id
};

/** 判定一条边在当前视角下的绘制类别。 */
function resolveKind(mesh, edge, cam, creaseAngleDeg) {
  const geo = edgeGeometryClass(edge, creaseAngleDeg);
  if (geo === 'boundary') return 'outline';
  if (geo === 'coplanar') return 'mesh';
  // hard / non-manifold：相邻面相对相机跨在可见/不可见两侧（含掠射）即为轮廓。
  const s = edge.faces.map((fi) => {
    const n = mesh.faces[fi].n;
    return n[0] * cam.c[0] + n[1] * cam.c[1] + n[2] * cam.c[2];
  });
  const straddle =
    (s[0] <= FACE_EPS && s[1] >= -FACE_EPS) || (s[1] <= FACE_EPS && s[0] >= -FACE_EPS);
  return straddle ? 'outline' : 'crease';
}

function fmt(n) {
  if (!Number.isFinite(n)) return null;
  return String(Math.round(n * 1000) / 1000);
}

/**
 * 生成绘图模型。
 * 返回的 segment 坐标全部在 1200×800 逻辑坐标系中（SVG user units / Canvas 逻辑像素）。
 */
export function buildDrawing(mesh, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options, style: { ...DEFAULT_STYLE, ...(options.style || {}) } };
  for (const k of ['outline', 'crease', 'mesh', 'hidden']) {
    opts.style[k] = { ...DEFAULT_STYLE[k], ...(opts.style[k] || {}) };
  }
  // 防御：调用方传入 undefined/NaN 时回落到默认值，避免映射出 NaN 坐标。
  if (!Number.isFinite(opts.yaw)) opts.yaw = DEFAULT_OPTIONS.yaw;
  if (!Number.isFinite(opts.pitch)) opts.pitch = DEFAULT_OPTIONS.pitch;
  if (!Number.isFinite(opts.zoom) || opts.zoom <= 0) opts.zoom = 1;
  const W = LOGICAL_WIDTH;
  const H = LOGICAL_HEIGHT;

  const cam = cameraBasis(opts.yaw, opts.pitch);
  const target = mesh.bounds.center;
  const analysis = analyzeVisibility(mesh, cam, target);
  const cb = analysis.cameraBounds;

  const bw = Math.max(cb.maxX - cb.minX, 1e-9);
  const bh = Math.max(cb.maxY - cb.minY, 1e-9);
  const fitScale = Math.min((W - 2 * PADDING) / bw, (H - 2 * PADDING) / bh) * opts.zoom;
  const cx = (cb.minX + cb.maxX) / 2;
  const cy = (cb.minY + cb.maxY) / 2;
  const mapX = (sx) => W / 2 + (sx - cx) * fitScale + opts.panX;
  const mapY = (sy) => H / 2 - (sy - cy) * fitScale + opts.panY;

  const disabled = opts.disabledEdges instanceof Set ? opts.disabledEdges : null;
  const segments = [];
  let invalidCoords = 0;
  let droppedTiny = 0;
  let filteredByLayer = 0;
  let manualHidden = 0;
  let visibleSegments = 0;
  let hiddenSegments = 0;
  const mixedEdgeIds = [];

  const pushSegment = (edge, kind, hidden, t0, t1) => {
    const A = mesh.pos;
    const ax = A[edge.u * 3];
    const ay = A[edge.u * 3 + 1];
    const az = A[edge.u * 3 + 2];
    const bx = A[edge.v * 3];
    const by = A[edge.v * 3 + 1];
    const bz = A[edge.v * 3 + 2];
    const p0 = [ax + (bx - ax) * t0, ay + (by - ay) * t0, az + (bz - az) * t0];
    const p1 = [ax + (bx - ax) * t1, ay + (by - ay) * t1, az + (bz - az) * t1];
    const q0 = projectToCamera(p0, cam, target);
    const q1 = projectToCamera(p1, cam, target);
    const x1 = mapX(q0[0]);
    const y1 = mapY(q0[1]);
    const x2 = mapX(q1[0]);
    const y2 = mapY(q1[1]);
    if ([x1, y1, x2, y2].some((v) => !Number.isFinite(v))) {
      invalidCoords++;
      return;
    }
    // 投影退化（逻辑长度近乎 0）不产生无效/零长度绘制项。
    if (Math.hypot(x2 - x1, y2 - y1) < 0.01) {
      droppedTiny++;
      return;
    }
    segments.push({
      id: segments.length,
      edgeId: edge.id,
      edgeKey: edge.key,
      kind,
      hidden,
      x1: Math.round(x1 * 1000) / 1000,
      y1: Math.round(y1 * 1000) / 1000,
      x2: Math.round(x2 * 1000) / 1000,
      y2: Math.round(y2 * 1000) / 1000,
    });
    if (hidden) hiddenSegments++;
    else visibleSegments++;
  };

  for (const result of analysis.edgeResults) {
    const edge = result.edge;
    if (result.degenerate || result.parts.length === 0) continue;
    if (disabled && disabled.has(edge.id)) {
      manualHidden += result.parts.length;
      continue;
    }
    const kind = resolveKind(mesh, edge, cam, opts.creaseAngleDeg);
    if (result.mixed) mixedEdgeIds.push(edge.id);

    // 合并同可见性的相邻段，减少 SVG 节点；断点位置仍保留在分段分析统计中。
    let runStart = result.parts[0].t0;
    let runHidden = result.parts[0].hidden;
    let runEnd = result.parts[0].t1;
    const flush = () => {
      // 类别图层对该边的所有段（含遮挡段）生效；遮挡开关再控制虚线段。
      const classOn = kind === 'outline' ? opts.showOutline : kind === 'crease' ? opts.showCrease : opts.showMesh;
      const layerOn = classOn && (!runHidden || opts.showHidden);
      if (!layerOn) {
        filteredByLayer++;
        return;
      }
      pushSegment(edge, kind, runHidden, runStart, runEnd);
    };
    for (let i = 1; i < result.parts.length; i++) {
      const p = result.parts[i];
      if (p.hidden === runHidden) {
        runEnd = p.t1;
      } else {
        flush();
        runStart = p.t0;
        runHidden = p.hidden;
        runEnd = p.t1;
      }
    }
    flush();
  }

  return {
    width: W,
    height: H,
    segments,
    camera: { yaw: opts.yaw, pitch: opts.pitch, zoom: opts.zoom, cam, target },
    fit: { scale: fitScale, cx, cy },
    options: opts,
    stats: {
      modelName: mesh.name,
      vertices: mesh.vertexCount,
      triangles: mesh.triangles.length,
      edges: mesh.edges.length,
      rawParts: analysis.edgeResults.reduce((n, r) => n + r.parts.length, 0),
      outputSegments: segments.length,
      visibleSegments,
      hiddenSegments,
      mixedEdges: analysis.stats.mixedEdges,
      mixedEdgeIds,
      splitEdges: analysis.stats.splitEdges,
      degenerateEdges: analysis.stats.degenerateEdges,
      invalidCoords,
      droppedTiny,
      filteredByLayer,
      manualHidden,
    },
  };
}

const ESC = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function lineElement(seg, style) {
  const dash = style.dash ? ` stroke-dasharray="${style.dash}"` : '';
  const op = style.opacity !== undefined && style.opacity !== 1 ? ` stroke-opacity="${style.opacity}"` : '';
  return (
    `    <line class="edge ${seg.kind}${seg.hidden ? ' is-hidden' : ''}" data-edge="${seg.edgeId}" data-kind="${seg.kind}" data-hidden="${seg.hidden ? 1 : 0}"` +
    ` x1="${fmt(seg.x1)}" y1="${fmt(seg.y1)}" x2="${fmt(seg.x2)}" y2="${fmt(seg.y2)}"` +
    ` stroke="${style.color}" stroke-width="${style.width}"${dash}${op} stroke-linecap="round"/>\n`
  );
}

/** 由 buildDrawing 的结果生成与预览同坐标、同样式分组的 SVG 字符串。 */
export function renderSVG(drawing, extra = {}) {
  const { width: W, height: H, segments, options: opts, stats } = drawing;
  const st = opts.style;
  const bg = extra.background || null;
  const yaw = Number(opts.yaw.toFixed(2));
  const pitch = Number(opts.pitch.toFixed(2));

  const groups = [
    { id: 'occluded-hidden', label: '被外壳遮挡的边（虚线）', segs: segments.filter((s) => s.hidden), style: st.hidden },
    { id: 'mesh-triangulation', label: '面内三角分割线（共面）', segs: segments.filter((s) => !s.hidden && s.kind === 'mesh'), style: st.mesh },
    { id: 'crease-hard-edges', label: '折边（硬边）', segs: segments.filter((s) => !s.hidden && s.kind === 'crease'), style: st.crease },
    { id: 'silhouette-outline', label: '可见轮廓', segs: segments.filter((s) => !s.hidden && s.kind === 'outline'), style: st.outline },
  ];

  let body = '';
  for (const g of groups) {
    if (!g.segs.length) continue;
    body += `  <g id="${g.id}" data-label="${ESC(g.label)}" fill="none" stroke="${g.style.color}" stroke-width="${g.style.width}" stroke-linecap="round" stroke-linejoin="round">\n`;
    if (g.id === 'occluded-hidden') {
      body += `    <!-- 遮挡边：分段计算后判定为位于外壳之后的段 -->\n`;
    }
    for (const seg of g.segs) body += lineElement(seg, g.style);
    body += `  </g>\n`;
  }

  const bgRect = bg ? `  <rect x="0" y="0" width="${W}" height="${H}" fill="${bg}"/>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" shape-rendering="geometricPrecision" text-rendering="geometricPrecision">
  <title>${ESC(stats.modelName)} — 线框矢量示意</title>
  <desc>由三角面网格经正交投影与逐段遮挡分析生成；视角 yaw=${yaw}° pitch=${pitch}° zoom=${opts.zoom}；共 ${segments.length} 个线段。分组：silhouette-outline / crease-hard-edges / mesh-triangulation / occluded-hidden。</desc>
  <metadata>generator=wireframe-tool; yaw=${yaw}; pitch=${pitch}; zoom=${opts.zoom}; creaseAngleDeg=${opts.creaseAngleDeg}; model=${ESC(stats.modelName)}</metadata>
${bgRect}${body}</svg>
`;
}

/** 点到线段的逻辑坐标距离，用于 Canvas 点击选中边。 */
export function distanceToSegment(px, py, s) {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const len2 = dx * dx + dy * dy || 1;
  let t = ((px - s.x1) * dx + (py - s.y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const qx = s.x1 + t * dx;
  const qy = s.y1 + t * dy;
  return Math.hypot(px - qx, py - qy);
}

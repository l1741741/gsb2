// Canvas 2D 网格渲染器：透视投影 + 画家算法（按相机深度远->近）+ 简单 Lambert 着色。
// 不依赖 WebGL 或任何第三方库；同一函数既用于屏幕绘制也可用于离屏导出。

import { projectPoint, cameraBasis } from '../core/camera.js';
import { faceKey } from '../core/selection.js';

const NODE_PALETTE = [
  [158, 178, 196], // 钢蓝灰
  [166, 184, 158], // 灰绿
  [196, 178, 154], // 暖灰
  [154, 166, 201], // 蓝紫灰
  [184, 159, 192], // 紫灰
  [156, 194, 192], // 青灰
];

const LIGHT_DIR = (() => {
  const v = [0.42, 0.62, 0.86];
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
})();

function clamp255(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function shadedColor(base, normal, hovered) {
  const nl = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const nx = normal[0] / nl, ny = normal[1] / nl, nz = normal[2] / nl;
  const diff = Math.max(0, nx * LIGHT_DIR[0] + ny * LIGHT_DIR[1] + nz * LIGHT_DIR[2]);
  const factor = 0.52 + 0.48 * diff;
  let r = base[0] * factor;
  let g = base[1] * factor;
  let b = base[2] * factor;
  if (hovered) {
    r += (255 - r) * 0.22;
    g += (255 - g) * 0.22;
    b += (255 - b) * 0.22;
  }
  return `rgb(${clamp255(r)},${clamp255(g)},${clamp255(b)})`;
}

function drawSegment(ctx, a, b, style, width, dash = null, halo = true) {
  if (!a || !b) return;
  ctx.save();
  ctx.lineCap = 'round';
  if (halo) {
    ctx.strokeStyle = 'rgba(4,9,16,0.55)';
    ctx.lineWidth = width + 2.4;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.strokeStyle = style;
  ctx.lineWidth = width;
  ctx.setLineDash(dash ?? []);
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
  ctx.restore();
}

function projectEdge(cam, wa, wb, width, height) {
  const a = projectPoint(cam, wa, width, height);
  const b = projectPoint(cam, wb, width, height);
  if (!a || !b) return null;
  return { a, b };
}

// frame: { model, camera, selected:Set<string>, hover:{nodeId,face}|null,
//          picked:{nodeId,face}|null, boundaryEdges:[{worldA,worldB}], opts:{...} }
export function renderFrame(ctx, width, height, frame) {
  const { model, camera, selected, hover, picked, boundaryEdges = [], opts = {} } = frame;
  const showMeshLines = opts.meshLines !== false;
  const showMarks = opts.marks !== false;
  const showAnnotation = opts.annotation !== false;
  const showBoundary = opts.boundary !== false;
  const showGizmo = opts.gizmo !== false;

  // 背景
  const bg = ctx.createLinearGradient(0, 0, 0, height);
  bg.addColorStop(0, '#101c2b');
  bg.addColorStop(1, '#0b131d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  if (!model) {
    ctx.fillStyle = '#8fa6bb';
    ctx.font = '15px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('请从左侧载入自生成样例，或打开本地 .castmesh.json / .obj / .stl 网格', width / 2, height / 2);
    return;
  }

  // ---- 面绘制列表（画家算法） ----
  const items = [];
  model.nodes.forEach((node, ni) => {
    const base = NODE_PALETTE[ni % NODE_PALETTE.length];
    const p = node.worldPositions;
    const idx = node.indices;
    for (let f = 0; f < node.faceCount; f++) {
      const ia = idx[f * 3] * 3;
      const ib = idx[f * 3 + 1] * 3;
      const ic = idx[f * 3 + 2] * 3;
      const wa = [p[ia], p[ia + 1], p[ia + 2]];
      const wb = [p[ib], p[ib + 1], p[ib + 2]];
      const wc = [p[ic], p[ic + 1], p[ic + 2]];
      const pa = projectPoint(camera, wa, width, height);
      const pb = projectPoint(camera, wb, width, height);
      const pc = projectPoint(camera, wc, width, height);
      if (!pa || !pb || !pc) continue;
      const key = faceKey(node.id, f);
      const isSelected = selected.has(key);
      const isHover = hover && hover.nodeId === node.id && hover.face === f;
      const fillBase = isSelected ? [222, 62, 62] : base;
      const fill = shadedColor(fillBase, [node.normals[f * 3], node.normals[f * 3 + 1], node.normals[f * 3 + 2]], isHover);
      items.push({
        pts: [pa, pb, pc],
        depth: (pa.depth + pb.depth + pc.depth) / 3,
        fill,
        isSelected,
        isHover,
      });
    }
  });

  items.sort((a, b) => b.depth - a.depth); // 远的先画

  ctx.lineJoin = 'round';
  for (const it of items) {
    const [a, b, c] = it.pts;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(c.x, c.y);
    ctx.closePath();
    ctx.fillStyle = it.fill;
    ctx.fill();
    if (showMeshLines) {
      ctx.strokeStyle = it.isSelected ? 'rgba(255,214,214,0.55)' : 'rgba(5,11,19,0.32)';
      ctx.lineWidth = it.isSelected ? 0.9 : 0.6;
      ctx.stroke();
    }
    if (it.isHover) {
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  // ---- 标注边界（青色虚线） ----
  if (showAnnotation) {
    for (const node of model.nodes) {
      for (const key of node.annotationEdges) {
        const edge = node.topology.edgeByKey.get(key);
        if (!edge) continue;
        const seg = projectEdge(
          camera,
          [node.worldPositions[edge.a * 3], node.worldPositions[edge.a * 3 + 1], node.worldPositions[edge.a * 3 + 2]],
          [node.worldPositions[edge.b * 3], node.worldPositions[edge.b * 3 + 1], node.worldPositions[edge.b * 3 + 2]],
          width, height,
        );
        drawSegment(ctx, seg?.a, seg?.b, '#39e2ea', 1.7, [7, 5]);
      }
    }
  }

  // ---- 网格边界边（橙）与非流形边（品红） ----
  if (showMarks) {
    for (const node of model.nodes) {
      for (const e of node.boundaryEdges) {
        const seg = projectEdge(camera, e.worldA, e.worldB, width, height);
        drawSegment(ctx, seg?.a, seg?.b, '#ffb020', 1.5);
      }
      for (const e of node.nonManifoldEdges) {
        const seg = projectEdge(camera, e.worldA, e.worldB, width, height);
        drawSegment(ctx, seg?.a, seg?.b, '#ff2d95', 2.6);
      }
      // 仅顶点接触的非流形顶点：品红圈
      for (const c of node.vertexContacts) {
        const pt = projectPoint(camera, c.world, width, height);
        if (!pt) continue;
        ctx.save();
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,45,149,0.22)';
        ctx.fill();
        ctx.strokeStyle = '#ff2d95';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // ---- 选区边界（亮黄，最上层） ----
  if (showBoundary) {
    for (const e of boundaryEdges) {
      const seg = projectEdge(camera, e.worldA, e.worldB, width, height);
      drawSegment(ctx, seg?.a, seg?.b, '#ffe23d', 2.8);
    }
  }

  // ---- 最近点击的起始面标记 ----
  if (picked) {
    const node = model.nodeById.get(picked.nodeId);
    if (node) {
      const pt = projectPoint(
        camera,
        [node.faceCentroid[picked.face * 3], node.faceCentroid[picked.face * 3 + 1], node.faceCentroid[picked.face * 3 + 2]],
        width, height,
      );
      if (pt) {
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(pt.x - 11, pt.y); ctx.lineTo(pt.x - 5, pt.y);
        ctx.moveTo(pt.x + 5, pt.y); ctx.lineTo(pt.x + 11, pt.y);
        ctx.moveTo(pt.x, pt.y - 11); ctx.lineTo(pt.x, pt.y - 5);
        ctx.moveTo(pt.x, pt.y + 5); ctx.lineTo(pt.x, pt.y + 11);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // ---- 左下角坐标轴 gizmo（随相机旋转） ----
  if (showGizmo) {
    const origin = { x: 62, y: height - 96 };
    const { right, up } = cameraBasis(camera);
    const axes = [
      { d: [1, 0, 0], color: '#ff7a7a', label: 'X' },
      { d: [0, 1, 0], color: '#7be89a', label: 'Y' },
      { d: [0, 0, 1], color: '#7ab8ff', label: 'Z' },
    ];
    ctx.save();
    ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const ax of axes) {
      const sx = ax.d[0] * right[0] + ax.d[1] * right[1] + ax.d[2] * right[2];
      const sy = -(ax.d[0] * up[0] + ax.d[1] * up[1] + ax.d[2] * up[2]);
      const l = Math.hypot(sx, sy) || 1;
      const ex = origin.x + (sx / l) * 26;
      const ey = origin.y + (sy / l) * 26;
      ctx.strokeStyle = ax.color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(origin.x, origin.y);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.fillStyle = ax.color;
      ctx.fillText(ax.label, origin.x + (sx / l) * 38, origin.y + (sy / l) * 38);
    }
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.beginPath();
    ctx.arc(origin.x, origin.y, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

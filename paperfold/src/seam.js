// 目标接缝：两条尚未连接的自由边在当前进度下的未合拢距离。
// 间隙用两端点配对误差表示——完全合拢时两条边重合，两个值都为 0。

import { distance, sub } from './math3d.js';
import { worldPoint } from './kinematics.js';

function vertexPoint(model, state, faceId, vertexId) {
  const v = model.vertexList[model.vertexIndex.get(vertexId)];
  return worldPoint(state, faceId, [v.x, v.y]);
}

export function seamGap(model, state) {
  const seam = model.targetSeam;
  if (!seam) return null;
  const entries = Object.entries(seam.edges);
  const [faceA, edgeA] = entries[0];
  const [faceB, edgeB] = entries[1];

  const a0 = vertexPoint(model, state, faceA, edgeA[0]);
  const a1 = vertexPoint(model, state, faceA, edgeA[1]);
  const b0 = vertexPoint(model, state, faceB, edgeB[0]);
  const b1 = vertexPoint(model, state, faceB, edgeB[1]);

  // 顶点编号没有跨面含义，取两种配对中较小的一组。
  const direct = distance(a0, b0) + distance(a1, b1);
  const swapped = distance(a0, b1) + distance(a1, b0);
  const matched = direct <= swapped
    ? { from: [a0, a1], to: [b0, b1], reversed: false }
    : { from: [a0, a1], to: [b1, b0], reversed: true };

  const endpointGaps = [
    distance(matched.from[0], matched.to[0]),
    distance(matched.from[1], matched.to[1]),
  ];
  const midGap = distance(
    [(a0[0] + a1[0]) / 2, (a0[1] + a1[1]) / 2, (a0[2] + a1[2]) / 2],
    [(b0[0] + b1[0]) / 2, (b0[1] + b1[1]) / 2, (b0[2] + b1[2]) / 2],
  );
  return {
    seamId: seam.id,
    faceA,
    faceB,
    endpointGaps,
    maxGap: Math.max(...endpointGaps),
    midGap,
    edgeLength: distance(a0, a1),
    segments: matched,
    // 两条边方向是否反向对齐，辅助诊断“边对上了但朝向拧着”的情况。
    directionDot: dot3(
      normalize3(sub(a1, a0)),
      normalize3(sub(matched.to[1], matched.to[0])),
    ),
  };
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(a) {
  const len = Math.hypot(a[0], a[1], a[2]);
  return len < 1e-12 ? [0, 0, 0] : [a[0] / len, a[1] / len, a[2] / len];
}

// 接缝分析：12 条边逐像素比较、8 个角三来源对照、按面汇总。
// 输入为每个面的 RGBA 像素数组（Uint8ClampedArray，尺寸 n×n）与各面旋转配置。
import {
  BASIS, EDGES, CORNERS, edgePoint, projectPointToFaceUV, faceUVToImageUV,
} from './cube.js';

export function readPixel(data, n, x, y) {
  const i = (y * n + x) * 4;
  return [data[i], data[i + 1], data[i + 2]];
}

// 面上一点 -> 贴近边缘的纹素像素坐标（应用面内旋转后的图像坐标）。
// 边界坐标被钳到最内侧半个纹素，保证取到的是边缘那一圈纹素。
function edgePixel(face, p, rot, n) {
  let [s, t] = projectPointToFaceUV(face, p);
  const lo = 0.5 / n;
  const hi = 1 - lo;
  s = Math.min(hi, Math.max(lo, s));
  t = Math.min(hi, Math.max(lo, t));
  const [si, ti] = faceUVToImageUV(s, t, rot);
  return {
    x: Math.min(n - 1, Math.floor(si * n)),
    y: Math.min(n - 1, Math.floor(ti * n)),
    s,
    t,
  };
}

const colorDiff = (a, b) => Math.max(
  Math.abs(a[0] - b[0]),
  Math.abs(a[1] - b[1]),
  Math.abs(a[2] - b[2]),
);

// 逐像素比较 12 条边。沿每条边的规范空间方向行走，两侧面各自投影取像素，
// 因此需要反向读取的边会被自动正确配对；reversedA/B 仅作为报告信息。
export function compareEdges(faceData, n, rotations = {}) {
  return EDGES.map((edge) => {
    const [A, B] = edge.faces;
    let maxDiff = -1;
    let maxAt = null;
    let sum = 0;
    const trackA = [];
    const trackB = [];
    for (let k = 0; k < n; k += 1) {
      const tau = -1 + (2 * (k + 0.5)) / n;
      const p = edgePoint(edge, tau);
      const pa = edgePixel(A, p, rotations[A] || 0, n);
      const pb = edgePixel(B, p, rotations[B] || 0, n);
      const ca = readPixel(faceData[A], n, pa.x, pa.y);
      const cb = readPixel(faceData[B], n, pb.x, pb.y);
      const diff = colorDiff(ca, cb);
      sum += diff;
      if (diff > maxDiff) {
        maxDiff = diff;
        maxAt = { k, tau, a: { ...pa, color: ca }, b: { ...pb, color: cb } };
      }
      trackA.push(pa);
      trackB.push(pb);
    }
    const travel = (track) => {
      const first = track[0];
      const last = track[track.length - 1];
      const dx = last.x - first.x;
      const dy = last.y - first.y;
      return Math.abs(dx) >= Math.abs(dy) ? dx : dy;
    };
    return {
      key: edge.key,
      faces: [A, B],
      cornerFrom: edge.cornerFrom,
      cornerTo: edge.cornerTo,
      maxDiff,
      maxAt,
      meanDiff: sum / n,
      reversedA: travel(trackA) < 0,
      reversedB: travel(trackB) < 0,
    };
  });
}

// 8 个角：每个角列出三个面的来源像素与颜色，以及三者间最大两两差。
export function compareCorners(faceData, n, rotations = {}) {
  return CORNERS.map((corner) => {
    const sources = corner.faces.map((face) => {
      const px = edgePixel(face, corner.c, rotations[face] || 0, n);
      return { face, x: px.x, y: px.y, color: readPixel(faceData[face], n, px.x, px.y) };
    });
    let maxPair = 0;
    for (let i = 0; i < sources.length; i += 1) {
      for (let j = i + 1; j < sources.length; j += 1) {
        maxPair = Math.max(maxPair, colorDiff(sources[i].color, sources[j].color));
      }
    }
    return { corner: corner.c, sources, maxPair };
  });
}

// 按面汇总：每个面取其 4 条边的最大/平均差，用于定位异常面。
export function summarizeFaces(edgeResults) {
  const summary = {};
  for (const face of Object.keys(BASIS)) {
    summary[face] = { face, maxDiff: 0, meanDiff: 0, edges: [] };
  }
  for (const result of edgeResults) {
    for (const face of result.faces) {
      const entry = summary[face];
      entry.maxDiff = Math.max(entry.maxDiff, result.maxDiff);
      entry.meanDiff += result.meanDiff / 4;
      entry.edges.push(result.key);
    }
  }
  return Object.values(summary).sort((a, b) => b.maxDiff - a.maxDiff);
}

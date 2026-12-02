// 表面选区：以「节点 + 三角面序号」为键的集合；
// 从起始面沿共享边泛洪，可按折角 / 分组 / 标注边界 / 非流形边停止。
// 面积与边长全部使用节点变换后的世界坐标（非均匀缩放在此生效）。

import { angleBetweenDeg } from './math.js';
import { unitToMeter } from './units.js';

export const DEFAULT_EXPAND_OPTIONS = Object.freeze({
  maxAngleDeg: 40,        // 相邻面法向夹角超过该值即在折角处停止；180 表示不按折角停
  stopOnGroup: true,      // 跨分组边界停止
  stopOnAnnotation: true, // 跨标注边界边停止
  stopAtNonManifold: true,// 跨 >=3 面共享的非流形边停止
  angleEpsDeg: 1e-7,
});

export function faceKey(nodeId, face) {
  return `${nodeId}#${face}`;
}

export function parseFaceKey(key) {
  const hash = key.indexOf('#');
  return { nodeId: key.slice(0, hash), face: Number(key.slice(hash + 1)) };
}

// 从 (nodeId, seedFace) 泛洪，返回选中键集合（只在同一节点内沿共享边传播）。
export function floodRegion(model, nodeId, seedFace, options = {}) {
  const opts = { ...DEFAULT_EXPAND_OPTIONS, ...options };
  const node = model.nodeById.get(nodeId);
  if (!node) throw new Error(`未知节点: ${nodeId}`);
  if (!Number.isInteger(seedFace) || seedFace < 0 || seedFace >= node.faceCount) {
    throw new Error(`起始面越界: ${nodeId}#${seedFace}`);
  }

  const selected = new Set();
  const visited = new Uint8Array(node.faceCount);
  const queue = [seedFace];
  visited[seedFace] = 1;
  selected.add(faceKey(nodeId, seedFace));

  const { edges, faceEdgeIds } = node;

  while (queue.length) {
    const f = queue.pop();
    for (let slot = 0; slot < 3; slot++) {
      const edgeId = faceEdgeIds[f * 3 + slot];
      const edge = edges[edgeId];

      for (const g of edge.faces) {
        if (g === f || visited[g]) continue;

        // 非流形边：一条边关联 >=3 个面，默认不在此扩散。
        if (opts.stopAtNonManifold && edge.faces.length >= 3) continue;

        // 标注边界：该边被显式标记为annotation boundary。
        if (opts.stopOnAnnotation && node.annotationEdges.has(edge.key)) continue;

        // 已有分组边界：两面分组不同（含无分组 -1 与有分组之间）即停止。
        if (opts.stopOnGroup && node.faceGroup[f] !== node.faceGroup[g]) continue;

        // 折角：相邻面法向夹角（实际变换后的表面）超过阈值则停止。
        if (opts.maxAngleDeg < 180) {
          const a = [node.normals[f * 3], node.normals[f * 3 + 1], node.normals[f * 3 + 2]];
          const b = [node.normals[g * 3], node.normals[g * 3 + 1], node.normals[g * 3 + 2]];
          const ang = angleBetweenDeg(a, b);
          if (ang > opts.maxAngleDeg + opts.angleEpsDeg) continue;
        }

        visited[g] = 1;
        selected.add(faceKey(nodeId, g));
        queue.push(g);
      }
    }
  }
  return selected;
}

export class Selection {
  constructor(model, keys = []) {
    this.model = model;
    this.keys = new Set(keys);
  }

  static empty(model) {
    return new Selection(model);
  }

  has(nodeId, face) {
    return this.keys.has(faceKey(nodeId, face));
  }

  add(nodeId, face) {
    this.keys.add(faceKey(nodeId, face));
  }

  delete(nodeId, face) {
    return this.keys.delete(faceKey(nodeId, face));
  }

  // 单脸切换，返回切换后是否选中。
  toggle(nodeId, face) {
    const k = faceKey(nodeId, face);
    if (this.keys.has(k)) {
      this.keys.delete(k);
      return false;
    }
    this.keys.add(k);
    return true;
  }

  clear() {
    this.keys.clear();
  }

  replace(keys) {
    this.keys = new Set(keys);
  }

  union(keys) {
    for (const k of keys) this.keys.add(k);
  }

  subtract(keys) {
    for (const k of keys) this.keys.delete(k);
  }

  // 以起始面泛洪并【替换】当前选区。
  growReplace(nodeId, face, options) {
    const region = floodRegion(this.model, nodeId, face, options);
    this.replace(region);
    return region;
  }

  growAdd(nodeId, face, options) {
    const region = floodRegion(this.model, nodeId, face, options);
    this.union(region);
    return region;
  }

  growSubtract(nodeId, face, options) {
    const region = floodRegion(this.model, nodeId, face, options);
    this.subtract(region);
    return region;
  }

  selectAll() {
    for (const node of this.model.nodes) {
      for (let f = 0; f < node.faceCount; f++) this.keys.add(faceKey(node.id, f));
    }
  }

  invert() {
    const next = new Set();
    for (const node of this.model.nodes) {
      for (let f = 0; f < node.faceCount; f++) {
        const k = faceKey(node.id, f);
        if (!this.keys.has(k)) next.add(k);
      }
    }
    this.keys = next;
  }

  toFaceMap() {
    const map = new Map();
    for (const k of this.keys) {
      const { nodeId, face } = parseFaceKey(k);
      if (!map.has(nodeId)) map.set(nodeId, []);
      map.get(nodeId).push(face);
    }
    for (const arr of map.values()) arr.sort((a, b) => a - b);
    return map;
  }

  get size() {
    return this.keys.size;
  }
}

function edgeWorldLength(node, edge) {
  const p = node.worldPositions;
  const ax = p[edge.a * 3], ay = p[edge.a * 3 + 1], az = p[edge.a * 3 + 2];
  const bx = p[edge.b * 3], by = p[edge.b * 3 + 1], bz = p[edge.b * 3 + 2];
  return Math.hypot(ax - bx, ay - by, az - bz);
}

// 统计选区面积（声明单位²）与边界长度（声明单位）。
// 选区边界 = 关联面中恰有 1 个被选中的边（外轮廓 + 孔洞环 + 选区切口）。
export function computeStats(model, selection) {
  const keys = selection instanceof Selection ? selection.keys : selection;
  const unit = model.units;
  const toM = unitToMeter(unit);

  let areaUnit2 = 0;
  let faceCount = 0;
  const sourceFacesByNode = new Map();
  const selectedFacesByNode = new Map();
  const boundaryEdges = [];

  for (const node of model.nodes) {
    const tally = new Map(); // edgeKey -> 选中面计数
    let nodeArea = 0;
    let nodeCount = 0;
    const sourceSet = new Set();

    for (const k of keys) {
      const { nodeId, face } = parseFaceKey(k);
      if (nodeId !== node.id) continue;
      if (face < 0 || face >= node.faceCount) continue;
      nodeCount++;
      faceCount++;
      nodeArea += node.faceArea[face];
      sourceSet.add(node.sourceFaces[face]);
      for (let slot = 0; slot < 3; slot++) {
        const edgeId = node.faceEdgeIds[face * 3 + slot];
        const edge = node.edges[edgeId];
        tally.set(edge.key, (tally.get(edge.key) ?? 0) + 1);
      }
    }

    areaUnit2 += nodeArea;
    if (nodeCount > 0) {
      selectedFacesByNode.set(node.id, nodeCount);
      sourceFacesByNode.set(node.id, [...sourceSet].sort((a, b) => a - b));
    }

    for (const [key, count] of tally) {
      if (count !== 1) continue;
      const edge = node.topology.edgeByKey.get(key);
      if (!edge) continue;
      boundaryEdges.push({
        nodeId: node.id,
        key,
        edgeId: edge.id,
        length: edgeWorldLength(node, edge),
        worldA: [node.worldPositions[edge.a * 3], node.worldPositions[edge.a * 3 + 1], node.worldPositions[edge.a * 3 + 2]],
        worldB: [node.worldPositions[edge.b * 3], node.worldPositions[edge.b * 3 + 1], node.worldPositions[edge.b * 3 + 2]],
      });
    }
  }

  const boundaryLengthUnit = boundaryEdges.reduce((s, e) => s + e.length, 0);

  return {
    unit,
    faceCount,
    areaUnit2,
    areaM2: areaUnit2 * toM * toM,
    boundaryLengthUnit,
    boundaryLengthM: boundaryLengthUnit * toM,
    boundaryEdgeCount: boundaryEdges.length,
    boundaryEdges,
    sourceFacesByNode,
    selectedFacesByNode,
  };
}

// 供测试/自检比较两次统计是否完全一致（与相机无关的结果指纹）。
export function statsSignature(stats) {
  return [
    stats.faceCount,
    stats.boundaryEdgeCount,
    stats.areaUnit2.toFixed(12),
    stats.boundaryLengthUnit.toFixed(12),
  ].join('|');
}

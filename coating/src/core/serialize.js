// 选区文件导出/导入。选区文档可内嵌完整网格描述符，
// 因此单个 .sel.json 即可在任意时候重新打开并恢复红色选区与统计。

import { SELECTION_FORMAT } from './model.js';
import { Selection, computeStats } from './selection.js';

export class SelectionFormatError extends Error {}
export class FingerprintMismatchError extends Error {
  constructor(expected, actual) {
    super(`选区与当前模型指纹不一致（选区 ${expected}，模型 ${actual}）。请先载入对应网格，或直接打开内嵌网格的选区文件。`);
    this.name = 'FingerprintMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

export function buildSelectionDocument(model, selection, options = null, camera = null, nowIso = null) {
  const stats = computeStats(model, selection);
  const faceMap = selection.toFaceMap();
  const faces = {};
  for (const [nodeId, arr] of faceMap) faces[nodeId] = arr;

  return {
    format: SELECTION_FORMAT,
    version: 1,
    createdAt: nowIso ?? new Date().toISOString(),
    mesh: {
      name: model.name,
      units: model.units,
      fingerprint: model.fingerprint,
      descriptor: model.descriptor, // 内嵌原始描述符，保证自包含可重开
    },
    expandOptions: options ?? null,
    camera: camera
      ? {
          yaw: camera.yaw, pitch: camera.pitch, distance: camera.distance,
          target: [...camera.target], fovDeg: camera.fovDeg,
        }
      : null,
    selection: { faces },
    stats: {
      unit: stats.unit,
      faceCount: stats.faceCount,
      areaUnit2: stats.areaUnit2,
      areaM2: stats.areaM2,
      boundaryLengthUnit: stats.boundaryLengthUnit,
      boundaryLengthM: stats.boundaryLengthM,
      boundaryEdgeCount: stats.boundaryEdgeCount,
    },
  };
}

export function parseSelectionDocument(text) {
  let doc;
  try {
    doc = typeof text === 'string' ? JSON.parse(text) : text;
  } catch (err) {
    throw new SelectionFormatError(`选区文件 JSON 解析失败：${err.message}`);
  }
  if (!doc || doc.format !== SELECTION_FORMAT) {
    throw new SelectionFormatError('不是 cast-coating-selection/1 选区文件');
  }
  if (!doc.selection || typeof doc.selection !== 'object' || !doc.selection.faces) {
    throw new SelectionFormatError('选区文件缺少 selection.faces');
  }
  return doc;
}

export function selectionDocumentHasMesh(doc) {
  return Boolean(doc?.mesh?.descriptor && doc.mesh.descriptor.positions !== undefined || doc?.mesh?.descriptor?.geometry);
}

// 把选区文档应用到已创建的模型；指纹不符默认抛错。
export function applySelectionDocument(model, doc, { strictFingerprint = true } = {}) {
  const fp = doc?.mesh?.fingerprint;
  if (strictFingerprint && fp && fp !== model.fingerprint) {
    throw new FingerprintMismatchError(fp, model.fingerprint);
  }
  const selection = Selection.empty(model);
  const faces = doc.selection.faces;
  for (const [nodeId, arr] of Object.entries(faces)) {
    const node = model.nodeById.get(nodeId);
    if (!node) throw new SelectionFormatError(`选区引用了模型中不存在的节点：${nodeId}`);
    if (!Array.isArray(arr)) throw new SelectionFormatError(`节点 ${nodeId} 的面列表不是数组`);
    for (const f of arr) {
      if (!Number.isInteger(f) || f < 0 || f >= node.faceCount) {
        throw new SelectionFormatError(`选区面序号越界：${nodeId}#${f}（节点共 ${node.faceCount} 面）`);
      }
      selection.add(nodeId, f);
    }
  }
  return selection;
}

export function downloadTextFile(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

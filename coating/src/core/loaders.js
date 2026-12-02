// 本地网格文件加载：
//   - .castmesh.json / 我们的原生描述符（cast-coating-mesh/1）
//   - .obj：解析 v/f、g/o 分组、`# units: mm` 之类单位注释，多边形扇形三角化
//   - .stl：ASCII 与二进制；STL 顶点不共享，按坐标容差焊接
// 所有加载结果都是统一的扁平描述符，交给 createModel。

import { MESH_FORMAT, SELECTION_FORMAT } from './model.js';
import { normalizeUnit } from './units.js';

export class MeshLoadError extends Error {}

function fileNameStem(name) {
  return String(name || 'mesh').replace(/\.[^.]+$/, '');
}

function detectUnitInComment(line) {
  const m = line.match(/(?:unit|units|单位)\s*[:=：]?\s*([A-Za-z]+|毫米|厘米|米|英寸|公厘|公分|吋)/i);
  if (!m) return null;
  return normalizeUnit(m[1]);
}

// ---------- 原生 JSON ----------

export function parseMeshJson(text, { fallbackUnit = 'mm', sourceName = '' } = {}) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new MeshLoadError(`JSON 解析失败：${err.message}`);
  }
  if (doc && doc.format === SELECTION_FORMAT) {
    throw new MeshLoadError('这是选区文件，请用“导入选区”打开');
  }
  if (doc && doc.format === MESH_FORMAT) {
    if (!doc.units) doc.units = fallbackUnit;
    return doc;
  }
  // 兼容最简形状 { positions, indices, units } / { vertices, faces }
  const positions = doc?.positions ?? doc?.vertices ?? doc?.coords;
  const indices = doc?.indices ?? doc?.faces ?? doc?.triangles;
  if (Array.isArray(positions) && Array.isArray(indices)) {
    const flatIndices = Array.isArray(indices[0])
      ? indices.flatMap((t) => [Number(t[0]), Number(t[1]), Number(t[2])])
      : indices.map(Number);
    return {
      format: MESH_FORMAT,
      name: doc.name ?? fileNameStem(sourceName),
      units: normalizeUnit(doc.units) ?? fallbackUnit,
      positions,
      indices: flatIndices,
      transform: doc.transform,
      groups: doc.groups,
      annotationEdges: doc.annotationEdges,
    };
  }
  throw new MeshLoadError('无法识别的 JSON 网格描述符（需要 positions + indices 或 cast-coating-mesh/1）');
}

// ---------- OBJ ----------

export function parseOBJ(text, { unit = 'mm', sourceName = '' } = {}) {
  const lines = String(text).split(/\r?\n/);
  const positions = [];
  const indices = [];
  const sourceFaces = [];
  const groups = [];
  let currentGroup = null;
  let declaredUnit = null;
  let polygonId = 0;

  const resolveIndex = (token, vertexCount) => {
    const head = String(token).split('/')[0];
    const n = parseInt(head, 10);
    if (!Number.isInteger(n)) throw new MeshLoadError(`非法 OBJ 顶点引用: ${token}`);
    // OBJ 索引 1 基；负数表示相对于当前顶点数的反向索引（-1 = 最后一个）。
    return n < 0 ? vertexCount + n : n - 1;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (!declaredUnit) declaredUnit = detectUnitInComment(line);
      continue;
    }
    const tokens = line.split(/\s+/);
    const tag = tokens[0];

    if (tag === 'v') {
      const x = Number(tokens[1]);
      const y = Number(tokens[2]);
      const z = Number(tokens[3]);
      if (![x, y, z].every(Number.isFinite)) throw new MeshLoadError('OBJ 顶点坐标不是有限数');
      positions.push(x, y, z);
    } else if (tag === 'g' || tag === 'o') {
      const name = tokens.slice(1).join(' ').trim() || `分组 ${groups.length + 1}`;
      currentGroup = { id: `obj-group-${groups.length}`, name, faces: [] };
      groups.push(currentGroup);
    } else if (tag === 'f') {
      const refs = tokens.slice(1);
      if (refs.length < 3) { polygonId++; continue; }
      const vertexCount = positions.length / 3;
      const verts = refs.map((r) => resolveIndex(r, vertexCount));
      for (let k = 1; k < verts.length - 1; k++) {
        const triIndex = indices.length / 3;
        indices.push(verts[0], verts[k], verts[k + 1]);
        sourceFaces.push(polygonId);
        if (currentGroup) currentGroup.faces.push(triIndex);
      }
      polygonId++;
    }
    // vn / vt / mtllib / usemtl / s 等忽略：几何以 v/f 为准。
  }

  if (indices.length === 0) throw new MeshLoadError('OBJ 中没有找到三角面（f 记录）');

  // 计算包围盒以设定焊接容差（OBJ 一般共享 v 索引，容差仅用于合并完全重合的重复顶点）。
  let diag = 0;
  {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], positions[i + k]);
        max[k] = Math.max(max[k], positions[i + k]);
      }
    }
    diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  }

  return {
    format: MESH_FORMAT,
    name: fileNameStem(sourceName) || 'OBJ 模型',
    source: 'obj',
    units: declaredUnit ?? normalizeUnit(unit) ?? 'mm',
    positions,
    indices,
    sourceFaces,
    groups: groups.filter((g) => g.faces.length > 0),
    weldTolerance: diag * 1e-9,
  };
}

// ---------- STL ----------

function stlDescriptorFromTriangles(vertices, { unit, sourceName, binary }) {
  // vertices: 每 9 个数一个三角形（3 顶点 × xyz），顶点互不共享。
  const positions = [];
  const indices = [];
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < vertices.length / 9; t++) {
    const base = t * 9;
    for (let v = 0; v < 3; v++) {
      const x = vertices[base + v * 3];
      const y = vertices[base + v * 3 + 1];
      const z = vertices[base + v * 3 + 2];
      positions.push(x, y, z);
      for (let k = 0; k < 3; k++) {
        const val = k === 0 ? x : k === 1 ? y : z;
        min[k] = Math.min(min[k], val);
        max[k] = Math.max(max[k], val);
      }
    }
    const vi = t * 3;
    indices.push(vi, vi + 1, vi + 2);
  }
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return {
    format: MESH_FORMAT,
    name: fileNameStem(sourceName) || 'STL 模型',
    source: binary ? 'stl-binary' : 'stl-ascii',
    units: normalizeUnit(unit) ?? 'mm', // STL 本身不带单位，由导入选择器指定
    positions,
    indices,
    // float32 精度下共享边端点可能有微小差异，按包围盒百万分之一焊接。
    weldTolerance: Math.max(diag * 1e-6, 1e-7),
  };
}

export function parseASCIISTL(text, { unit = 'mm', sourceName = '' } = {}) {
  const vertices = [];
  const re = /vertex\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    vertices.push(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  if (vertices.length < 9) throw new MeshLoadError('ASCII STL 中没有找到顶点数据');
  if (vertices.length % 9 !== 0) throw new MeshLoadError('ASCII STL 顶点数量不是 9 的倍数');
  return stlDescriptorFromTriangles(vertices, { unit, sourceName, binary: false });
}

export function parseBinarySTL(buffer, { unit = 'mm', sourceName = '' } = {}) {
  const dv = buffer instanceof ArrayBuffer ? new DataView(buffer) : new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (dv.byteLength < 84) throw new MeshLoadError('二进制 STL 长度不足 84 字节');
  const triCount = dv.getUint32(80, true);
  const expected = 84 + triCount * 50;
  if (expected !== dv.byteLength) {
    throw new MeshLoadError(`二进制 STL 长度与三角面数不符（声明 ${triCount} 面，需要 ${expected} 字节，实际 ${dv.byteLength}）`);
  }
  const vertices = [];
  let offset = 84;
  for (let t = 0; t < triCount; t++) {
    offset += 12; // 法向量
    for (let i = 0; i < 9; i++) {
      vertices.push(dv.getFloat32(offset, true));
      offset += 4;
    }
    offset += 2; // 属性字节
  }
  return stlDescriptorFromTriangles(vertices, { unit, sourceName, binary: true });
}

// 统一入口：data 为字符串（文本类）或 ArrayBuffer（STL 二进制）。
export function parseMeshFile(fileName, data, { unit = 'mm' } = {}) {
  const name = String(fileName ?? 'mesh');
  const ext = name.toLowerCase().split('.').pop();

  if (ext === 'obj' || (typeof data === 'string' && /^\s*#?\s*(?:\w+\s+)?v\s+/m.test(data) && !/facet/i.test(data.slice(0, 2000)))) {
    return parseOBJ(typeof data === 'string' ? data : new TextDecoder().decode(data), { unit, sourceName: name });
  }
  if (ext === 'stl') {
    if (typeof data === 'string') return parseASCIISTL(data, { unit, sourceName: name });
    // 嗅探二进制：长度自洽即按二进制，否则按文本解码后解析 ASCII。
    const dv = new DataView(data);
    const triCount = dv.byteLength >= 84 ? dv.getUint32(80, true) : 0;
    if (dv.byteLength === 84 + triCount * 50) {
      return parseBinarySTL(data, { unit, sourceName: name });
    }
    return parseASCIISTL(new TextDecoder().decode(data), { unit, sourceName: name });
  }
  if (ext === 'json' || ext === 'castmesh') {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    return parseMeshJson(text, { fallbackUnit: unit, sourceName: name });
  }
  // 无扩展名或未知：按内容嗅探。
  if (typeof data === 'string') {
    const head = data.slice(0, 4000);
    if (/^\s*solid\b/i.test(head) && /facet\s+normal/i.test(head)) return parseASCIISTL(data, { unit, sourceName: name });
    if (/(^|\n)\s*f\s+\S/.test(data)) return parseOBJ(data, { unit, sourceName: name });
    try {
      JSON.parse(data);
      return parseMeshJson(data, { fallbackUnit: unit, sourceName: name });
    } catch {
      throw new MeshLoadError(`不支持的文件类型: .${ext}（内容不是可识别的 OBJ/STL/JSON 网格）`);
    }
  }
  throw new MeshLoadError(`不支持的文件类型: .${ext}`);
}

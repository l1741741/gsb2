// 三角网格数据模型与本地文件解析。
//
// 主格式（带面编号与单位的 JSON，见 fixtures/*.json）：
// {
//   "format": "wall-thickness-mesh/1",
//   "name": "等厚校准盒",
//   "unit": "mm",
//   "vertices": [[x, y, z], ...],
//   "faces": [ { "id": "EB-PZ-01", "v": [0, 1, 2], "group": "+Z 顶面" } ]
// }
//
// 同时支持导入 OBJ（面编号按面记录顺序赋为 F00001…，单位取 `# unit: mm` 注释，
// 组取 g/usemtl）与 STL（ASCII / 二进制；STL 无面编号与单位，按顺序编号，
// 单位由调用方传入）。所有解析结果都是同一个 Mesh 结构。

import { triangleCross, length } from './math3d.js';

export const MESH_FORMAT = 'wall-thickness-mesh/1';

export function makeFaceId(index) {
  return `F${String(index + 1).padStart(5, '0')}`;
}

function finitePoint(p, where) {
  if (!Array.isArray(p) || p.length < 3 || !p.every((n) => Number.isFinite(n))) {
    throw new TypeError(`${where} 必须是三个有限数字 [x, y, z]`);
  }
  return [p[0], p[1], p[2]];
}

// 构造网格。faces 元素可为 { id, v:[i,j,k], group } 或裸数组 [i,j,k]。
export function createMesh({
  name = '未命名网格',
  unit = 'mm',
  vertices = [],
  faces = [],
  sourceFormat = 'json',
  sourceFile = null,
} = {}) {
  if (!Array.isArray(vertices) || vertices.length === 0) {
    throw new TypeError('网格至少需要一个顶点');
  }
  const verts = vertices.map((p, i) => finitePoint(p, `vertices[${i}]`));
  if (!Array.isArray(faces) || faces.length === 0) {
    throw new TypeError('网格至少需要一个三角形面');
  }

  const normalizedFaces = faces.map((raw, index) => {
    const isArray = Array.isArray(raw);
    const spec = isArray ? { v: raw } : raw ?? {};
    const v = spec.v ?? spec.indices;
    if (!Array.isArray(v) || v.length !== 3) {
      throw new TypeError(`faces[${index}] 必须包含三个顶点索引 v:[i,j,k]`);
    }
    const indices = v.map((idx) => {
      const n = Number(idx);
      if (!Number.isInteger(n) || n < 0 || n >= verts.length) {
        throw new RangeError(`faces[${index}] 顶点索引越界: ${idx}`);
      }
      return n;
    });
    const id = spec.id !== undefined && spec.id !== null && String(spec.id).length > 0
      ? String(spec.id)
      : makeFaceId(index);
    const group = spec.group !== undefined && spec.group !== null && String(spec.group).length > 0
      ? String(spec.group)
      : '默认面组';

    const [a, b, c] = indices.map((vi) => verts[vi]);
    const cross = triangleCross(a, b, c);
    const area2 = length(cross); // 叉积模长 = 二倍面积
    const normal = area2 > 1e-18 ? [cross[0] / area2, cross[1] / area2, cross[2] / area2] : [0, 0, 0];

    return { id, v: indices, group, normal, area2, index };
  });

  const faceById = new Map();
  for (const face of normalizedFaces) {
    if (faceById.has(face.id)) {
      throw new Error(`面编号重复: ${face.id}`);
    }
    faceById.set(face.id, face);
  }

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of verts) {
    for (let k = 0; k < 3; k += 1) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const diag = Math.hypot(size[0], size[1], size[2]);

  const groups = [...new Set(normalizedFaces.map((f) => f.group))];
  const groupCounts = new Map();
  for (const f of normalizedFaces) groupCounts.set(f.group, (groupCounts.get(f.group) ?? 0) + 1);

  return {
    name: String(name),
    unit: String(unit ?? 'mm'),
    sourceFormat,
    sourceFile,
    vertices: verts,
    faces: normalizedFaces,
    faceById,
    groups,
    groupCounts,
    bounds: { min, max, size, diag: diag > 0 ? diag : 1 },
  };
}

// 程序化建网格时按坐标intern顶点，保证共享坐标的面共享索引（边拓扑正确）。
export function createMeshBuilder({ name = '未命名网格', unit = 'mm', sourceFormat = 'built' } = {}) {
  const coords = [];
  const indexByKey = new Map();
  const faces = [];

  function vertex(p) {
    const point = finitePoint(p, 'builder.vertex');
    const key = `${point[0].toFixed(12)}|${point[1].toFixed(12)}|${point[2].toFixed(12)}`;
    let idx = indexByKey.get(key);
    if (idx === undefined) {
      idx = coords.length;
      indexByKey.set(key, idx);
      coords.push(point);
    }
    return idx;
  }

  // 添加四边形（两个三角形）。hint 为期望的绕向法向；若自动绕向与 hint 相反则翻转。
  // corners 为按四边形顺序的 4 个点；hint 给出该面“朝外”的方向（用于保证绕向一致）。
  // 返回新建的两个面编号。
  function quad(corners, hint, { idPrefix = 'Q', group = '默认面组' } = {}) {
    const [p0, p1, p2, p3] = corners;
    const i0 = vertex(p0);
    const i1 = vertex(p1);
    const i2 = vertex(p2);
    const i3 = vertex(p3);
    const n = triangleCross(p0, p1, p2);
    const align = hint ? n[0] * hint[0] + n[1] * hint[1] + n[2] * hint[2] : 1;
    const flip = align < 0;
    const tris = flip ? [[i0, i2, i1], [i0, i3, i2]] : [[i0, i1, i2], [i0, i2, i3]];
    const ids = [];
    for (const v of tris) {
      const id = `${idPrefix}-${String(faces.length).padStart(3, '0')}`;
      faces.push({ id, v, group });
      ids.push(id);
    }
    return ids;
  }

  function triangle(points, { idPrefix = 'T', group = '默认面组', hint = null } = {}) {
    const [p0, p1, p2] = points;
    const i0 = vertex(p0);
    const i1 = vertex(p1);
    const i2 = vertex(p2);
    let v = [i0, i1, i2];
    if (hint) {
      const n = triangleCross(p0, p1, p2);
      if (n[0] * hint[0] + n[1] * hint[1] + n[2] * hint[2] < 0) v = [i0, i2, i1];
    }
    const id = `${idPrefix}-${String(faces.length).padStart(4, '0')}`;
    faces.push({ id, v, group });
    return id;
  }

  function build() {
    return createMesh({ name, unit, vertices: coords, faces, sourceFormat });
  }

  return { vertex, quad, triangle, build, get faceCount() { return faces.length; } };
}

// ---- 顶点焊接：STL 每个三角形自带顶点，需按坐标合并才能恢复共边拓扑 ----
function weldTriangles(rawTriangles) {
  const vertices = [];
  const indexByKey = new Map();
  const faces = [];
  for (const tri of rawTriangles) {
    const indices = tri.map((p) => {
      const key = `${p[0]}|${p[1]}|${p[2]}`;
      let idx = indexByKey.get(key);
      if (idx === undefined) {
        idx = vertices.length;
        indexByKey.set(key, idx);
        vertices.push([p[0], p[1], p[2]]);
      }
      return idx;
    });
    faces.push(indices);
  }
  return { vertices, faces };
}

function parseJsonMesh(text, fallbackName, unitOverride) {
  const data = JSON.parse(text);
  if (Array.isArray(data)) {
    // 宽松形式：[[[x,y,z],...], ...] 不支持；要求对象格式。
    throw new Error('JSON 网格需要是包含 vertices 与 faces 的对象');
  }
  const unit = unitOverride ?? data.unit ?? 'mm';
  const mesh = createMesh({
    name: data.name ?? fallbackName ?? 'JSON 网格',
    unit,
    vertices: data.vertices ?? [],
    faces: data.faces ?? data.triangles ?? [],
    sourceFormat: 'json',
  });
  mesh.format = data.format ?? null;
  return mesh;
}

function parseObj(text, fallbackName, unitOverride) {
  const vertices = [];
  const faces = [];
  let name = fallbackName ?? 'OBJ 网格';
  let unit = unitOverride ?? null;
  let group = 'OBJ 默认组';
  let faceOrder = 0;

  const resolveIndex = (token) => {
    let idx = Number.parseInt(token, 10);
    if (!Number.isInteger(idx)) throw new Error(`OBJ 面顶点索引无法解析: ${token}`);
    if (idx < 0) idx = vertices.length + idx + 1; // OBJ 负索引相对当前顶点数
    return idx - 1; // 转 0-based
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      const unitMatch = line.match(/#\s*(?:@)?unit(?:s)?\s*[:=]?\s*([A-Za-z]+)/i);
      if (unitMatch && !unitOverride) unit = unitMatch[1].toLowerCase();
      continue;
    }
    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === 'v') {
      vertices.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (tag === 'o') {
      name = parts.slice(1).join(' ') || name;
    } else if (tag === 'g' || tag === 'usemtl') {
      group = parts.slice(1).join(' ') || group;
    } else if (tag === 'f') {
      const cornerTokens = parts.slice(1);
      const cornerIndices = cornerTokens.map((token) => resolveIndex(token.split('/')[0]));
      // 支持四边形/多边形：扇形三角化（输入约定为三角网格，多边形仅作容错）。
      for (let k = 1; k + 1 < cornerIndices.length; k += 1) {
        faces.push({
          id: makeFaceId(faceOrder),
          v: [cornerIndices[0], cornerIndices[k], cornerIndices[k + 1]],
          group,
        });
        faceOrder += 1;
      }
    }
  }
  if (faces.length === 0) throw new Error('OBJ 中没有解析到任何 f 面');
  return createMesh({
    name,
    unit: unit ?? unitOverride ?? 'mm',
    vertices,
    faces,
    sourceFormat: 'obj',
  });
}

function parseAsciiStl(text, fallbackName, unit) {
  const rawTriangles = [];
  let name = fallbackName ?? 'STL 网格';
  const solidMatch = text.match(/^\s*solid\s+(.+?)\s*$/m);
  if (solidMatch) name = solidMatch[1].trim() || name;
  const vertexRe = /vertex\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/g;
  const facets = text.split(/\bendfacet\b/i);
  for (const facet of facets) {
    const pts = [];
    let m;
    vertexRe.lastIndex = 0;
    while ((m = vertexRe.exec(facet)) !== null) {
      pts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
    }
    if (pts.length >= 3) rawTriangles.push([pts[0], pts[1], pts[2]]);
  }
  if (rawTriangles.length === 0) throw new Error('ASCII STL 中没有解析到 facet');
  const { vertices, faces } = weldTriangles(rawTriangles);
  return createMesh({
    name, unit: unit ?? 'mm', vertices,
    faces: faces.map((v, i) => ({ id: makeFaceId(i), v, group: 'STL 表面' })),
    sourceFormat: 'stl-ascii',
  });
}

function parseBinaryStl(buffer, fallbackName, unit) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 84) throw new Error('二进制 STL 文件过短');
  const count = view.getUint32(80, true);
  const expected = 84 + count * 50;
  if (expected !== buffer.byteLength) {
    throw new Error(`二进制 STL 长度与面数不符（期望 ${expected} 字节，实际 ${buffer.byteLength}）`);
  }
  const rawTriangles = [];
  let offset = 84;
  for (let i = 0; i < count; i += 1) {
    // 法向 3 float 跳过；顶点 9 float
    offset += 12;
    const pts = [];
    for (let k = 0; k < 3; k += 1) {
      pts.push([
        view.getFloat32(offset, true), view.getFloat32(offset + 4, true), view.getFloat32(offset + 8, true),
      ]);
      offset += 12;
    }
    offset += 2; // attribute byte count
    rawTriangles.push(pts);
  }
  const { vertices, faces } = weldTriangles(rawTriangles);
  return createMesh({
    name: fallbackName ?? '二进制 STL', unit: unit ?? 'mm', vertices,
    faces: faces.map((v, i) => ({ id: makeFaceId(i), v, group: 'STL 表面' })),
    sourceFormat: 'stl-binary',
  });
}

// 从文本解析（JSON / OBJ / ASCII STL 自动识别）。
export function parseMeshText(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('parseMeshText 需要字符串');
  const head = text.trimStart().slice(0, 400);
  if (head.startsWith('{') || head.startsWith('[')) {
    return parseJsonMesh(text, options.filename, options.unit);
  }
  if (/^\s*solid\b/i.test(head) && /facet\s+normal/i.test(text.slice(0, 2000))) {
    return parseAsciiStl(text, options.filename, options.unit);
  }
  if (/(^|\n)\s*f\s+\S/.test(text) && /(^|\n)\s*v\s+/.test(text)) {
    return parseObj(text, options.filename, options.unit);
  }
  // 最后尝试 JSON（可能开头有 BOM 等）
  return parseJsonMesh(text, options.filename, options.unit);
}

// 从文件 ArrayBuffer 载入：优先识别二进制 STL，否则按文本解析。
export function parseMeshBuffer(buffer, options = {}) {
  if (buffer instanceof ArrayBuffer) {
    const bytes = new Uint8Array(buffer);
    const count = bytes.length >= 84 ? new DataView(buffer).getUint32(80, true) : 0;
    const looksBinaryStl = count > 0 && 84 + count * 50 === buffer.byteLength;
    // ASCII STL 也可能满足长度巧合的概率极低；再用头部可打印性辅助判断。
    const headerText = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(200, bytes.length)));
    const asciiStl = /solid/i.test(headerText) && /facet/i.test(headerText + new TextDecoder().decode(bytes.subarray(0, Math.min(4000, bytes.length))));
    if (looksBinaryStl && !asciiStl) {
      return parseBinaryStl(buffer, options.filename, options.unit);
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    return parseMeshText(text, options);
  }
  if (typeof buffer === 'string') return parseMeshText(buffer, options);
  throw new TypeError('parseMeshBuffer 需要 ArrayBuffer 或文本');
}

// 序列化为我们的主 JSON 格式。
export function meshToJson(mesh) {
  return JSON.stringify({
    format: MESH_FORMAT,
    name: mesh.name,
    unit: mesh.unit,
    vertices: mesh.vertices,
    faces: mesh.faces.map((f) => ({ id: f.id, v: f.v, group: f.group })),
  }, null, 2);
}

// 序列化为 OBJ（带单位注释与组名），供通用软件打开与往返核对。
export function meshToObj(mesh) {
  const lines = [
    '# Wall thickness review fixture / mesh export',
    `# unit: ${mesh.unit}`,
    `o ${mesh.name.replace(/\s+/g, '_')}`,
  ];
  for (const p of mesh.vertices) lines.push(`v ${p.map((n) => Number(n.toFixed(10))).join(' ')}`);
  let lastGroup = null;
  for (const f of mesh.faces) {
    if (f.group !== lastGroup) {
      lines.push(`g ${f.group.replace(/\s+/g, '_')}`);
      lastGroup = f.group;
    }
    lines.push(`f ${f.v.map((i) => i + 1).join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

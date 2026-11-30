// JSON 纸模的校验与规范化构建。
// 校验不抛异常：parseModel 收集全部问题并给出具体原因，errors 非空时不产出模型。
//
// 输入结构：
// {
//   name?: string,
//   vertices: [{ id, x, y }],
//   faces:    [{ id, vertices: [vertexId, ...] }],
//   creases:  [{ id, facePair: [faceId, faceId],
//                edges: { [faceId]: [vertexId, vertexId], ... },
//                direction: 'valley' | 'mountain', endAngle: number(度) }],
//   targetSeam?: { id?, edges: { [faceId]: [vertexId, vertexId], ... } }
// }

const EPS_AREA = 1e-9;

function issue(code, message, ref = undefined) {
  return { code, message, ref };
}

function orientation2(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a, b, p) {
  if (Math.abs(orientation2(a, b, p)) > 1e-9) return false;
  return (
    p[0] >= Math.min(a[0], b[0]) - 1e-9 && p[0] <= Math.max(a[0], b[0]) + 1e-9 &&
    p[1] >= Math.min(a[1], b[1]) - 1e-9 && p[1] <= Math.max(a[1], b[1]) + 1e-9
  );
}

// 非相邻边相交（含端点触碰）即视为自交多边形。
function isSimplePolygon(points) {
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const adjacent = (j === i + 1) || (i === 0 && j === n - 1);
      if (adjacent) continue;
      const a = points[i];
      const b = points[(i + 1) % n];
      const c = points[j];
      const d = points[(j + 1) % n];
      const d1 = orientation2(c, d, a);
      const d2 = orientation2(c, d, b);
      const d3 = orientation2(a, b, c);
      const d4 = orientation2(a, b, d);
      const proper =
        ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
        ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
      const touch =
        onSegment(c, d, a) || onSegment(c, d, b) ||
        onSegment(a, b, c) || onSegment(a, b, d);
      if (proper || touch) return false;
    }
  }
  return true;
}

function polygonArea(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

function hasCycle(adjacency) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  for (const id of adjacency.keys()) color.set(id, WHITE);
  const stack = [];
  for (const start of adjacency.keys()) {
    if (color.get(start) !== WHITE) continue;
    stack.push({ id: start, parent: null });
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const { id, parent } = frame;
      if (color.get(id) === WHITE) {
        color.set(id, GRAY);
        frame.cursor = 0;
      }
      const neighbors = adjacency.get(id);
      if (frame.cursor >= neighbors.length) {
        color.set(id, BLACK);
        stack.pop();
        continue;
      }
      const next = neighbors[frame.cursor].face;
      frame.cursor += 1;
      if (color.get(next) === GRAY && next !== parent) return [id, next];
      if (color.get(next) === WHITE) stack.push({ id: next, parent: id });
    }
  }
  return null;
}

export function validateModel(input) {
  const issues = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    issues.push(issue('NOT_OBJECT', '模型必须是 JSON 对象，包含 vertices / faces / creases 三个数组'));
    return issues;
  }
  const { vertices, faces, creases } = input;
  if (!Array.isArray(vertices)) issues.push(issue('MISSING_VERTICES', 'vertices 必须是顶点数组'));
  if (!Array.isArray(faces)) issues.push(issue('MISSING_FACES', 'faces 必须是面数组'));
  if (!Array.isArray(creases)) issues.push(issue('MISSING_CREASES', 'creases 必须是折缝数组'));
  if (Array.isArray(vertices) && vertices.length === 0) {
    issues.push(issue('NO_VERTICES', 'vertices 不能为空：纸模至少需要顶点'));
  }
  if (Array.isArray(faces) && faces.length === 0) {
    issues.push(issue('NO_FACES', 'faces 不能为空：纸模至少需要一个面'));
  }
  if (issues.length) return issues;

  // ---- 顶点 ----
  const vertexCoord = new Map();
  const seenVertexIds = new Set();
  vertices.forEach((v, index) => {
    if (!v || typeof v !== 'object') {
      issues.push(issue('VERTEX_BAD_SHAPE', `vertices[${index}] 必须是含 id/x/y 的对象`, String(index)));
      return;
    }
    if (seenVertexIds.has(v.id)) {
      issues.push(issue('VERTEX_DUPLICATE_ID', `顶点编号重复：${v.id}`, v.id));
    }
    seenVertexIds.add(v.id);
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) {
      issues.push(issue('VERTEX_BAD_COORD', `顶点 ${v.id} 的 x/y 必须是有限数值`, v.id));
    } else {
      vertexCoord.set(v.id, [v.x, v.y]);
    }
  });

  // ---- 面 ----
  const faceVertexIds = new Map();
  const seenFaceIds = new Set();
  faces.forEach((f, index) => {
    if (!f || typeof f !== 'object') {
      issues.push(issue('FACE_BAD_SHAPE', `faces[${index}] 必须是含 id/vertices 的对象`, String(index)));
      return;
    }
    if (seenFaceIds.has(f.id)) {
      issues.push(issue('FACE_DUPLICATE_ID', `面编号重复：${f.id}`, f.id));
    }
    seenFaceIds.add(f.id);
    if (!Array.isArray(f.vertices) || f.vertices.length < 3) {
      issues.push(issue('FACE_TOO_FEW', `面 ${f.id} 至少需要 3 个顶点`, f.id));
      return;
    }
    const localSeen = new Set();
    for (const vid of f.vertices) {
      if (!vertexCoord.has(vid)) {
        issues.push(issue('FACE_UNKNOWN_VERTEX', `面 ${f.id} 引用了不存在的顶点：${vid}`, f.id));
      } else if (localSeen.has(vid)) {
        issues.push(issue('FACE_REPEATED_VERTEX', `面 ${f.id} 内顶点重复出现：${vid}`, f.id));
      }
      localSeen.add(vid);
    }
    if (f.vertices.every((vid) => vertexCoord.has(vid)) && !localSeen.has(undefined)) {
      const points = f.vertices.map((vid) => vertexCoord.get(vid));
      const area = polygonArea(points);
      if (Math.abs(area) < EPS_AREA) {
        issues.push(issue('FACE_DEGENERATE', `面 ${f.id} 面积为 0（共线或退化），无法折叠`, f.id));
      } else if (!isSimplePolygon(points)) {
        issues.push(issue('FACE_SELF_INTERSECT', `面 ${f.id} 的边自相交，纸模只支持简单多边形`, f.id));
      }
    }
    faceVertexIds.set(f.id, [...f.vertices]);
  });

  // ---- 折缝 ----
  const seenCreaseIds = new Set();
  const seenPairs = new Map();
  const adjacency = new Map([...seenFaceIds].map((id) => [id, []]));
  creases.forEach((c, index) => {
    if (!c || typeof c !== 'object') {
      issues.push(issue('CREASE_BAD_SHAPE', `creases[${index}] 必须是对象`, String(index)));
      return;
    }
    if (seenCreaseIds.has(c.id)) {
      issues.push(issue('CREASE_DUPLICATE_ID', `折缝编号重复：${c.id}`, c.id));
    }
    seenCreaseIds.add(c.id);

    const pair = c.facePair;
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1]) {
      issues.push(issue('CREASE_BAD_FACE_PAIR',
        `折缝 ${c.id} 的 facePair 必须是两个不同的面编号`, c.id));
      return;
    }
    const [fa, fb] = pair;
    if (!seenFaceIds.has(fa) || !seenFaceIds.has(fb)) {
      issues.push(issue('CREASE_UNKNOWN_FACE',
        `折缝 ${c.id} 引用了不存在的面：${!seenFaceIds.has(fa) ? fa : fb}`, c.id));
      return;
    }
    const pairKey = [fa, fb].sort().join('|');
    if (seenPairs.has(pairKey)) {
      issues.push(issue('CREASE_DUPLICATE_PAIR',
        `面 ${fa} 与 ${fb} 之间已有折缝 ${seenPairs.get(pairKey)}，同一对边不允许两条折缝`, c.id));
    } else {
      seenPairs.set(pairKey, c.id);
    }

    // 共享边校验：两个面各给一条两端点边，端点集合必须一致且落在各自面的相邻顶点上。
    const edges = c.edges;
    if (!edges || typeof edges !== 'object') {
      issues.push(issue('CREASE_BAD_EDGES', `折缝 ${c.id} 缺少 edges 共享边定义`, c.id));
      return;
    }
    const edgeOf = (faceId) => edges[faceId];
    for (const faceId of [fa, fb]) {
      const edge = edgeOf(faceId);
      if (!Array.isArray(edge) || edge.length !== 2) {
        issues.push(issue('CREASE_BAD_EDGES',
          `折缝 ${c.id} 缺少面 ${faceId} 上的边（需要两个顶点编号）`, c.id));
        continue;
      }
      const [u, w] = edge;
      if (!vertexCoord.has(u) || !vertexCoord.has(w)) {
        issues.push(issue('CREASE_UNKNOWN_VERTEX',
          `折缝 ${c.id} 在面 ${faceId} 上的边引用了不存在的顶点：${!vertexCoord.has(u) ? u : w}`, c.id));
        continue;
      }
      const ring = faceVertexIds.get(faceId) ?? [];
      const iu = ring.indexOf(u);
      const iw = ring.indexOf(w);
      if (iu === -1 || iw === -1) {
        issues.push(issue('CREASE_EDGE_NOT_ON_FACE',
          `折缝 ${c.id} 的端点 ${iu === -1 ? u : w} 不属于面 ${faceId}，共享边必须是该面的边`, c.id));
        continue;
      }
      const ringDistance = Math.abs(iu - iw);
      if (ringDistance !== 1 && ringDistance !== ring.length - 1) {
        issues.push(issue('CREASE_EDGE_NOT_ON_FACE',
          `折缝 ${c.id} 在面 ${faceId} 上的顶点 ${u}、${w} 不相邻，不是一条有效边`, c.id));
      }
    }
    const ea = edges[fa];
    const eb = edges[fb];
    if (Array.isArray(ea) && Array.isArray(eb) && ea.length === 2 && eb.length === 2) {
      const setA = new Set(ea);
      const setB = new Set(eb);
      if (setA.size === 2 && setB.size === 2 &&
        (setA.size !== setB.size || [...setA].some((v) => !setB.has(v)))) {
        issues.push(issue('CREASE_EDGES_MISMATCH',
          `折缝 ${c.id} 的两条边端点不一致：面 ${fa} 为 [${ea.join(', ')}]，面 ${fb} 为 [${eb.join(', ')}]，共享边必须是同一对顶点`, c.id));
      }
    }

    if (c.direction !== 'valley' && c.direction !== 'mountain') {
      issues.push(issue('CREASE_DIRECTION_INVALID',
        `折缝 ${c.id} 的 direction 必须是 'valley'（谷折）或 'mountain'（山折），实际为 ${JSON.stringify(c.direction)}`, c.id));
    }
    if (!Number.isFinite(c.endAngle) || c.endAngle < 0 || c.endAngle > 360) {
      issues.push(issue('CREASE_ANGLE_INVALID',
        `折缝 ${c.id} 的 endAngle 必须是 0 到 360 之间的角度数值`, c.id));
    }
    adjacency.get(fa)?.push({ face: fb, crease: c.id });
    adjacency.get(fb)?.push({ face: fa, crease: c.id });
  });

  // ---- 折缝环（面邻接图中的环）----
  if (!issues.some((it) => it.code.startsWith('CREASE_BAD') || it.code === 'CREASE_UNKNOWN_FACE')) {
    const cycle = hasCycle(adjacency);
    if (cycle) {
      issues.push(issue('CREASE_GRAPH_CYCLE',
        `折缝构成环：面 ${cycle[0]} 与 ${cycle[1]} 之间存在多余接合路径；本工具按树状继承计算运动，请删除环上的一条折缝或改用目标接缝表达需要合拢的自由边`));
    }
  }

  // ---- 目标接缝 ----
  const seam = input.targetSeam;
  if (seam !== undefined && seam !== null) {
    if (typeof seam !== 'object' || !seam.edges || typeof seam.edges !== 'object') {
      issues.push(issue('SEAM_BAD_SHAPE', 'targetSeam 必须包含 edges 字段（面 -> 两个顶点）'));
    } else {
      const keys = Object.keys(seam.edges);
      if (keys.length !== 2) {
        issues.push(issue('SEAM_BAD_EDGES', `目标接缝需要恰好两条边，实际给了 ${keys.length} 条`, seam.id));
      }
      for (const faceId of keys) {
        if (!seenFaceIds.has(faceId)) {
          issues.push(issue('SEAM_UNKNOWN_FACE', `目标接缝引用了不存在的面：${faceId}`, seam.id));
          continue;
        }
        const edge = seam.edges[faceId];
        if (!Array.isArray(edge) || edge.length !== 2 || edge.some((v) => !vertexCoord.has(v))) {
          issues.push(issue('SEAM_BAD_EDGES',
            `目标接缝在面 ${faceId} 上的边无效（需要两个已定义顶点）`, seam.id));
          continue;
        }
        const ring = faceVertexIds.get(faceId) ?? [];
        const iu = ring.indexOf(edge[0]);
        const iw = ring.indexOf(edge[1]);
        if (iu === -1 || iw === -1) {
          issues.push(issue('SEAM_EDGE_NOT_ON_FACE',
            `目标接缝的顶点 ${iu === -1 ? edge[0] : edge[1]} 不属于面 ${faceId}`, seam.id));
        } else {
          const ringDistance = Math.abs(iu - iw);
          if (ringDistance !== 1 && ringDistance !== ring.length - 1) {
            issues.push(issue('SEAM_EDGE_NOT_ON_FACE',
              `目标接缝在面 ${faceId} 上的顶点 ${edge[0]}、${edge[1]} 不相邻，不是一条有效边`, seam.id));
          }
        }
      }
      const creaseJoined = creases.some((c) => Array.isArray(c.facePair) &&
        keys.length === 2 && c.facePair.includes(keys[0]) && c.facePair.includes(keys[1]));
      if (creaseJoined) {
        issues.push(issue('SEAM_IS_CREASE',
          `目标接缝的两个面已由折缝直接接合，该间隙恒为 0；目标接缝应指定尚未连接的自由边`, seam.id));
      }
    }
  }

  return issues;
}

export function parseModel(input) {
  const issues = validateModel(input);
  const errors = issues.filter((it) => it.severity !== 'warning');
  if (errors.length) return { model: null, issues };

  const vertexIndex = new Map();
  const vertexList = input.vertices.map((v, i) => {
    vertexIndex.set(v.id, i);
    return { id: v.id, x: v.x, y: v.y };
  });

  const faceIndex = new Map();
  const faces = input.faces.map((f) => {
    let ids = [...f.vertices];
    const points = ids.map((vid) => {
      const v = vertexList[vertexIndex.get(vid)];
      return [v.x, v.y];
    });
    // 统一为逆时针，保证耳切三角化与法向方向一致。
    if (polygonArea(points) < 0) {
      ids = ids.reverse();
      points.reverse();
    }
    const face = {
      id: f.id,
      vertices: ids,
      point2: points,
      vertexGlobal: ids.map((vid) => vertexIndex.get(vid)),
    };
    faceIndex.set(f.id, face);
    return face;
  });

  const creases = input.creases.map((c) => ({
    id: c.id,
    a: c.facePair[0],
    b: c.facePair[1],
    edgeA: [...c.edges[c.facePair[0]]],
    edgeB: [...c.edges[c.facePair[1]]],
    direction: c.direction,
    endAngle: c.endAngle,
  }));

  const adjacency = new Map(faces.map((f) => [f.id, []]));
  for (const c of creases) {
    adjacency.get(c.a).push({ face: c.b, crease: c.id });
    adjacency.get(c.b).push({ face: c.a, crease: c.id });
  }

  let targetSeam = null;
  if (input.targetSeam) {
    const entries = Object.entries(input.targetSeam.edges);
    targetSeam = {
      id: input.targetSeam.id ?? 'seam',
      edges: Object.fromEntries(entries.map(([faceId, edge]) => [faceId, [...edge]])),
    };
  }

  const model = {
    name: input.name ?? '未命名纸模',
    vertexList,
    vertexIndex,
    faces,
    faceIndex,
    creases,
    adjacency,
    targetSeam,
  };
  return { model, issues };
}

// 网格可制造性/拓扑校验。
//
// 支持的输入：彼此分离或嵌套、闭合、相邻面绕向一致的三角网格。
// 校验内容：
//  - 退化面（重复顶点或叉积面积近乎 0）
//  - 开放边（仅被 1 个三角形使用）——缺面/破洞的直接信号
//  - 朝向冲突（一条两边共享的边被两个面按同一方向 traversal，
//    说明绕向不一致；闭合一致网格中共享边必须被反向经过）
//  - 非流形边（被 3 个及以上三角形共用）
//  - 连通分量数量（分离实体 / 嵌套壳体通常是多个分量）

const DEGEN_AREA2_REL = 1e-12; // 叉积模长阈值 = 1e-12 * diag^2

export function edgeKey(a, b) {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

export function validateMesh(mesh) {
  const issues = [];
  const diag2 = mesh.bounds.diag * mesh.bounds.diag;
  const degenArea2 = DEGEN_AREA2_REL * diag2;

  const degenerateFaceIds = new Set();
  for (const face of mesh.faces) {
    const [i0, i1, i2] = face.v;
    const repeated = i0 === i1 || i1 === i2 || i0 === i2;
    if (repeated || face.area2 <= degenArea2) {
      degenerateFaceIds.add(face.id);
      issues.push({
        code: 'degenerate-face',
        severity: 'error',
        message: `退化面 ${face.id}（${face.group}）：${repeated ? '存在重复顶点' : '三顶点共线/面积近零'}，无法确定法向`,
        faceIds: [face.id],
      });
    }
  }

  // 边表：key 为无向顶点对，记录每条有向经过。
  const edgeMap = new Map();
  for (const face of mesh.faces) {
    for (let k = 0; k < 3; k += 1) {
      const from = face.v[k];
      const to = face.v[(k + 1) % 3];
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      const key = `${lo}_${hi}`;
      let rec = edgeMap.get(key);
      if (!rec) {
        rec = { key, a: lo, b: hi, uses: [] };
        edgeMap.set(key, rec);
      }
      rec.uses.push({ faceId: face.id, from, to, direction: from === lo ? 1 : -1 });
    }
  }

  const openEdges = [];
  const orientationConflicts = [];
  const nonManifoldEdges = [];
  const openEdgeKeys = new Set();
  const issueFaceIds = new Set(degenerateFaceIds);

  for (const rec of edgeMap.values()) {
    if (rec.uses.length === 1) {
      const use = rec.uses[0];
      openEdges.push({
        key: rec.key, a: rec.a, b: rec.b,
        faceId: use.faceId,
        pointA: mesh.vertices[rec.a],
        pointB: mesh.vertices[rec.b],
      });
      openEdgeKeys.add(rec.key);
      issueFaceIds.add(use.faceId);
      issues.push({
        code: 'open-edge',
        severity: 'warning',
        message: `开放边 ${rec.key}（顶点 ${rec.a}–${rec.b}，仅属于面 ${use.faceId}）：网格不闭合，射线可能从缺面/破洞逸出`,
        edge: { a: rec.a, b: rec.b },
        faceIds: [use.faceId],
      });
    } else if (rec.uses.length === 2) {
      const [u1, u2] = rec.uses;
      if (u1.direction === u2.direction) {
        orientationConflicts.push({ key: rec.key, a: rec.a, b: rec.b, faceIds: [u1.faceId, u2.faceId] });
        issueFaceIds.add(u1.faceId);
        issueFaceIds.add(u2.faceId);
        issues.push({
          code: 'orientation-conflict',
          severity: 'error',
          message: `朝向不一致：边 ${rec.key} 被面 ${u1.faceId} 与 ${u2.faceId} 同向绕经，内/外法向无法统一`,
          edge: { a: rec.a, b: rec.b },
          faceIds: [u1.faceId, u2.faceId],
        });
      }
    } else {
      nonManifoldEdges.push({
        key: rec.key, a: rec.a, b: rec.b,
        faceIds: rec.uses.map((u) => u.faceId),
      });
      for (const u of rec.uses) issueFaceIds.add(u.faceId);
      issues.push({
        code: 'non-manifold-edge',
        severity: 'warning',
        message: `非流形边 ${rec.key} 被 ${rec.uses.length} 个面共用（${rec.uses.map((u) => u.faceId).join(', ')}）`,
        edge: { a: rec.a, b: rec.b },
        faceIds: rec.uses.map((u) => u.faceId),
      });
    }
  }

  // 连通分量：以“共享边”的面为邻接（退化面也参与，尽量反映拓扑）。
  const parent = new Map();
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(x) !== x) {
      const next = parent.get(x);
      parent.set(x, root);
      x = next;
    }
    return root;
  };
  const union = (a, b) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const face of mesh.faces) parent.set(face.id, face.id);
  for (const rec of edgeMap.values()) {
    for (let i = 1; i < rec.uses.length; i += 1) {
      union(rec.uses[0].faceId, rec.uses[i].faceId);
    }
  }
  const componentMap = new Map();
  for (const face of mesh.faces) {
    const root = find(face.id);
    if (!componentMap.has(root)) componentMap.set(root, []);
    componentMap.get(root).push(face.id);
  }
  const components = [...componentMap.values()].map((ids, i) => ({
    index: i + 1,
    faceCount: ids.length,
    faceIds: ids,
    groups: [...new Set(ids.map((id) => mesh.faceById.get(id)?.group).filter(Boolean))],
  }));

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const status = issues.length === 0 ? 'clean' : errorCount > 0 ? 'invalid' : 'issues';

  return {
    status, // clean | issues（仅警告） | invalid（含错误）
    clean: issues.length === 0,
    issues,
    edgeCount: edgeMap.size,
    openEdges,
    openEdgeKeys,
    orientationConflicts,
    nonManifoldEdges,
    degenerateFaceIds: [...degenerateFaceIds],
    issueFaceIds: [...issueFaceIds],
    componentCount: components.length,
    components,
    counts: {
      vertices: mesh.vertices.length,
      faces: mesh.faces.length,
      edges: edgeMap.size,
      openEdges: openEdges.length,
      orientationConflicts: orientationConflicts.length,
      nonManifoldEdges: nonManifoldEdges.length,
      degenerateFaces: degenerateFaceIds.size,
      components: components.length,
      errors: errorCount,
      warnings: warningCount,
    },
  };
}

// 供测量模块判断某点是否落在某条开放边上（坐标近似）。
export function pointOnOpenEdge(point, validation, mesh, tol = 1e-6) {
  const scale = mesh.bounds.diag;
  const eps = tol * scale;
  for (const edge of validation.openEdges) {
    const a = mesh.vertices[edge.a];
    const b = mesh.vertices[edge.b];
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const len2 = abx * abx + aby * aby + abz * abz;
    if (len2 === 0) continue;
    const apx = point[0] - a[0];
    const apy = point[1] - a[1];
    const apz = point[2] - a[2];
    const t = (apx * abx + apy * aby + apz * abz) / len2;
    if (t < -1e-9 || t > 1 + 1e-9) continue;
    const cx = a[0] + abx * t - point[0];
    const cy = a[1] + aby * t - point[1];
    const cz = a[2] + abz * t - point[2];
    if (Math.hypot(cx, cy, cz) <= eps) return edge;
  }
  return null;
}

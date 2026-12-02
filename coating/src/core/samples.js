// 自生成样例库：所有几何都用共享顶点的 MeshBuilder 构造（流形索引），
// 每个样例附带可解析的【已知面积/边界长度】场景，供 selfcheck、Node 验证脚本
// 与浏览器内自检共用。坐标单位均为 mm。

import { MESH_FORMAT } from './model.js';

const SQRT2 = Math.SQRT2;

// 简易索引网格构造器：相同坐标返回同一顶点索引，保证相邻面真正共享边。
class MeshBuilder {
  constructor() {
    this.pos = [];
    this.idx = [];
    this.labels = [];
    this.cache = new Map();
  }

  vertex(x, y, z) {
    const key = `${x}|${y}|${z}`;
    let i = this.cache.get(key);
    if (i === undefined) {
      i = this.pos.length / 3;
      this.cache.set(key, i);
      this.pos.push(x, y, z);
    }
    return i;
  }

  tri(a, b, c, label = null) {
    const f = this.idx.length / 3;
    this.idx.push(a, b, c);
    this.labels.push(label);
    return f;
  }

  // 四边形按 (p0,p1,p2,p3) 顺序，扇形拆成 (p0,p1,p2) 与 (p0,p2,p3)。
  quad(p0, p1, p2, p3, label = null) {
    const a = this.vertex(...p0);
    const b = this.vertex(...p1);
    const c = this.vertex(...p2);
    const d = this.vertex(...p3);
    const f0 = this.tri(a, b, c, label);
    this.tri(a, c, d, label);
    return [f0, f0 + 1];
  }

  // 平面多边形（顶点有序）扇形三角化。
  polygon(points, label = null) {
    const ids = points.map((p) => this.vertex(...p));
    const faces = [];
    for (let k = 1; k < ids.length - 1; k++) {
      faces.push(this.tri(ids[0], ids[k], ids[k + 1], label));
    }
    return faces;
  }

  // 轴对齐盒体，6 个面各 2 个三角形，返回每个面的三角面序号。
  box({ center = [0, 0, 0], size = [1, 1, 1], prefix = 'box' } = {}) {
    const [cx, cy, cz] = center;
    const [sx, sy, sz] = size;
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    const x0 = cx - hx, x1 = cx + hx;
    const y0 = cy - hy, y1 = cy + hy;
    const z0 = cz - hz, z1 = cz + hz;
    const tag = (side) => (prefix ? `${prefix}:${side}` : side);
    return {
      '+Z': this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], tag('+Z')),
      '-Z': this.quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], tag('-Z')),
      '+X': this.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], tag('+X')),
      '-X': this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], tag('-X')),
      '+Y': this.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], tag('+Y')),
      '-Y': this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], tag('-Y')),
    };
  }

  output() {
    return { positions: this.pos, indices: this.idx, faceLabels: this.labels };
  }
}

const noBarriers = { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: false, stopAtNonManifold: true };

// ---------- 样例 1：带矩形通孔的铸件（顶面网格 + 分组 + 标注缝） ----------

function buildHoleCasting() {
  const mb = new MeshBuilder();
  const L = 100, W = 60, H = 30;
  const hx = 15, hy = 10; // 通孔半尺寸 30 × 20
  const xs = [-L / 2, -hx, hx, L / 2];
  const ys = [-W / 2, -hy, hy, W / 2];
  const z0 = 0, z1 = H;

  const topFaces = [];
  const bottomFaces = [];
  const outerFaces = [];
  const holeFaces = [];

  // 3×3 网格，中心格是通孔；其余 8 格拼成上下框架。
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (i === 1 && j === 1) continue;
      const xa = xs[i], xb = xs[i + 1];
      const ya = ys[j], yb = ys[j + 1];
      topFaces.push(...mb.quad([xa, ya, z1], [xb, ya, z1], [xb, yb, z1], [xa, yb, z1], `top-cell-${i}-${j}`));
      bottomFaces.push(...mb.quad([xa, ya, z0], [xa, yb, z0], [xb, yb, z0], [xb, ya, z0], `bottom-cell-${i}-${j}`));
    }
  }

  // 外轮廓 12 段（网格顶点把边细分），挤出外壁。
  const outerLoop = [
    [xs[0], ys[0]], [xs[1], ys[0]], [xs[2], ys[0]], [xs[3], ys[0]],
    [xs[3], ys[1]], [xs[3], ys[2]], [xs[3], ys[3]],
    [xs[2], ys[3]], [xs[1], ys[3]], [xs[0], ys[3]],
    [xs[0], ys[2]], [xs[0], ys[1]],
  ];
  for (let k = 0; k < outerLoop.length; k++) {
    const [ax, ay] = outerLoop[k];
    const [bx, by] = outerLoop[(k + 1) % outerLoop.length];
    outerFaces.push(...mb.quad([ax, ay, z0], [bx, by, z0], [bx, by, z1], [ax, ay, z1], 'outer-wall'));
  }

  // 矩形通孔内壁 4 段。
  const innerLoop = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  for (let k = 0; k < innerLoop.length; k++) {
    const [ax, ay] = innerLoop[k];
    const [bx, by] = innerLoop[(k + 1) % innerLoop.length];
    holeFaces.push(...mb.quad([ax, ay, z0], [bx, by, z0], [bx, by, z1], [ax, ay, z1], 'hole-wall'));
  }

  // 标注边界：顶面 y=10 的整条网格线（3 段），作为涂装分区界线。
  const annotationEdges = [];
  for (let i = 0; i < 3; i++) {
    annotationEdges.push([mb.vertex(xs[i], ys[2], z1), mb.vertex(xs[i + 1], ys[2], z1)]);
  }

  const geom = mb.output();
  const descriptor = {
    format: MESH_FORMAT,
    name: '带通孔铸件（镂空 + 标注缝 + 分组）',
    units: 'mm',
    description: '100×60×30 mm 块体，居中 30×20 mm 矩形通孔；顶面网格含一条标注边界缝，面分顶/底/外壁/孔壁四组。',
    ...geom,
    groups: [
      { id: 'top', name: '顶面框架', faces: topFaces },
      { id: 'bottom', name: '底面框架', faces: bottomFaces },
      { id: 'outer', name: '外壁', faces: outerFaces },
      { id: 'hole', name: '孔壁', faces: holeFaces },
    ],
    annotationEdges,
  };

  return {
    id: 'hole-casting',
    title: '样例 1 · 带镂空通孔的铸件',
    descriptor,
    expectTopology: { nonManifoldEdges: 0, vertexContacts: 0, totalFaces: 64 },
    scenarios: [
      {
        id: 'top-frame-coplanar',
        name: '仅共面扩展：选中整个顶面框架（含孔内环）',
        seed: { label: 'top-cell-1-2' },
        options: { maxAngleDeg: 0, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 16, area: 5400, boundary: 420 },
        note: '顶面框架面积 = 100×60 − 30×20 = 5400；边界 = 外周长 320 + 孔周长 100 = 420。',
      },
      {
        id: 'annotation-seam',
        name: '在标注边界缝处停止：仅选 y>10 的顶排三块',
        seed: { label: 'top-cell-1-2' },
        options: { maxAngleDeg: 0, stopOnGroup: false, stopOnAnnotation: true },
        expected: { faceCount: 6, area: 2000, boundary: 240 },
        note: '顶排三块拼成 100×20 矩形（y 从孔边 10 到外沿 30）：面积 2000，周长 2(100+20)=240（含标注缝与孔口段）。',
      },
      {
        id: 'group-top',
        name: '按已有分组停止：顶面组（阈值放开到 180°）',
        seed: { label: 'top-cell-1-2' },
        options: { maxAngleDeg: 180, stopOnGroup: true, stopOnAnnotation: false },
        expected: { faceCount: 16, area: 5400, boundary: 420 },
        note: '角度不再限制，但跨到外壁/孔壁分组时被分组边界挡住。',
      },
      {
        id: 'angle-89-stop',
        name: '折角阈值 89°：90° 壁面被挡住',
        seed: { label: 'top-cell-1-2' },
        options: { maxAngleDeg: 89, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 16, area: 5400, boundary: 420 },
      },
      {
        id: 'angle-91-cross',
        name: '折角阈值 91°：跨过 90° 折角选完整个铸件',
        seed: { label: 'top-cell-1-2' },
        options: { maxAngleDeg: 91, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 64, area: 23400, boundary: 0 },
        note: '总表面积 = 外表面 21600 − 两个孔口 1200 + 孔壁 3000 = 23400；全选闭合体边界为 0。',
      },
      {
        id: 'whole-model',
        name: '全部规则放开：整个通孔铸件',
        seed: { label: 'top-cell-1-2' },
        options: noBarriers,
        expected: { faceCount: 64, area: 23400, boundary: 0 },
      },
    ],
  };
}

// ---------- 样例 2：单条 45° 倒角 ----------

function buildChamferEdge() {
  const mb = new MeshBuilder();
  const L = 80, W = 50, H = 24, c = 6; // 倒角偏移 6 mm，45°
  const x0 = -L / 2, x1 = L / 2;
  const y0 = -W / 2, y1 = W / 2;
  const z0 = 0, z1 = H;
  const xa = x1 - c; // 倒角与顶面交线 x=34
  const za = z1 - c; // 倒角与 +X 面交线 z=18

  const top = mb.quad([x0, y0, z1], [xa, y0, z1], [xa, y1, z1], [x0, y1, z1], 'top');
  const bottom = mb.quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], 'bottom');
  const negX = mb.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], 'negX');
  const posX = mb.quad([x1, y0, z0], [x1, y0, za], [x1, y1, za], [x1, y1, z0], 'posX');
  const chamfer = mb.quad([xa, y0, z1], [x1, y0, za], [x1, y1, za], [xa, y1, z1], 'chamfer');
  const yNeg = mb.polygon(
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, za], [xa, y0, z1], [x0, y0, z1]],
    'yNeg',
  );
  const yPos = mb.polygon(
    [[x0, y1, z0], [x1, y1, z0], [x1, y1, za], [xa, y1, z1], [x0, y1, z1]],
    'yPos',
  );

  const geom = mb.output();
  const descriptor = {
    format: MESH_FORMAT,
    name: '单条 45° 倒角块',
    units: 'mm',
    description: '80×50×24 mm 块体，+X 顶边做 6 mm 等距 45° 倒角；倒角面法向与相邻面均成 45°。',
    ...geom,
    groups: [
      { id: 'grp-top', name: '顶面', faces: top },
      { id: 'grp-chamfer', name: '倒角面', faces: chamfer },
      { id: 'grp-posx', name: '+X 侧面', faces: posX },
      { id: 'grp-rest', name: '其余面', faces: [...bottom, ...negX, ...yNeg, ...yPos] },
    ],
  };

  const chamferArea = W * c * SQRT2; // 300√2
  const totalArea = 3700 + 4000 + 1200 + 900 + 2 * 1902 + chamferArea; // 13604 + 300√2
  const patchArea = 3700 + 900 + chamferArea;
  const patchBoundary = 284 + 12 * SQRT2;

  return {
    id: 'chamfer-edge',
    title: '样例 2 · 45° 倒角（折角停止）',
    descriptor,
    expectTopology: { nonManifoldEdges: 0, vertexContacts: 0, totalFaces: 16 },
    scenarios: [
      {
        id: 'top-only-at-40',
        name: '阈值 40°：在 45° 倒角处停止，仅顶面',
        seed: { label: 'top' },
        options: { maxAngleDeg: 40, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 2, area: 3700, boundary: 248 },
        note: '顶面为 74×50 矩形：面积 3700，周长 2(74+50)=248。',
      },
      {
        id: 'angle-44-blocks',
        name: '阈值 44°：45° 倒角仍被挡住',
        seed: { label: 'top' },
        options: { maxAngleDeg: 44, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 2, area: 3700, boundary: 248 },
      },
      {
        id: 'angle-46-crosses',
        name: '阈值 46°：跨过倒角并继续到 +X 侧面',
        seed: { label: 'top' },
        options: { maxAngleDeg: 46, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 6, area: patchArea, boundary: patchBoundary },
        note: `选区 = 顶面 3700 + 倒角 ${chamferArea.toFixed(3)} + 侧面 900；边界 = 284 + 12√2 ≈ ${patchBoundary.toFixed(3)}。`,
      },
      {
        id: 'cross-chamfer-at-60',
        name: '阈值 60°：顶面 + 倒角 + 侧面',
        seed: { label: 'top' },
        options: { maxAngleDeg: 60, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 6, area: patchArea, boundary: patchBoundary },
      },
      {
        id: 'group-top',
        name: '按分组停止：即使 180° 也只选顶面组',
        seed: { label: 'top' },
        options: { maxAngleDeg: 180, stopOnGroup: true, stopOnAnnotation: false },
        expected: { faceCount: 2, area: 3700, boundary: 248 },
      },
      {
        id: 'whole-chamfer-block',
        name: '全连通：倒角块总表面积',
        seed: { label: 'top' },
        options: noBarriers,
        expected: { faceCount: 16, area: totalArea, boundary: 0 },
        note: `解析值 = 13604 + 300√2 ≈ ${totalArea.toFixed(6)} mm²。`,
      },
    ],
  };
}

// ---------- 样例 3：两片仅在一个顶点接触 ----------

function buildVertexTouch() {
  const mb = new MeshBuilder();
  const A = mb.box({ center: [5, 5, 5], size: [10, 10, 10], prefix: 'A' });
  // B 的角点 (10,0,0) 与 A 的角点 (10,0,0) 是同一个缓存顶点；
  // B 向 +x / -y / -z 延伸，与 A 没有任何共享边。
  const B = mb.box({ center: [14, -3, -6], size: [8, 6, 12], prefix: 'B' });
  const geom = mb.output();

  const descriptor = {
    format: MESH_FORMAT,
    name: '两片仅顶点接触的部件',
    units: 'mm',
    description: 'A 为 10 mm 立方体（0..10）³；B 为 8×6×12 长方体，仅以角点 (10,0,0) 与 A 共用同一顶点，无共享边。',
    ...geom,
    groups: [
      { id: 'piece-a', name: '部件 A（10³ 立方体）', faces: Object.values(A).flat() },
      { id: 'piece-b', name: '部件 B（8×6×12）', faces: Object.values(B).flat() },
    ],
  };

  return {
    id: 'vertex-touch',
    title: '样例 3 · 两片只在顶点接触',
    descriptor,
    expectTopology: { nonManifoldEdges: 0, vertexContacts: 1, totalFaces: 24 },
    scenarios: [
      {
        id: 'seed-a-whole',
        name: '从 A 扩展（180°）：不得串到仅顶点接触的 B',
        seed: { label: 'A:+X' },
        options: noBarriers,
        expected: { faceCount: 12, area: 600, boundary: 0 },
        note: 'A 表面积 = 6×10² = 600；边邻接图在接触顶点处不连通。',
      },
      {
        id: 'seed-b-whole',
        name: '从 B 扩展：只选 B（8×6×12）',
        seed: { label: 'B:+Z' },
        options: noBarriers,
        expected: { faceCount: 12, area: 432, boundary: 0 },
        note: 'B 表面积 = 2(8·6 + 8·12 + 6·12) = 432。',
      },
      {
        id: 'seed-a-one-face',
        name: '阈值 30°：从 A 的 +X 面只选该面两片三角',
        seed: { label: 'A:+X' },
        options: { maxAngleDeg: 30, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 2, area: 100, boundary: 40 },
      },
    ],
  };
}

// ---------- 样例 4：非均匀缩放实例 ----------

function buildScaleInstance() {
  const mb = new MeshBuilder();
  mb.box({ center: [0, 0, 0], size: [10, 10, 10], prefix: 'cube' });
  const geometry = mb.output();

  const descriptor = {
    format: MESH_FORMAT,
    name: '非均匀缩放实例',
    units: 'mm',
    description: '同一个 10 mm 立方体几何的两个实例：标准实例与缩放 (1, 0.5, 2) 的实例（实际尺寸 10×5×20 mm）。',
    geometry,
    instances: [
      { id: 'inst-standard', name: '标准实例 10×10×10', transform: { scale: [1, 1, 1], translation: [-25, 0, 0] } },
      { id: 'inst-scaled', name: '非均匀缩放实例 10×5×20', transform: { scale: [1, 0.5, 2], translation: [20, 0, 0] } },
    ],
  };

  return {
    id: 'scale-instance',
    title: '样例 4 · 非均匀缩放实例（实际表面单位）',
    descriptor,
    expectTopology: { nonManifoldEdges: 0, vertexContacts: 0, totalFaces: 24 },
    scenarios: [
      {
        id: 'scaled-top-face',
        name: '缩放实例的 +Z 面：按变换后尺寸算面积/边长',
        seed: { node: 'inst-scaled', label: 'cube:+Z' },
        options: { maxAngleDeg: 0, stopOnGroup: false, stopOnAnnotation: false },
        expected: { faceCount: 2, area: 50, boundary: 30 },
        note: '变换后 +Z 面为 10×5：面积 50 mm²，周长 2(10+5)=30 mm（若忽略缩放会错算成 100/40）。',
      },
      {
        id: 'scaled-whole',
        name: '缩放实例整体表面积 = 700 mm²',
        seed: { node: 'inst-scaled', label: 'cube:+Z' },
        options: noBarriers,
        expected: { faceCount: 12, area: 700, boundary: 0 },
        note: '2(10·5 + 10·20 + 5·20) = 700。',
      },
      {
        id: 'standard-whole',
        name: '标准实例整体 = 600 mm²',
        seed: { node: 'inst-standard', label: 'cube:+Z' },
        options: noBarriers,
        expected: { faceCount: 12, area: 600, boundary: 0 },
      },
      {
        id: 'select-all-nodes',
        name: '全选两个实例：合计 1300 mm²',
        mode: 'all',
        expected: { faceCount: 24, area: 1300, boundary: 0 },
      },
    ],
  };
}

// ---------- 样例 5：非流形边（三条叶片共享一条边） ----------

function buildNonManifoldEdge() {
  const mb = new MeshBuilder();
  const P0 = [0, 0, 0];
  const P1 = [40, 0, 0];
  const blade1 = mb.quad(P0, P1, [40, 20, 0], [0, 20, 0], 'blade1');   // 800
  const blade2 = mb.quad(P0, P1, [40, 0, 20], [0, 0, 20], 'blade2');   // 800
  const blade3 = mb.quad(P0, P1, [40, 10, 10], [0, 10, 10], 'blade3'); // 40×10√2 = 400√2
  const geom = mb.output();

  const descriptor = {
    format: MESH_FORMAT,
    name: '非流形边样例（三叶共边）',
    units: 'mm',
    description: '三个四边形叶片共享同一条 40 mm 边，该边关联 3 个三角面（非流形边）；用于标记与停止规则验证。',
    ...geom,
  };

  return {
    id: 'nonmanifold-edge',
    title: '样例 5 · 非流形边标记',
    descriptor,
    expectTopology: { nonManifoldEdges: 1, nonManifoldEdgeCount: 3, vertexContacts: 0, totalFaces: 6 },
    scenarios: [
      {
        id: 'blade1-stopped-at-nm',
        name: '默认在非流形边处停止：只选叶片 1（含共享边计为选区边界）',
        seed: { label: 'blade1' },
        options: { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: false, stopAtNonManifold: true },
        expected: { faceCount: 2, area: 800, boundary: 120 },
        note: '叶片 1 为 40×20 矩形：面积 800、周长 120；共享非流形边对选区而言也是边界。',
      },
      {
        id: 'cross-nonmanifold',
        name: '允许跨越非流形边：三片全选',
        seed: { label: 'blade1' },
        options: { maxAngleDeg: 180, stopOnGroup: false, stopOnAnnotation: false, stopAtNonManifold: false },
        expected: { faceCount: 6, area: 1600 + 400 * SQRT2, boundary: 200 + 20 * SQRT2 },
        note: '总面积 800+800+400√2；外部边界总长 80+80+(40+20√2) = 200+20√2（共享边计数 3，不计边界）。',
      },
    ],
  };
}

export function buildSampleDescriptors() {
  return [
    buildHoleCasting(),
    buildChamferEdge(),
    buildVertexTouch(),
    buildScaleInstance(),
    buildNonManifoldEdge(),
  ];
}

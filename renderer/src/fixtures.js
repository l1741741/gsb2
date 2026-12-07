// 内置可重建夹具：所有样例都由程序生成闭合/缺面三角网格，
// 并附带“已知答案探针”，用于在浏览器之外用 Node 测试复核测量引擎。
//
// 覆盖任务要求的对照场景：
//  - equal-box      等厚校准盒（实心长方体）：三对相对面的已知边长 10/8/6，两边一致
//  - eccentric-shell 带偏心内腔的壳体：外壳与反向绕向的内腔两个嵌套分量，
//                     已知六向壁厚 4.5/1.5/2.5/2.5/2.0/2.0，验证第一击截断
//  - missing-box    等厚盒去掉 +Z 面：4 条开放边，产生逸出不可用与开放边待确认读数
//  - wedge-prism    直角三角棱柱：法向射线命中纵棱（共边 2 面）与端顶点（多面共点）
//  - pocket-block   带偏心深槽的块体：槽底剩余薄层 1.2（真实打样挖槽场景）
//  - tetra-vertex   正四面体：面重心法向射线命中对顶点（3 面共用交点）

import { createMeshBuilder } from './mesh.js';
import { findFaceContainingPoint } from './raycast.js';

const MM = 'mm';

// 轴对齐长方体的 8 个角点。
function boxCorners(min, max) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  return {
    v000: [x0, y0, z0], v100: [x1, y0, z0], v110: [x1, y1, z0], v010: [x0, y1, z0],
    v001: [x0, y0, z1], v101: [x1, y0, z1], v111: [x1, y1, z1], v011: [x0, y1, z1],
  };
}

// 给长方体添加 6 个四边形。normalMode:
//  'outward'  绕向法向朝外（普通实心盒边界）
//  'inward'   绕向法向朝盒中心（作为壳体空腔边界时，法向指向空腔内=材料外）
function addBox(builder, min, max, { prefix, groupPrefix = '', normalMode = 'outward' }) {
  const c = boxCorners(min, max);
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const cz = (min[2] + max[2]) / 2;
  const hintFor = (mid) => {
    const outward = [mid[0] - cx, mid[1] - cy, mid[2] - cz];
    return normalMode === 'inward' ? outward.map((n) => -n) : outward;
  };
  const sides = [
    { key: 'PX', corners: [c.v100, c.v110, c.v111, c.v101], mid: [max[0], cy, cz], group: `${groupPrefix}+X 面` },
    { key: 'NX', corners: [c.v000, c.v001, c.v011, c.v010], mid: [min[0], cy, cz], group: `${groupPrefix}-X 面` },
    { key: 'PY', corners: [c.v010, c.v011, c.v111, c.v110], mid: [cx, max[1], cz], group: `${groupPrefix}+Y 面` },
    { key: 'NY', corners: [c.v000, c.v100, c.v101, c.v001], mid: [cx, min[1], cz], group: `${groupPrefix}-Y 面` },
    { key: 'PZ', corners: [c.v001, c.v101, c.v111, c.v011], mid: [cx, cy, max[2]], group: `${groupPrefix}+Z 面` },
    { key: 'NZ', corners: [c.v000, c.v010, c.v110, c.v100], mid: [cx, cy, min[2]], group: `${groupPrefix}-Z 面` },
  ];
  const ids = {};
  for (const s of sides) {
    ids[s.key] = builder.quad(s.corners, hintFor(s.mid), { idPrefix: `${prefix}-${s.key}`, group: s.group });
  }
  return ids;
}

function equalBox() {
  const b = createMeshBuilder({ name: '等厚校准盒（10×8×6 mm）', unit: MM });
  const ids = addBox(b, [-5, -4, -3], [5, 4, 3], { prefix: 'EB', groupPrefix: '' });
  const mesh = b.build();
  const probes = [
    { label: '顶面 +Z → 底面 -Z（已知 6.0）', faceIds: ids.PZ, point: [0.7, 0.3, 3], expect: { distance: 6, hitKind: 'face' } },
    { label: '底面 -Z → 顶面 +Z（已知 6.0，对边一致）', faceIds: ids.NZ, point: [0.7, -0.3, -3], expect: { distance: 6 } },
    { label: '+X 面 → -X 面（已知 10.0）', faceIds: ids.PX, point: [5, 0.3, 0.2], expect: { distance: 10 } },
    { label: '-X 面 → +X 面（已知 10.0，对边一致）', faceIds: ids.NX, point: [-5, -0.3, 0.2], expect: { distance: 10 } },
    { label: '+Y 面 → -Y 面（已知 8.0）', faceIds: ids.PY, point: [0.3, 4, 0.2], expect: { distance: 8 } },
    { label: '-Y 面 → +Y 面（已知 8.0，对边一致）', faceIds: ids.NY, point: [0.3, -4, 0.2], expect: { distance: 8 } },
  ];
  return {
    key: 'equal-box', label: '等厚盒', short: '等厚校准盒',
    description: '10×8×6 mm 闭合实心盒。六个面的内法向射线分别命中对侧平行面，已知距离 10 / 8 / 6，三对相对边读数应两两一致。',
    mesh, defaultGroup: '__all__', defaultCount: 18, probes,
  };
}

function eccentricShell() {
  const b = createMeshBuilder({ name: '偏心内腔壳体（外壁 12×10×8，偏心腔）', unit: MM });
  const out = addBox(b, [-6, -5, -4], [6, 5, 4], { prefix: 'ESO', groupPrefix: '外壳·' });
  const inn = addBox(b, [-1.5, -2.5, -2], [4.5, 2.5, 2], {
    prefix: 'ESI', groupPrefix: '内腔·', normalMode: 'inward',
  });
  const mesh = b.build();
  const t = [0.37, 0.23]; // 避开各四边形对角线的横向偏移
  const probes = [
    {
      label: '外壳 +X → 内腔右壁（已知壁厚 1.5，薄）', faceIds: out.PX, point: [6, t[0], t[1]],
      expect: { distance: 1.5, exitGroup: '内腔·+X 面', laterMin: 2 },
    },
    {
      label: '外壳 -X → 内腔左壁（已知壁厚 4.5，厚）', faceIds: out.NX, point: [-6, t[0], t[1]],
      expect: { distance: 4.5, exitGroup: '内腔·-X 面' },
    },
    {
      label: '外壳 +Y → 内腔 +Y（已知 2.5）', faceIds: out.PY, point: [t[0], 5, t[1]],
      expect: { distance: 2.5, exitGroup: '内腔·+Y 面' },
    },
    {
      label: '外壳 -Y → 内腔 -Y（已知 2.5）', faceIds: out.NY, point: [t[0], -5, t[1]],
      expect: { distance: 2.5, exitGroup: '内腔·-Y 面' },
    },
    {
      label: '外壳 +Z → 内腔顶（已知 2.0）', faceIds: out.PZ, point: [t[0], t[1], 4],
      expect: { distance: 2.0, exitGroup: '内腔·+Z 面' },
    },
    {
      label: '外壳 -Z → 内腔底（已知 2.0）', faceIds: out.NZ, point: [t[0], t[1], -4],
      expect: { distance: 2.0, exitGroup: '内腔·-Z 面' },
    },
    {
      label: '内腔 +X 壁反向选面 → 外壳 +X（已知 1.5，验证实体侧判定）',
      faceIds: inn.PX, point: [4.5, t[0], t[1]], expect: { distance: 1.5, exitGroup: '外壳·+X 面' },
    },
  ];
  return {
    key: 'eccentric-shell', label: '偏心壳体', short: '带偏心内腔的壳体',
    description: '外盒 12×10×8，内腔 6×5×4 且中心偏移 (1.5,0,0)。六向壁厚已知：X 向 4.5/1.5、Y 向各 2.5、Z 向各 2.0。射线穿出第一壁进入内腔空气后，后续交点不得计入厚度。',
    mesh, defaultGroup: '__all__', defaultCount: 24, probes,
  };
}

function missingBox() {
  const b = createMeshBuilder({ name: '缺面版本（等厚盒去掉 +Z 面）', unit: MM });
  // 只添加 5 个面；+Z 顶面缺失，四条顶边成为开放边。
  const c = boxCorners([-5, -4, -3], [5, 4, 3]);
  const px = b.quad([c.v100, c.v110, c.v111, c.v101], [1, 0, 0], { idPrefix: 'MB-PX', group: '+X 侧面' });
  const nx = b.quad([c.v000, c.v001, c.v011, c.v010], [-1, 0, 0], { idPrefix: 'MB-NX', group: '-X 侧面' });
  const py = b.quad([c.v010, c.v011, c.v111, c.v110], [0, 1, 0], { idPrefix: 'MB-PY', group: '+Y 侧面' });
  const ny = b.quad([c.v000, c.v100, c.v101, c.v001], [0, -1, 0], { idPrefix: 'MB-NY', group: '-Y 侧面' });
  const nz = b.quad([c.v000, c.v010, c.v110, c.v100], [0, 0, -1], { idPrefix: 'MB-NZ', group: '-Z 底面' });
  const mesh = b.build();
  const probes = [
    {
      label: '底面内点向内 → 顶部缺面逸出（应无可靠结果）', faceIds: nz, point: [0.2, -0.2, -3],
      expect: { status: 'unavailable', reason: 'no-exit-hit' },
    },
    {
      label: '+X 侧顶边（开放边）中点 → 对侧顶开放边（已知 10.0，待确认）',
      faceId: px[1], point: [5, 0, 3],
      expect: { distance: 10, trust: 'pending', hitKind: 'edge', flag: 'open-edge-exit' },
    },
    {
      label: '+X 侧面内点 → -X 侧面（已知 10.0）', faceIds: px, point: [5, 0.37, -0.5],
      expect: { distance: 10, status: 'measured' },
    },
  ];
  return {
    key: 'missing-box', label: '缺面盒', short: '缺面版本（开放边）',
    description: '与等厚盒相同的 10×8×6 盒体，但删除 +Z 顶面。校验应报告 4 条开放边；底面采样射线从缺口逸出（不可用），顶边共点读数带开放边待确认提示，侧面内点仍给出已知 10/8 距离。',
    mesh, defaultGroup: '__all__', defaultCount: 24, probes,
  };
}

function wedgePrism() {
  const b = createMeshBuilder({ name: '共边楔块（直角三角棱柱，高 2）', unit: MM });
  const A0 = [0, 0, -2]; const B0 = [4, 0, -2]; const C0 = [0, 3, -2];
  const A1 = [0, 0, 2]; const B1 = [4, 0, 2]; const C1 = [0, 3, 2];
  const ab = b.quad([A0, B0, B1, A1], [0, -1, 0], { idPrefix: 'WAB', group: 'AB 直角边侧面' });
  const ac = b.quad([A0, C0, C1, A1], [-1, 0, 0], { idPrefix: 'WAC', group: 'AC 直角边侧面' });
  const bc = b.quad([B0, C0, C1, B1], [3, 4, 0], { idPrefix: 'WBC', group: 'BC 斜边侧面' });
  b.triangle([A0, B0, C0], { idPrefix: 'WCAP0', group: '端面 z=-2', hint: [0, 0, -1] });
  b.triangle([A1, B1, C1], { idPrefix: 'WCAP1', group: '端面 z=+2', hint: [0, 0, 1] });
  const mesh = b.build();
  // 斜边 BC: 3x+4y=12；从 A 到 BC 的垂足 D=(36/25,48/25)=(1.44,1.92)，距离 12/5=2.4。
  const D = [36 / 25, 48 / 25];
  const probes = [
    {
      label: '斜边垂足（z=0）法向 → 对向纵棱 A（已知 2.40，两三角共边）',
      faceIds: bc, point: [D[0], D[1], 0],
      expect: { distance: 12 / 5, hitKind: 'edge', tieMin: 2 },
    },
    {
      label: '斜边垂足（z=+2 端）→ 顶点 A1（已知 2.40，多面共用交点）',
      faceId: bc[1], point: [D[0], D[1], 2],
      expect: { distance: 12 / 5, hitKind: 'vertex' },
    },
    {
      label: 'AB 侧面内点 → 斜边面内点（已知 1.875）',
      faceIds: ab, point: [1.5, 0, 0.3],
      expect: { distance: 1.875, hitKind: 'face' },
    },
  ];
  return {
    key: 'wedge-prism', label: '共边楔块', short: '共边/顶点命中对照',
    description: '直角边 4、3 的三角截面沿 Z 拉伸 4。斜边到直角顶点的高为 12/5=2.4：垂足法向射线命中两条侧面共享的纵棱（共边），在端面上则命中三面共用顶点。另含 AB 面内点的普通面内命中 1.875。',
    mesh, defaultGroup: 'BC 斜边侧面', defaultCount: 10, probes,
  };
}

function pocketBlock() {
  const b = createMeshBuilder({ name: '挖槽块（槽底余厚 1.2 mm）', unit: MM });
  const X = [-6, -2, 2, 6];
  const Y = [-5, -1.5, 1.5, 5];
  const Z = [-3, -1.8, 3];

  const pointOn = (fixedAxis, fixed, uAxis, u, vAxis, v) => {
    const p = [0, 0, 0];
    p[fixedAxis] = fixed;
    p[uAxis] = u;
    p[vAxis] = v;
    return p;
  };
  // 在指定平面上按边网格铺四边形；omitCell(i,j) 可挖去一格（槽口）。
  const addGrid = ({ fixedAxis, fixed, uAxis, uEdges, vAxis, vEdges, hint, group, prefix, omit }) => {
    const ids = [];
    for (let i = 0; i + 1 < uEdges.length; i += 1) {
      for (let j = 0; j + 1 < vEdges.length; j += 1) {
        if (omit && omit(i, j)) continue;
        const u0 = uEdges[i]; const u1 = uEdges[i + 1];
        const v0 = vEdges[j]; const v1 = vEdges[j + 1];
        const corners = [
          pointOn(fixedAxis, fixed, uAxis, u0, vAxis, v0),
          pointOn(fixedAxis, fixed, uAxis, u1, vAxis, v0),
          pointOn(fixedAxis, fixed, uAxis, u1, vAxis, v1),
          pointOn(fixedAxis, fixed, uAxis, u0, vAxis, v1),
        ];
        ids.push(...b.quad(corners, hint, { idPrefix: `${prefix}-${i}-${j}`, group }));
      }
    }
    return ids;
  };

  // 顶面环：X×Y 3×3 网格，挖去中央槽口格。
  addGrid({ fixedAxis: 2, fixed: Z[2], uAxis: 0, uEdges: X, vAxis: 1, vEdges: Y,
    hint: [0, 0, 1], group: '顶面环', prefix: 'PK-TOP', omit: (i, j) => i === 1 && j === 1 });
  // 底面完整网格（与侧壁底部分段对齐）。
  addGrid({ fixedAxis: 2, fixed: Z[0], uAxis: 0, uEdges: X, vAxis: 1, vEdges: Y,
    hint: [0, 0, -1], group: '底面', prefix: 'PK-BOT' });
  // 四个外侧壁（带与顶/底一致的分段）。
  addGrid({ fixedAxis: 0, fixed: X[3], uAxis: 1, uEdges: Y, vAxis: 2, vEdges: Z,
    hint: [1, 0, 0], group: '外侧面', prefix: 'PK-PX' });
  addGrid({ fixedAxis: 0, fixed: X[0], uAxis: 1, uEdges: Y, vAxis: 2, vEdges: Z,
    hint: [-1, 0, 0], group: '外侧面', prefix: 'PK-NX' });
  addGrid({ fixedAxis: 1, fixed: Y[3], uAxis: 0, uEdges: X, vAxis: 2, vEdges: Z,
    hint: [0, 1, 0], group: '外侧面', prefix: 'PK-PY' });
  addGrid({ fixedAxis: 1, fixed: Y[0], uAxis: 0, uEdges: X, vAxis: 2, vEdges: Z,
    hint: [0, -1, 0], group: '外侧面', prefix: 'PK-NY' });
  // 槽壁（槽口矩形 → 槽底）。
  const zTop = Z[2]; const zFloor = Z[1];
  b.quad([[-2, 1.5, zFloor], [2, 1.5, zFloor], [2, 1.5, zTop], [-2, 1.5, zTop]], [0, -1, 0], { idPrefix: 'PK-WN', group: '槽壁' });
  b.quad([[-2, -1.5, zFloor], [-2, -1.5, zTop], [2, -1.5, zTop], [2, -1.5, zFloor]], [0, 1, 0], { idPrefix: 'PK-WS', group: '槽壁' });
  b.quad([[2, -1.5, zFloor], [2, 1.5, zFloor], [2, 1.5, zTop], [2, -1.5, zTop]], [-1, 0, 0], { idPrefix: 'PK-WE', group: '槽壁' });
  b.quad([[-2, -1.5, zFloor], [-2, -1.5, zTop], [-2, 1.5, zTop], [-2, 1.5, zFloor]], [1, 0, 0], { idPrefix: 'PK-WW', group: '槽壁' });
  // 槽底（薄层上表面）。
  const floorIds = b.quad([[-2, -1.5, zFloor], [-2, 1.5, zFloor], [2, 1.5, zFloor], [2, -1.5, zFloor]], [0, 0, 1], { idPrefix: 'PK-FLOOR', group: '槽底' });

  const mesh = b.build();
  const probes = [
    {
      label: '槽底内点 → 块体底面（已知槽底余厚 1.2，应判薄）', faceIds: floorIds, point: [0.37, 0.23, zFloor],
      expect: { distance: 1.2, hitKind: 'face' },
    },
    {
      label: '顶面环（槽右侧条）→ 底面（已知总高 6.0）', point: [4, 0.23, zTop],
      expect: { distance: 6, hitKind: 'face' },
    },
    {
      label: '槽东壁内点 → 外壳 +X（已知侧壁余量 4.0）', point: [2, 0.23, 0.5],
      expect: { distance: 4.0 },
    },
    {
      label: '槽北壁内点 → 外壳 +Y（已知侧壁余量 3.5）', point: [0.37, 1.5, 0.5],
      expect: { distance: 3.5 },
    },
  ];
  // 未显式给面编号的探针，按坐标解析所属三角形。
  for (const p of probes) {
    if (!p.faceId && !p.faceIds) {
      const hit = findFaceContainingPoint(mesh, p.point);
      if (hit) p.faceId = hit.face.id;
    } else if (p.faceIds && !p.faceId) {
      p.faceId = p.faceIds[0];
    }
  }
  return {
    key: 'pocket-block', label: '挖槽块', short: '挖槽薄层场景',
    description: '12×10×6 块体顶部开 4×3 深槽，槽底位于 z=-1.8，距底面仅 1.2 mm（打样前最关心的“只剩很薄一层”）；槽壁到外侧另有 4.0/3.5 mm 余量。网格为闭合流形。',
    mesh, defaultGroup: '槽底', defaultCount: 12, probes,
  };
}

function tetraVertex() {
  const b = createMeshBuilder({ name: '顶点共点四面体（正四面体）', unit: MM });
  const A = [1, 1, 1];
  const B = [1, -1, -1];
  const C = [-1, 1, -1];
  const D = [-1, -1, 1];
  const fABC = b.triangle([A, B, C], { idPrefix: 'TET-ABC', group: '四面体表面', hint: [1, 1, -1] });
  b.triangle([A, B, D], { idPrefix: 'TET-ABD', group: '四面体表面', hint: [1, -1, 1] });
  b.triangle([A, C, D], { idPrefix: 'TET-ACD', group: '四面体表面', hint: [-1, 1, 1] });
  b.triangle([B, C, D], { idPrefix: 'TET-BCD', group: '四面体表面', hint: [-1, -1, -1] });
  const mesh = b.build();
  const G = [(A[0] + B[0] + C[0]) / 3, (A[1] + B[1] + C[1]) / 3, (A[2] + B[2] + C[2]) / 3];
  const probeFace = mesh.faceById.get(fABC);
  const probes = [
    {
      label: 'ABC 面重心 → 对顶点 D（已知高 4√3/3≈2.309，三面共用）',
      faceId: probeFace.id, point: G,
      expect: { distance: (4 * Math.sqrt(3)) / 3, hitKind: 'vertex', tieMin: 3 },
    },
  ];
  return {
    key: 'tetra-vertex', label: '顶点四面体', short: '多面共用顶点',
    description: '顶点为 (±1,±1,±1) 奇偶组合的正四面体，棱长 2√2。ABC 面重心沿内法向直达对顶点 D，该处被另外 3 个三角形共用，用于验证顶点共点的并列交点收集。',
    mesh, defaultGroup: '__all__', defaultCount: 8, probes,
  };
}

const BUILDERS = {
  'equal-box': equalBox,
  'eccentric-shell': eccentricShell,
  'missing-box': missingBox,
  'wedge-prism': wedgePrism,
  'pocket-block': pocketBlock,
  'tetra-vertex': tetraVertex,
};

export const FIXTURE_ORDER = ['equal-box', 'eccentric-shell', 'pocket-block', 'missing-box', 'wedge-prism', 'tetra-vertex'];

export function buildFixture(key) {
  const builder = BUILDERS[key];
  if (!builder) throw new Error(`未知夹具: ${key}`);
  const meta = builder();
  // 规范化探针面编号：显式 faceId 优先；给了面组候选 faceIds 时，
  // 按探针坐标解析到真正包含该点的三角形（平面四边形两三角法向相同，
  // 解析失败才回退到候选的第一个）。
  for (const p of meta.probes) {
    if (!p.faceId && Array.isArray(p.faceIds)) {
      const hit = findFaceContainingPoint(meta.mesh, p.point);
      p.faceId = hit?.face.id ?? p.faceIds[0];
    }
    delete p.faceIds;
  }
  return meta;
}

export function buildAllFixtures() {
  return FIXTURE_ORDER.map((key) => buildFixture(key));
}

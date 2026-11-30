// 折叠运动学。
//
// 关键性质：
// 1. 所有面是刚体，只有绕折缝的旋转 + 平移，flat 布局在 z=0 平面。
// 2. solveState 不保存任何中间量——给定同一 t 永远得到同一组位姿，
//    滑块前后往返不会累积漂移（测试见 tests/kinematics.test.js）。
// 3. 面的位姿沿折缝树从根面逐段继承：同一面经过多段串联折缝时，
//    每一段都在父面的当前坐标系上继续旋转。
//
// 折缝方向约定：
// - valley（谷折）使子面的自由边转到 +z 一侧；
// - mountain（山折）使子面的自由边转到 -z 一侧。
// 实际旋转角还乘以子面相对折缝边的二维侧别，因此与 edges 里端点书写顺序无关。

import { add, applyMat, cross2, identity, matMul, normalize, rotAxis, scale, sub, vec } from './math3d.js';

const DEG = Math.PI / 180;

function point2Of(model, vertexId) {
  const v = model.vertexList[model.vertexIndex.get(vertexId)];
  return [v.x, v.y];
}

// 折缝两侧端点在平面上是同一对顶点（校验已保证端点集合一致）。
function sharedEndpoints(model, crease) {
  const [u, w] = crease.edgeA;
  return [point2Of(model, u), point2Of(model, w), u, w];
}

// 面内部位于有向边 p0->p1 的哪一侧（二维叉积符号）。
function faceSide(face, p0, p1) {
  const center = face.point2.reduce(
    (acc, p) => [acc[0] + p[0] / face.point2.length, acc[1] + p[1] / face.point2.length],
    [0, 0],
  );
  const s = cross2(sub(p1, p0), sub(center, p0));
  if (Math.abs(s) < 1e-9) return 1; // 退化兜底，校验阶段已拒绝零面积面
  return s > 0 ? 1 : -1;
}

export function buildRig(model) {
  const hinge = new Map();
  for (const crease of model.creases) {
    const [p0, p1, u, w] = sharedEndpoints(model, crease);
    const edgeVec2 = sub(p1, p0);
    const length2 = Math.hypot(edgeVec2[0], edgeVec2[1]);
    const faceA = model.faceIndex.get(crease.a);
    const faceB = model.faceIndex.get(crease.b);
    hinge.set(crease.id, {
      crease,
      vertexIds: [u, w],
      p0,
      edgeDir2: scale(edgeVec2, 1 / length2),
      sideA: faceSide(faceA, p0, p1),
      sideB: faceSide(faceB, p0, p1),
      angleRad: crease.endAngle * DEG,
      directionSign: crease.direction === 'valley' ? 1 : -1,
    });
  }

  // 折缝森林：校验已保证无环，每个连通分量选一个根面。
  const tree = new Map();
  const roots = [];
  for (const face of model.faces) {
    if (tree.has(face.id)) continue;
    roots.push(face.id);
    tree.set(face.id, { parent: null, crease: null, depth: 0 });
    const queue = [face.id];
    while (queue.length) {
      const id = queue.shift();
      for (const link of model.adjacency.get(id)) {
        if (tree.has(link.face)) continue;
        tree.set(link.face, { parent: id, crease: link.crease, depth: tree.get(id).depth + 1 });
        queue.push(link.face);
      }
    }
  }
  return { hinge, tree, roots };
}

export function solveState(model, t, rig = buildRig(model)) {
  const progress = Math.min(1, Math.max(0, t));
  const transforms = new Map();
  const queue = [];
  for (const rootId of rig.roots) {
    transforms.set(rootId, { R: identity(), p: vec(0, 0, 0) });
    queue.push(rootId);
  }
  while (queue.length) {
    const parentId = queue.shift();
    const parent = transforms.get(parentId);
    for (const link of model.adjacency.get(parentId)) {
      const node = rig.tree.get(link.face);
      if (node.parent !== parentId) continue;
      const h = rig.hinge.get(link.crease);
      const side = h.crease.a === link.face ? h.sideA : h.sideB;
      // 世界坐标系下的折缝线：父面把平面折缝线一起带到当前位姿。
      const hingePoint = add(applyMat(parent.R, vec(h.p0[0], h.p0[1], 0)), parent.p);
      const axisWorld = normalize(applyMat(parent.R, vec(h.edgeDir2[0], h.edgeDir2[1], 0)));
      const angle = side * h.directionSign * h.angleRad * progress;
      const rotation = rotAxis(axisWorld, angle);
      const R = matMul(rotation, parent.R);
      // 保持折缝点不动：Rc*c + p = hingePoint
      const p = sub(hingePoint, applyMat(R, vec(h.p0[0], h.p0[1], 0)));
      transforms.set(link.face, { R, p });
      queue.push(link.face);
    }
  }
  return { t: progress, transforms, rig };
}

export function worldPoint(state, faceId, point2) {
  const { R, p } = state.transforms.get(faceId);
  return add(applyMat(R, vec(point2[0], point2[1], 0)), p);
}

export function faceWorldPoints(model, state, faceId) {
  const face = model.faceIndex.get(faceId);
  return face.vertices.map((vid) => {
    const v = model.vertexList[model.vertexIndex.get(vid)];
    return worldPoint(state, faceId, [v.x, v.y]);
  });
}

// 折缝在当前进度下的世界线段——沿同一条折缝的两个面必须始终共享它。
export function creaseWorldSegment(model, state, crease) {
  const [u, w] = crease.edgeA;
  const vu = model.vertexList[model.vertexIndex.get(u)];
  const vw = model.vertexList[model.vertexIndex.get(w)];
  return [
    worldPoint(state, crease.a, [vu.x, vu.y]),
    worldPoint(state, crease.a, [vw.x, vw.y]),
  ];
}

// 自带校验网格（离线、无外部资源）。
// 1) creaseWall：折角墙——25° 斜切条带（默认阈值 30° 内可平滑）、90° 端盖（断开）、
//    面积悬殊扇区、一个共线退化面，并建议一条可登记的硬边；
// 2) touchPanels：两块只在一个顶点接触、法线完全相同的面板，考验“仅共点不互相拉偏”；
// 3) tripod：三个面共享同一条边的非流形小网格，该边必须标出并断开。
import { createMesh } from './mesh.js';

// 斜切角 25°：dz/dy = tan(25°) ≈ 0.4663，取 dy=0.2 → dz≈0.09338。
const TAN_25 = 0.46630765815;

export function creaseWall() {
  const positions = [
    [0, 0, 0],        // 0
    [4, 0, 0],        // 1
    [0, 2, 0],        // 2
    [4, 2, 0],        // 3
    [0, 2.2, 0.2 * TAN_25], // 4 斜切条带外沿
    [4, 2.2, 0.2 * TAN_25], // 5
    [4, 1, 0],        // 6 与 1、3 共线，用于构造退化面
  ];
  const faces = [
    { indices: [0, 1, 3], material: 'wall-front' },  // 0 前面大三角，面积 4
    { indices: [0, 3, 2], material: 'wall-front' },  // 1 前面大三角，面积 4
    { indices: [2, 3, 5], material: 'wall-chamfer' },// 2 斜切条带，25°，窄面
    { indices: [2, 5, 4], material: 'wall-chamfer' },// 3 斜切条带，25°，窄面
    { indices: [0, 2, 4], material: 'wall-endcap' }, // 4 90° 端盖，法线 +x
    { indices: [1, 6, 3], material: 'wall-front' },  // 5 退化面（共线），原编号 6
  ];
  const mesh = createMesh(positions, faces, { name: 'creaseWall' });
  return {
    mesh,
    // 演示工作流建议：把前面/斜切之间的共享边登记为硬边。
    suggestedHardEdge: [2, 3],
    notes: [
      '边 (2,3) 两侧法线夹角 25°，默认阈值 30° 时平滑；登记为硬边后断开',
      '端盖面 #5 与前面夹角 90°，任何低于 90° 的阈值都断开',
      '顶点 2 的平滑扇区含大面积前面与窄斜切面，面积比约 9:1，触发加权对照',
      '面 #6 为共线退化面，报告给原编号，导出时法线记空',
    ],
  };
}

export function touchPanels() {
  const positions = [
    [0, 0, 0], // 0
    [1, 0, 0], // 1
    [1, 1, 0], // 2 两块面板唯一接触点
    [0, 1, 0], // 3
    [2, 1, 0], // 4
    [2, 2, 0], // 5
    [1, 2, 0], // 6
  ];
  const faces = [
    { indices: [0, 1, 2], material: 'panel-a' }, // 0
    { indices: [0, 2, 3], material: 'panel-a' }, // 1
    { indices: [2, 4, 5], material: 'panel-b' }, // 2
    { indices: [2, 5, 6], material: 'panel-b' }, // 3
  ];
  const mesh = createMesh(positions, faces, { name: 'touchPanels' });
  return {
    mesh,
    touchVertex: 2,
    notes: [
      '两块面板法线完全相同（夹角 0°），但只共享顶点 2，没有共享边',
      '即使阈值调到 180°，两个零件在顶点 2 仍须保持独立扇区与独立法线',
    ],
  };
}

export function tripod() {
  const positions = [
    [0, 0, 0],  // 0
    [2, 0, 0],  // 1  边 (0,1) 被三个面共享
    [1, 1, 0],  // 2
    [1, 0, 1],  // 3
    [1, -1, 0], // 4
  ];
  const faces = [
    { indices: [0, 1, 2], material: 'fin-z' },  // 0 法线 +z
    { indices: [1, 0, 3], material: 'fin-y' },  // 1 法线 +y
    { indices: [0, 1, 4], material: 'fin-negz' },// 2 法线 -z
  ];
  const mesh = createMesh(positions, faces, { name: 'tripod' });
  return {
    mesh,
    nonManifoldEdge: [0, 1],
    notes: [
      '三个面共享边 (0,1)，拓扑标记为 non-manifold，预览中橙色虚线高亮',
      '该边无论阈值与硬边表如何都按断开处理，每个面各自成扇区',
    ],
  };
}

export const SAMPLES = {
  creaseWall,
  touchPanels,
  tripod,
};

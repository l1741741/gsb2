// Built-in proofing scenarios. Every scenario exercises one of the three
// geometric cases the outline must handle: partial cover, full cover, and two
// selected parts in direct contact.

import { buildBox, buildCylinder, buildLPrism } from './geometry.js';
import { mat4Translate, mat4Multiply, mat4Scale, mat4Identity } from './math.js';

function part(id, label, mesh, color, translation = [0, 0, 0], scale = [1, 1, 1]) {
  return {
    id,
    label,
    mesh,
    color,
    model: mat4Multiply(mat4Translate(...translation), mat4Scale(...scale)),
  };
}

// Camera presets are stored as { eye, center } and applied by the orbit camera.
function buildPartialOcclusion() {
  const gray = '#7d8a99';
  return {
    id: 'partial',
    name: '部分遮挡',
    description: '同色方块前后错位：选中件的边缘一半被前景挡住。',
    camera: { eye: [3.2, 2.4, 5.2], center: [0, 0.35, 0] },
    selection: [0],
    parts: [
      part(0, '零件 0', buildBox(1.6, 1.6, 1.6), gray, [-0.55, 0.35, -0.45]),
      part(1, '零件 1', buildBox(1.6, 1.6, 1.6), gray, [0.75, 0.35, 0.55]),
      part(2, '零件 2', buildCylinder(0.55, 1.9, 28), '#a45a52', [-1.9, 0.95, 0.7]),
      part(3, '零件 3', buildLPrism(1.5, 2.1, 0.55, 1.1), '#5d7f9e', [1.7, -0.05, -1.3]),
    ],
  };
}

function buildFullOcclusion() {
  return {
    id: 'full',
    name: '完全遮挡',
    description: '小方块整面藏在大方块背后：关闭提示时画面上不应留下任何线。',
    camera: { eye: [0.6, 1.5, 5.6], center: [0, 0.2, 0] },
    selection: [0],
    parts: [
      part(0, '零件 0', buildBox(1.0, 1.0, 1.0), '#8a97a5', [0, 0.1, -1.2]),
      part(1, '零件 1', buildBox(2.6, 2.6, 0.5), '#6f7d8c', [0, 0.2, 0.2]),
      part(2, '零件 2', buildCylinder(0.5, 2.0, 28), '#a45a52', [-2.2, 1.0, 0.6]),
      part(3, '零件 3', buildLPrism(1.4, 2.0, 0.5, 1.0), '#5d7f9e', [2.1, 0, -0.4]),
    ],
  };
}

function buildContact() {
  const gray = '#7d8a99';
  // Faces touch exactly at x = 0.45; depths differ so the seam stays readable.
  return {
    id: 'contact',
    name: '相邻接触',
    description: '两个同色选中件贴面接触：各自完整描边，内部剖分边不出现。',
    camera: { eye: [2.6, 2.0, 4.6], center: [0, 0.4, 0] },
    selection: [0, 1],
    parts: [
      part(0, '零件 0', buildBox(1.4, 1.5, 1.4), gray, [-0.7, 0.4, 0]),
      part(1, '零件 1', buildBox(0.9, 1.5, 1.4), gray, [0.45, 0.4, 0]),
      part(2, '零件 2', buildCylinder(0.55, 2.0, 28), '#a45a52', [-2.1, 1.0, 0.8]),
      part(3, '零件 3', buildLPrism(1.5, 2.1, 0.55, 1.1), '#5d7f9e', [1.9, 0, -1.2]),
    ],
  };
}

export function buildScenario(id) {
  switch (id) {
    case 'partial': return buildPartialOcclusion();
    case 'full': return buildFullOcclusion();
    case 'contact': return buildContact();
    default: throw new RangeError(`unknown scenario: ${id}`);
  }
}

export const SCENARIOS = [
  { id: 'partial', name: '部分遮挡' },
  { id: 'full', name: '完全遮挡' },
  { id: 'contact', name: '相邻接触' },
];

export function identityModel() {
  return mat4Identity();
}

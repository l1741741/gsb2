// 轴坐标六边形数学（纯函数，无 DOM 依赖）。
//
// 方向编号约定（pointy-top，屏幕 y 向下）：
//   d0 = (+1, 0)   东
//   d1 = (+1, -1)  东北
//   d2 = (0, -1)   西北
//   d3 = (-1, 0)   西
//   d4 = (-1, +1)  西南
//   d5 = (0, +1)   东南
// 视觉上每增加 1 号方向，即绕中心逆时针转 60°（屏幕坐标下 y 轴翻转）。

export const DIRECTIONS = Object.freeze([
  Object.freeze({ q: 1, r: 0 }),
  Object.freeze({ q: 1, r: -1 }),
  Object.freeze({ q: 0, r: -1 }),
  Object.freeze({ q: -1, r: 0 }),
  Object.freeze({ q: -1, r: 1 }),
  Object.freeze({ q: 0, r: 1 }),
]);

export const DIR_COUNT = 6;

export const key = (q, r) => `${q},${r}`;
export const same = (a, b) => a.q === b.q && a.r === b.r;
export const add = (a, b) => ({ q: a.q + b.q, r: a.r + b.r });
export const sub = (a, b) => ({ q: a.q - b.q, r: a.r - b.r });
export const scale = (a, n) => ({ q: a.q * n, r: a.r * n });
export const dirVector = (dir) => DIRECTIONS[normalizeDir(dir)];

// 视觉逆时针 60°：方向编号 +1；轴坐标线性映射 (q,r) -> (q+r, -q)。
// （由 pointy-top 像素映射推导：d0(1,0) 旋转后落在 d1(1,-1)。）
// 用 +0 归一化，避免 -0 在 deepEqual 中造成噪声。
export const rotateCCW = (v) => ({ q: v.q + v.r || 0, r: -v.q || 0 });
// 视觉顺时针 60°：方向编号 -1；轴坐标线性映射 (q,r) -> (-r, q+r)。
export const rotateCW = (v) => ({ q: -v.r || 0, r: v.q + v.r || 0 });

export function normalizeDir(dir) {
  return (((dir % DIR_COUNT) + DIR_COUNT) % DIR_COUNT);
}

export function rotateDir(dir, steps) {
  return normalizeDir(normalizeDir(dir) + steps);
}

// 长件占用的全部格子：锚点端沿 dir 方向的 length 个连续格。
export function lineCells(anchor, dir, length) {
  const step = dirVector(dir);
  const cells = [];
  for (let i = 0; i < length; i += 1) cells.push(add(anchor, scale(step, i)));
  return cells;
}

export function beamEnds(anchor, dir, length) {
  return { anchor, tail: add(anchor, scale(dirVector(dir), length - 1)) };
}

// 平移扫过的所有格子（每一步后的完整占用集合），用于传送链式滑动的中途检查。
export function sweepTranslate(anchor, dir, length, steps) {
  const step = dirVector(dir);
  const swept = new Map();
  for (let i = 0; i <= steps; i += 1) {
    const movedAnchor = add(anchor, scale(step, i));
    for (const cell of lineCells(movedAnchor, dir, length)) {
      swept.set(key(cell.q, cell.r), cell);
    }
  }
  return [...swept.values()];
}

// ---- 浮点六边格取整（Red Blob Games 标准 cube-round） ----

const toCube = (q, r) => ({ x: q, z: r, y: -q - r });

export function cubeRound({ q, r }) {
  const { x, y, z } = toCube(q, r);
  let rx = Math.round(x);
  let ry = Math.round(y);
  let rz = Math.round(z);
  const dx = Math.abs(rx - x);
  const dy = Math.abs(ry - y);
  const dz = Math.abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  return { q: rx, r: rz };
}

// pointy-top 像素映射（单位：外接圆半径为 1）：
//   x = sqrt3 * (q + r/2), y = 3/2 * r
const SQRT3 = Math.sqrt(3);
const axialToPixel = (v) => ({ x: SQRT3 * (v.q + v.r / 2), y: 1.5 * v.r });
const pixelToAxial = (x, y) => ({ q: (SQRT3 / 3) * x - y / 3, r: (2 / 3) * y });

// 屏幕坐标（y 向下）下的视觉逆时针旋转矩阵。
function rotatePixel(p, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: p.x * cos + p.y * sin, y: -p.x * sin + p.y * cos };
}

// 绕 pivot 视觉逆时针（steps<0 为顺时针）旋转 60° 整数步，
// 对中间角做密集采样，返回长件扫过的全部格子（含起点与终点）。
// 这是“转动过程经过障碍不能只看终点”的几何基础：采样角足够细时，
// 扫掠集合是真实扫掠区域的过近似（保守判定，宁可挡住也不穿障）。
export function sweepRotate(pivot, anchor, dir, length, steps, { samplesPerStep = 12 } = {}) {
  const sampleCount = Math.abs(steps) * samplesPerStep;
  const pivotPx = axialToPixel(pivot);
  const anchorOffsetPx = (() => {
    const p = axialToPixel(sub(anchor, pivot));
    return p;
  })();
  const dirOffsetPx = axialToPixel(dirVector(dir));
  const swept = new Map();

  for (let i = 0; i <= sampleCount; i += 1) {
    const angle = (steps * (i / sampleCount) * Math.PI) / 3;
    const anchorPx = {
      x: pivotPx.x + rotatePixel(anchorOffsetPx, angle).x,
      y: pivotPx.y + rotatePixel(anchorOffsetPx, angle).y,
    };
    const dirPx = rotatePixel(dirOffsetPx, angle);
    for (let j = 0; j < length; j += 1) {
      const point = { x: anchorPx.x + j * dirPx.x, y: anchorPx.y + j * dirPx.y };
      const cell = cubeRound(pixelToAxial(point.x, point.y));
      swept.set(key(cell.q, cell.r), cell);
    }
  }
  return [...swept.values()];
}

// 整数姿态旋转（引擎提交结果时使用，保证格子对齐）。
export function rotateCellAround(pivot, cell, steps) {
  let v = sub(cell, pivot);
  for (let i = 0; i < Math.abs(steps); i += 1) {
    v = steps > 0 ? rotateCCW(v) : rotateCW(v);
  }
  return add(pivot, v);
}

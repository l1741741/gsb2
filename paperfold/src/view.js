// 3D -> Canvas 2D 投影与视图矩阵。
// 相机用轨道式旋转（方位角 yaw + 仰角 pitch）+ 正交缩放，
// 全部是纯函数，UI 只负责把鼠标/滑块事件转成参数。

import { applyMat } from './math3d.js';

export function camera({ yaw = 0.6, pitch = 0.5, zoom = 90, width = 960, height = 540 } = {}) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  // Ry(yaw) * Rx(pitch)
  const rot = [
    cy, sy * sp, sy * cp,
    0, cp, -sp,
    -sy, cy * sp, cy * cp,
  ];
  return {
    yaw,
    pitch,
    zoom,
    width,
    height,
    project(point) {
      const q = applyMat(rot, point);
      return {
        x: width / 2 + q[0] * zoom,
        y: height / 2 - q[1] * zoom,
        depth: q[2],
      };
    },
  };
}

// 把模块的规范纹素坐标经排样变换（旋转 + 平移）映射到图集像素与新光照 UV。
// 原始 UV 从模块顶点表原样复制，绝不参与变换、绝不被覆盖。

import { rotatePointInBox } from './geometry.js';

export function roundTo(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** 图集像素（y 向下）→ 光照 UV（原点在左下，v 向上，与常见烘焙/引擎约定一致）。 */
export function pixelToLightmapUv(x, y, config) {
  return {
    u: roundTo(x / config.atlasWidth, 6),
    v: roundTo(1 - y / config.atlasHeight, 6),
  };
}

/**
 * 计算一个已排样实例的全部顶点新 UV 与轮廓图集坐标。
 * 返回 vertices（与 outline 节点同序，携带 vertexId / originalUv / atlasPixel / lightmapUv）
 * 与 contour（[[x,y], ...]，供 Canvas 绘制斜边）。
 */
export function mapModuleToPlacement(module, placement, config) {
  const island = module.island;
  const iw = island.contentWidth;
  const ih = island.contentHeight;

  const vertices = island.canonicalPoints.map((cp) => {
    const [rx, ry] = rotatePointInBox(cp.c[0], cp.c[1], iw, ih, placement.packRotationDeg);
    const x = placement.x + rx;
    const y = placement.y + ry;
    const uv = pixelToLightmapUv(x, y, config);
    const sourceVertex = module.vertexById.get(cp.vertexId);
    return {
      vertexId: cp.vertexId,
      originalUv: sourceVertex && Array.isArray(sourceVertex.uv) ? [...sourceVertex.uv] : null,
      atlasPixel: [roundTo(x, 3), roundTo(y, 3)],
      lightmapUv: [uv.u, uv.v],
    };
  });

  return {
    vertices,
    contour: vertices.map((v) => v.atlasPixel),
  };
}

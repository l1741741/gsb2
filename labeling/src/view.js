// 每帧视图计算：相机构建、全部三角面与锚点的投影。
// 透视与正交共用同一套相机基，仅投影函数不同。

import {
  createCamera,
  projectOrthographic,
  projectPerspective,
  toCameraSpace,
  toScreen,
} from './math3d.js';
import { rotateAround } from './math3d.js';
import { rotateTriangles } from './mesh.js';

export const DEFAULT_VIEW = Object.freeze({
  yaw: 0.32,
  pitch: 0.18,
  distance: 9,
  mode: 'perspective', // perspective | orthographic
  fovY: Math.PI / 4,
  orthoHalfHeight: 3.2,
});

// 应用挡板旋转，返回当前帧应参与渲染与求交的全部三角面。
export function resolveTriangles(scene, baffleAngle) {
  const bafflePart = scene.baffle.partId;
  const staticTriangles = scene.triangles.filter((t) => t.partId !== bafflePart);
  const restTriangles = scene.triangles.filter((t) => t.partId === bafflePart);
  // 数据中的挡板三角面处于 restAngle（0°，垂在主机正面的关闭姿态）。
  // 绕 +X 轴：负角度把板向上翻开，-90° 时板水平位于铰链前方，正面露出。
  const restAngle = (scene.baffle.restAngleDeg * Math.PI) / 180;
  const delta = baffleAngle - restAngle;
  const rotated = rotateTriangles(
    restTriangles,
    scene.baffle.hinge,
    scene.baffle.axis,
    delta,
  );
  return [...staticTriangles, ...rotated];
}

// 挡板所属锚点随挡板做同样的刚体旋转；其余锚点保持静止。
export function resolveAnchors(scene, baffleAngle) {
  const restAngle = (scene.baffle.restAngleDeg * Math.PI) / 180;
  const delta = baffleAngle - restAngle;
  return scene.anchors.map((anchor) => {
    if (anchor.partId !== scene.baffle.partId) return anchor;
    return {
      ...anchor,
      position: rotateAround(anchor.position, scene.baffle.hinge, scene.baffle.axis, delta),
    };
  });
}

export function buildViewState(view, viewport) {
  const camera = createCamera(view.yaw, view.pitch, view.distance);
  const aspect = viewport.width / viewport.height;
  const options = view.mode === 'orthographic'
    ? { aspect, halfHeight: view.orthoHalfHeight }
    : { aspect, fovY: view.fovY };
  return { camera, aspect, options, viewport };
}

// 投影一个世界点；相机背后的点返回 null。
export function projectPoint(point, view, viewport) {
  const { camera, aspect, options } = buildViewState(view, viewport);
  const cameraPoint = toCameraSpace(point, camera);
  if (cameraPoint.z <= 0) return { camera, ndc: null, screen: null };
  const ndc = view.mode === 'orthographic'
    ? projectOrthographic(cameraPoint, aspect, options.halfHeight)
    : projectPerspective(cameraPoint, aspect, options.fovY);
  return { camera, ndc, screen: toScreen(ndc, viewport.width, viewport.height) };
}

// 批量投影锚点，返回 Map<anchorId, { ndc, screen, cameraPoint }>。
export function projectAnchors(anchors, view, viewport) {
  const { camera, aspect, options } = buildViewState(view, viewport);
  const result = new Map();
  for (const anchor of anchors) {
    const cameraPoint = toCameraSpace(anchor.position, camera);
    if (cameraPoint.z <= 0) {
      result.set(anchor.id, { camera, ndc: null, screen: null, cameraPoint });
      continue;
    }
    const ndc = view.mode === 'orthographic'
      ? projectOrthographic(cameraPoint, aspect, options.halfHeight)
      : projectPerspective(cameraPoint, aspect, options.fovY);
    result.set(anchor.id, {
      camera,
      ndc,
      screen: toScreen(ndc, viewport.width, viewport.height),
      cameraPoint,
    });
  }
  return { projections: result, camera, aspect, options };
}

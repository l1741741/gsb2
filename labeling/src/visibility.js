// 锚点可见性判定：出界（offscreen）、遮挡（occluded）、可见（visible）。
//
// 关键规则：
// 1. 锚点贴在自身所属表面上时，该表面不得误判为遮挡 —— 射线检测时排除
//    锚点声明的 surfaceId，只让“更靠前的别的面”收起标签。
// 2. 相机背后的点不参与投影，直接判出界。
// 3. 出界优先于遮挡：点在视口外时不再做射线检测，原因更直观。

import { isOnScreen, pickRay, toCameraSpace } from './math3d.js';
import { raycastScene } from './mesh.js';

export const VISIBILITY = Object.freeze({
  VISIBLE: 'visible',
  OCCLUDED: 'occluded',
  OFFSCREEN: 'offscreen',
});

export const REASON_TEXT = Object.freeze({
  visible: '可见',
  occluded: '被前方零件遮挡',
  offscreen: '投影落在画面外',
});

// 对单个锚点做分类。
// projection: 该锚点的投影结果 { ndc, screen }
export function classifyAnchor(anchor, projection, triangles, camera, viewport, mode, cameraOptions) {
  const cameraPoint = toCameraSpace(anchor.position, camera);
  if (cameraPoint.z <= 0) {
    return {
      anchorId: anchor.id,
      status: VISIBILITY.OFFSCREEN,
      reason: '锚点位于相机后方',
      occluder: null,
      screen: projection?.screen ?? null,
      depth: cameraPoint.z,
    };
  }
  if (!projection || !isOnScreen(projection.ndc)) {
    return {
      anchorId: anchor.id,
      status: VISIBILITY.OFFSCREEN,
      reason: '投影落在画面视口之外',
      occluder: null,
      screen: projection?.screen ?? null,
      depth: cameraPoint.z,
    };
  }

  const ray = pickRay(
    projection.screen.x,
    projection.screen.y,
    viewport.width,
    viewport.height,
    camera,
    mode,
    cameraOptions,
  );
  // 排除锚点自己贴着的表面，避免贴面自遮挡。
  const exclude = anchor.surfaceId ? [anchor.surfaceId] : [];
  const hit = raycastScene(ray, triangles, { excludeSurfaceIds: exclude, cullBack: true });

  if (hit) {
    return {
      anchorId: anchor.id,
      status: VISIBILITY.OCCLUDED,
      reason: `被零件「${hit.triangle.partId}」的表面遮挡`,
      occluder: {
        partId: hit.triangle.partId,
        surfaceId: hit.triangle.surfaceId,
        point: hit.point,
        distance: hit.t,
      },
      screen: projection.screen,
      depth: cameraPoint.z,
    };
  }
  return {
    anchorId: anchor.id,
    status: VISIBILITY.VISIBLE,
    reason: REASON_TEXT.visible,
    occluder: null,
    screen: projection.screen,
    depth: cameraPoint.z,
  };
}

// 批量分类。anchors 与 projections 通过 anchor.id 对应。
export function classifyAll(anchors, projections, triangles, camera, viewport, mode, cameraOptions) {
  return anchors.map((anchor) => classifyAnchor(
    anchor,
    projections.get(anchor.id),
    triangles,
    camera,
    viewport,
    mode,
    cameraOptions,
  ));
}

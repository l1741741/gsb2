// 机位标注结果的汇总与导出。
// 结果按 可见 / 遮挡 / 出界 / 位置不足 四类归档，供之后排查。

import { VISIBILITY } from './visibility.js';
import { LAYOUT_STATUS } from './layout.js';

export const FINAL_STATUS = Object.freeze({
  VISIBLE: 'visible',
  OCCLUDED: 'occluded',
  OFFSCREEN: 'offscreen',
  NO_SPACE: 'no_space',
});

export const FINAL_STATUS_TEXT = Object.freeze({
  visible: '可见（已放置标签）',
  occluded: '遮挡（标签收起）',
  offscreen: '出界（标签收起）',
  no_space: '位置不足（转入侧边清单）',
});

// 合并可见性分类与标签布局，得到每个锚点的最终状态。
export function buildReport({ anchors, classifications, layout, camera, viewport, mode, baffleAngle }) {
  const classificationById = new Map(classifications.map((c) => [c.anchorId, c]));
  const entries = anchors.map((anchor) => {
    const c = classificationById.get(anchor.id);
    const placement = layout.placements.get(anchor.id);
    const overflow = layout.overflow.find((o) => o.anchorId === anchor.id);

    let status;
    if (c.status === VISIBILITY.OCCLUDED) status = FINAL_STATUS.OCCLUDED;
    else if (c.status === VISIBILITY.OFFSCREEN) status = FINAL_STATUS.OFFSCREEN;
    else if (overflow) status = FINAL_STATUS.NO_SPACE;
    else status = FINAL_STATUS.VISIBLE;

    return {
      anchorId: anchor.id,
      name: anchor.name,
      partId: anchor.partId ?? null,
      priority: anchor.priority ?? null,
      preferredSide: anchor.preferredSide ?? null,
      worldPosition: anchor.position,
      screenPosition: c.screen ? roundPoint(c.screen) : null,
      cameraDepth: Number.isFinite(c.depth) ? Number(c.depth.toFixed(4)) : null,
      status,
      statusText: FINAL_STATUS_TEXT[status],
      reason: c.reason ?? (overflow ? overflow.reason : ''),
      occluder: c.occluder
        ? {
            partId: c.occluder.partId,
            surfaceId: c.occluder.surfaceId,
            distance: Number(c.occluder.distance.toFixed(4)),
          }
        : null,
      placement: placement
        ? {
            side: placement.side,
            slotId: placement.slotId,
            slotIndex: placement.slotIndex,
            rect: roundRect(placement.rect),
            labelPoint: roundPoint(placement.labelPoint),
          }
        : null,
    };
  });

  const groupBy = (status) => entries.filter((e) => e.status === status).map((e) => e.anchorId);
  return {
    generatedAt: new Date().toISOString(),
    camera: {
      mode,
      yaw: Number(camera.yaw.toFixed(5)),
      pitch: Number(camera.pitch.toFixed(5)),
      distance: Number(camera.distance.toFixed(5)),
      baffleAngleDeg: baffleAngle === null || baffleAngle === undefined
        ? null
        : Number((baffleAngle * 180 / Math.PI).toFixed(2)),
    },
    viewport: { width: viewport.width, height: viewport.height },
    summary: {
      total: entries.length,
      visible: groupBy(FINAL_STATUS.VISIBLE).length,
      occluded: groupBy(FINAL_STATUS.OCCLUDED).length,
      offscreen: groupBy(FINAL_STATUS.OFFSCREEN).length,
      noSpace: groupBy(FINAL_STATUS.NO_SPACE).length,
    },
    groups: {
      visible: groupBy(FINAL_STATUS.VISIBLE),
      occluded: groupBy(FINAL_STATUS.OCCLUDED),
      offscreen: groupBy(FINAL_STATUS.OFFSCREEN),
      noSpace: groupBy(FINAL_STATUS.NO_SPACE),
    },
    anchors: entries,
  };
}

function roundPoint(p) {
  return { x: Number(p.x.toFixed(2)), y: Number(p.y.toFixed(2)) };
}

function roundRect(r) {
  return {
    x: Number(r.x.toFixed(2)),
    y: Number(r.y.toFixed(2)),
    width: Number(r.width.toFixed(2)),
    height: Number(r.height.toFixed(2)),
  };
}

// 浏览器中触发下载；非浏览器环境回退为返回 JSON 字符串。
export function exportReport(report, filename = 'label-report.json') {
  const text = JSON.stringify(report, null, 2);
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return text;
  }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return text;
}

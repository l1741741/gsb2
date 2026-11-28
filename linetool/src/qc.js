import { createAlignment } from './downscale.js';
import { clampRectToRaster, rectsIntersect } from './raster.js';

const NEIGHBORS = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

export function alphaMask(raster, threshold) {
  const { width, height, data } = raster;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) mask[i] = data[i * 4 + 3] >= threshold ? 1 : 0;
  return mask;
}

/** 8-connected component labeling. Diagonal strokes count as connected. */
export function labelComponents(mask, width, height) {
  const labels = new Int32Array(width * height).fill(-1);
  const pixels = [];
  const stack = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start] !== -1) continue;
    const id = pixels.length;
    const members = [];
    labels[start] = id;
    stack.push(start);
    while (stack.length > 0) {
      const current = stack.pop();
      members.push(current);
      const cx = current % width;
      const cy = (current / width) | 0;
      for (const [dx, dy] of NEIGHBORS) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const n = ny * width + nx;
        if (mask[n] && labels[n] === -1) {
          labels[n] = id;
          stack.push(n);
        }
      }
    }
    pixels.push(members);
  }
  return { labels, count: pixels.length, pixels };
}

function bboxOf(indices, width) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const i of indices) {
    const x = i % width;
    const y = (i / width) | 0;
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x + 1 > x1) x1 = x + 1;
    if (y + 1 > y1) y1 = y + 1;
  }
  return { x0, y0, x1, y1 };
}

/**
 * Connectivity QA between a source line-art raster and its downscaled result.
 *
 * Every 8-connected component of the source (alpha >= threshold) is mapped
 * through the explicit alignment into the target grid. A component whose
 * footprint in the target is empty is reported as "vanished"; one whose
 * covered footprint splits into more than one 8-connected fragment is
 * reported as "broken". Strokes that were already disconnected in the source
 * are separate components to begin with, so the gap between them is never
 * reported. Components whose source bbox intersects an ignore region are
 * listed but flagged `ignored` and excluded from `breaks`.
 */
export function analyzeConnectivity(source, target, options = {}) {
  const { threshold = 16, ignore = [], minComponentSize = 1 } = options;
  const { width: sw, height: sh } = source;
  const { width: tw, height: th } = target;
  const alignment = createAlignment(sw, sh, tw, th);
  const sourceMask = alphaMask(source, threshold);
  const targetMask = alphaMask(target, threshold);
  const sourceComponents = labelComponents(sourceMask, sw, sh);
  const ignoreRects = ignore
    .map((rect) => clampRectToRaster(rect, sw, sh))
    .filter(Boolean);

  const components = [];
  const breaks = [];
  const markerPixels = [];
  for (let id = 0; id < sourceComponents.count; id += 1) {
    const members = sourceComponents.pixels[id];
    if (members.length < minComponentSize) continue;
    const sourceBbox = bboxOf(members, sw);
    const ignored = ignoreRects.some((rect) => rectsIntersect(sourceBbox, rect));

    const footprint = new Set();
    for (const index of members) {
      const { tx, ty } = alignment.targetPixelForSourcePixel(index % sw, (index / sw) | 0);
      footprint.add(ty * tw + tx);
    }
    const covered = [...footprint].filter((index) => targetMask[index]);

    // Label 8-connected fragments of the covered footprint in the target.
    const fragmentOf = new Map();
    const fragments = [];
    const stack = [];
    for (const start of covered) {
      if (fragmentOf.has(start)) continue;
      const fragmentMembers = [];
      fragmentOf.set(start, fragments.length);
      stack.push(start);
      while (stack.length > 0) {
        const current = stack.pop();
        fragmentMembers.push(current);
        const cx = current % tw;
        const cy = (current / tw) | 0;
        for (const [dx, dy] of NEIGHBORS) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= tw || ny >= th) continue;
          const n = ny * tw + nx;
          if (targetMask[n] && footprint.has(n) && !fragmentOf.has(n)) {
            fragmentOf.set(n, fragments.length);
            stack.push(n);
          }
        }
      }
      fragments.push({ pixelCount: fragmentMembers.length, bbox: bboxOf(fragmentMembers, tw) });
    }

    const status = covered.length === 0 ? 'vanished' : fragments.length > 1 ? 'broken' : 'intact';
    const entry = {
      componentId: id,
      status,
      ignored,
      pixelCount: members.length,
      sourceBbox,
      targetBbox: bboxOf([...footprint], tw),
      fragments,
    };
    components.push(entry);
    if (!ignored && status !== 'intact') {
      breaks.push(entry);
      for (const index of footprint) {
        if (!targetMask[index]) markerPixels.push({ x: index % tw, y: (index / tw) | 0 });
      }
    }
  }

  return {
    threshold,
    minComponentSize,
    alignment: {
      sourceWidth: sw,
      sourceHeight: sh,
      targetWidth: tw,
      targetHeight: th,
      scaleX: alignment.scaleX,
      scaleY: alignment.scaleY,
    },
    components,
    breaks,
    markerPixels,
    summary: {
      componentsChecked: components.length,
      intact: components.filter((c) => c.status === 'intact').length,
      broken: components.filter((c) => c.status === 'broken' && !c.ignored).length,
      vanished: components.filter((c) => c.status === 'vanished' && !c.ignored).length,
      ignored: components.filter((c) => c.ignored).length,
    },
  };
}

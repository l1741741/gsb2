// Canvas drawing for the voxel preview. No DOM assumptions beyond a 2D context.

import { projectPoint, projectQuads, visibleEntries, quadNormal } from './camera.js';

const LIGHT = normalize([0.45, 0.8, 0.55]);

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function shade(color, intensity) {
  const parsed = parseColor(color);
  const scale = Math.max(0.25, Math.min(1.35, intensity));
  return `rgb(${Math.round(parsed[0] * scale)},${Math.round(parsed[1] * scale)},${Math.round(parsed[2] * scale)})`;
}

export function parseColor(color) {
  if (Array.isArray(color)) return color;
  const hex = String(color).replace('#', '');
  if (hex.length === 3) {
    return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)];
  }
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

/**
 * Draw quads.
 * options:
 *   cullBackFaces, colors: {material: '#rgb'}, filter: Set of visible materials
 *   highlightVoxels: [{x,y,z}] outlined in screen space
 * Returns the projected entries, so the caller can pick against them.
 */
export function drawQuads(context, quads, camera, viewport, options = {}) {
  const { cullBackFaces = true, colors = {}, filter = null, highlightVoxels = [], background = '#0d141c' } = options;
  const entries = projectQuads(quads, camera, viewport);
  const visible = visibleEntries(entries, { cullBackFaces });

  const visibleToCamera = visible.filter((entry) => !filter || filter.has(entry.quad.material));

  context.clearRect(0, 0, viewport.width, viewport.height);
  context.fillStyle = background;
  context.fillRect(0, 0, viewport.width, viewport.height);

  for (const entry of visibleToCamera) {
    const material = entry.quad.material;
    const normal = quadNormal(entry.quad);
    const light = 0.42 + 0.62 * Math.max(0, dot3(normal, LIGHT)) + 0.12 * (normal[1] < 0 ? 0.5 : 1);
    const base = colors[material] ?? '#9aa7b4';
    context.fillStyle = shade(base, light);
    context.beginPath();
    for (let i = 0; i < entry.screen.length; i += 1) {
      const p = entry.screen[i];
      if (i === 0) context.moveTo(p.x, p.y);
      else context.lineTo(p.x, p.y);
    }
    context.closePath();
    context.fill();
  }

  // Thin seams along merged-face outlines help read the merge result.
  if (options.showEdges) {
    context.strokeStyle = 'rgba(0,0,0,0.35)';
    context.lineWidth = 1;
    for (const entry of visibleToCamera) {
      context.beginPath();
      entry.screen.forEach((p, i) => (i === 0 ? context.moveTo(p.x, p.y) : context.lineTo(p.x, p.y)));
      context.stroke();
    }
  }

  if (highlightVoxels.length > 0) {
    context.strokeStyle = '#ffe08a';
    context.lineWidth = 2;
    for (const voxel of highlightVoxels) {
      const corners = voxelScreenCorners(voxel, camera, viewport);
      const edges = [
        [0, 1], [1, 2], [2, 3], [3, 0],
        [4, 5], [5, 6], [6, 7], [7, 4],
        [0, 4], [1, 5], [2, 6], [3, 7],
      ];
      for (const [a, b] of edges) {
        context.beginPath();
        context.moveTo(corners[a].x, corners[a].y);
        context.lineTo(corners[b].x, corners[b].y);
        context.stroke();
      }
    }
  }

  return visibleToCamera;
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function voxelScreenCorners(voxel, camera, viewport) {
  const { x, y, z } = voxel;
  return [
    [x, y, z], [x + 1, y, z], [x + 1, y + 1, z], [x, y + 1, z],
    [x, y, z + 1], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x, y + 1, z + 1],
  ].map((point) => projectPoint(point, camera, viewport));
}

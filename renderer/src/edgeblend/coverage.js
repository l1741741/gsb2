// Coverage analysis for the wall: who covers what, where lines can cross, and
// which wall stretches receive no light at all.

import {
  createQuadTester,
  clipSegmentToConvexQuad,
  intersectionPolygon,
  quadArea,
  boundsOfQuads,
} from './geometry.js';

export function analyzeCoverage(rig, wallBounds = null) {
  const [a, b] = rig.projectors;
  const overlapPolygon = intersectionPolygon(a.quad, b.quad);
  const overlapArea = overlapPolygon.length >= 3 ? quadArea(overlapPolygon) : 0;
  const areaA = quadArea(a.quad);
  const areaB = quadArea(b.quad);
  const covered = areaA + areaB - overlapArea;
  const bounds = wallBounds ?? boundsOfQuads([a.quad, b.quad]);
  const emptyRegions = findUncoveredRegions(rig, bounds);
  const seamPieces = overlapArea > 0
    ? seamPiecesOf(a.quad, b.quad)
    : { a: [], b: [] };
  return {
    overlapPolygon,
    overlapArea,
    areaA,
    areaB,
    coveredArea: covered,
    bounds,
    uncoveredArea: Math.max(0, bounds.width * bounds.height - covered),
    gaps: emptyRegions.gaps,
    gapGrid: emptyRegions,
    seamPieces,
  };
}

// Each projector's boundary edges clipped to the other quad. The blend fade
// runs on these pieces, so the UI draws them as the handover lines.
function seamPiecesOf(quadA, quadB) {
  const collect = (quad, other) => {
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      const clipped = clipSegmentToConvexQuad(quad[i], quad[(i + 1) % 4], other);
      if (!clipped) continue;
      if (Math.hypot(clipped[0].x - clipped[1].x, clipped[0].y - clipped[1].y) < 1e-6) continue;
      out.push({ a: clipped[0], b: clipped[1] });
    }
    return out;
  };
  return {
    a: collect(quadA, quadB),
    b: collect(quadB, quadA),
  };
}

// Coverage grid over the measured wall. Cells outside both quads are marked in
// `cells` (1 = uncovered). Connected components of those cells are returned as
// gaps with a tight bounding box and a fill ratio, so a gap that wraps around
// the covered silhouette does not report a misleading full-wall rectangle.
export function findUncoveredRegions(rig, bounds, options = {}) {
  const cellsTarget = options.cellsAcross ?? 320;
  const cell = Math.max(4, Math.min(bounds.width, bounds.height) / cellsTarget);
  const cols = Math.max(2, Math.ceil(bounds.width / cell));
  const rows = Math.max(2, Math.ceil(bounds.height / cell));
  const inA = createQuadTester(rig.projectors[0].quad);
  const inB = createQuadTester(rig.projectors[1].quad);
  const covered = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = bounds.x + ((c + 0.5) / cols) * bounds.width;
      const y = bounds.y + ((r + 0.5) / rows) * bounds.height;
      covered[r * cols + c] = inA(x, y) || inB(x, y) ? 1 : 0;
    }
  }
  const regions = [];
  const visited = new Uint8Array(cols * rows);
  const cellW = bounds.width / cols;
  const cellH = bounds.height / rows;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const start = r * cols + c;
      if (covered[start] || visited[start]) continue;
      const stack = [start];
      visited[start] = 1;
      let minR = r;
      let maxR = r;
      let minC = c;
      let maxC = c;
      let count = 0;
      while (stack.length) {
        const index = stack.pop();
        count += 1;
        const cr = Math.floor(index / cols);
        const cc = index % cols;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;
        for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nr = cr + dr;
          const nc = cc + dc;
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const ni = nr * cols + nc;
          if (!covered[ni] && !visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        }
      }
      const bboxCells = (maxR - minR + 1) * (maxC - minC + 1);
      const area = count * cellW * cellH;
      // Ignore slivers from grid quantisation at quad edges (less than one
      // cell's worth of wall or under 0.02 m²).
      if (count <= 1 || area < 20000) continue;
      regions.push({
        x: bounds.x + minC * cellW,
        y: bounds.y + minR * cellH,
        width: (maxC - minC + 1) * cellW,
        height: (maxR - minR + 1) * cellH,
        area,
        cells: count,
        fillRatio: count / bboxCells,
        approximate: true,
      });
    }
  }
  regions.sort((a, b) => b.area - a.area);
  return {
    cells: covered,
    cols,
    rows,
    bounds,
    cellW,
    cellH,
    gaps: regions,
  };
}


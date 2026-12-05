import { add, scale } from './math-utils.js';

const DEFAULT_OPTIONS = Object.freeze({
  // World-space march step inside each constant-occupancy segment.
  // Halving it must not thicken a uniform medium: every step applies the
  // analytical Beer-Lambert factor exp(-sigma * length), and segment
  // boundaries align to grid box faces so the integrated length is exact at
  // any step size.
  stepSize: 0.2,
  extinction: 1.2,
  maxDistance: 120,
  maxSteps: 16384,
  // { axis: 0|1|2, position } keeps the half-space point[axis] >= position.
  clipPlane: null,
  // Linear RGB background; null means a fully transparent background.
  background: null,
});

function mergeOptions(options) {
  return { ...DEFAULT_OPTIONS, ...(options ?? {}) };
}

function emptyReport(grids, options) {
  return {
    color: options.background ? [...options.background] : [0, 0, 0],
    alpha: options.background ? 1 : 0,
    transmittance: 1,
    transmittanceAtSurface: 1,
    finalTransmittance: options.background ? 0 : 1,
    solidHit: null,
    clipped: false,
    clipPoint: null,
    totalFogLength: 0,
    steps: 0,
    segment: [0, 0],
    gridReports: grids.map((grid) => ({
      name: grid.name,
      color: grid.color,
      geometricLength: 0,
      opticalLength: 0,
    })),
  };
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/**
 * March one ray through the scene.
 *
 * Physics used:
 *   sigma(p)      = extinction * sum of grid densities at p
 *   source color  = extinction-weighted average of overlapping grid colors
 *   per step      = Beer-Lambert exp(-sigma * stepLength)
 *
 * The ray is first split at every grid box face (and the clip plane), so each
 * segment has a fixed set of participating grids. Density and color are
 * evaluated at step midpoints inside a segment only; uniform media are then
 * exact at any step size and overlapping grids composite independently of
 * their input order because the combined medium is evaluated at each point.
 * Opaque solids terminate the ray and nothing behind them contributes.
 */
export function traceRay(origin, dir, scene, options = {}) {
  const config = mergeOptions(options);
  const { grids, solids } = scene;
  const report = emptyReport(grids, config);

  // 1. Nearest opaque surface.
  let tSolid = Infinity;
  let solidTarget = null;
  for (const solid of solids) {
    const t = solid.intersect(origin, dir);
    if (t !== null && t < tSolid) {
      tSolid = t;
      solidTarget = solid;
    }
  }

  // 2. March interval, optionally narrowed by an axis-aligned clip plane.
  //    The kept half-space is point[axis] >= position.
  let tStart = 0;
  let tEnd = Math.min(tSolid, config.maxDistance);
  let clipAt = null; // parametric position of an actual plane truncation

  if (config.clipPlane) {
    const { axis, position } = config.clipPlane;
    const d = dir[axis];
    const o = origin[axis];
    if (Math.abs(d) < 1e-9) {
      if (o < position) {
        // Parallel ray entirely inside the removed side.
        report.clipped = true;
        return report;
      }
    } else {
      const tPlane = (position - o) / d;
      if (o >= position) {
        // Starting in the kept half-space; the ray may exit through the plane.
        if (tPlane > 0 && tPlane < tEnd) {
          tEnd = tPlane;
          clipAt = tPlane;
        }
      } else if (tPlane <= 0) {
        // In the removed half-space and moving away from the plane.
        report.clipped = true;
        report.clipPoint = add(origin, scale(dir, tPlane));
        return report;
      } else {
        // In the removed half-space but heading into the kept one.
        tStart = tPlane;
        clipAt = tPlane;
      }
    }
    report.clipped = clipAt !== null;
  }

  if (tEnd <= tStart + 1e-9) {
    if (tSolid <= config.maxDistance && !report.clipped &&
        tSolid >= tStart - 1e-9 && tSolid <= tEnd + 1e-9) {
      finishAtSurface(report, solidTarget, origin, dir, tSolid, config);
    }
    if (clipAt !== null) {
      report.clipPoint = add(origin, scale(dir, clipAt));
    }
    return report;
  }

  report.segment = [tStart, tEnd];

  // 3. Build boundary-aligned segments from the grid box crossings.
  const boundaries = [tStart, tEnd];
  const intervals = grids.map(() => null);
  const activeAtStart = [];
  for (let g = 0; g < grids.length; g += 1) {
    const interval = grids[g].rayInterval(origin, dir);
    if (!interval) continue;
    const enter = Math.max(interval[0], tStart);
    const exit = Math.min(interval[1], tEnd);
    if (exit <= enter + 1e-9) continue;
    intervals[g] = [enter, exit];
    boundaries.push(enter, exit);
    if (enter <= tStart + 1e-9) activeAtStart.push(g);
  }
  boundaries.sort((a, b) => a - b);
  const unique = [boundaries[0]];
  for (const t of boundaries) {
    if (t - unique[unique.length - 1] > 1e-9) unique.push(t);
  }

  // 4. Fixed-size front-to-back integration per segment. The final sub-step
  //    keeps its true (shorter) length, so total lengths never overshoot.
  let transmittance = 1;
  const accumulated = [0, 0, 0];
  const perGridOptical = grids.map(() => 0);
  const perGridGeometric = grids.map(() => 0);
  let totalFogLength = 0;
  let steps = 0;
  let active = new Set(activeAtStart);

  for (let s = 0; s < unique.length - 1; s += 1) {
    const segStart = unique[s];
    const segEnd = unique[s + 1];

    // Refresh the active set: a boundary is some grid's enter or exit.
    if (s > 0) {
      active = new Set();
      for (let g = 0; g < grids.length; g += 1) {
        const interval = intervals[g];
        if (interval && interval[0] <= segStart + 1e-9 &&
            interval[1] >= segEnd - 1e-9) {
          active.add(g);
        }
      }
    }
    if (active.size === 0) continue;

    let t = segStart;
    while (t < segEnd - 1e-9 && steps < config.maxSteps) {
      const stepLength = Math.min(config.stepSize, segEnd - t);
      const midpoint = add(origin, scale(dir, t + stepLength * 0.5));

      let sigmaTotal = 0;
      const weightedColor = [0, 0, 0];
      for (const g of active) {
        const density = grids[g].sampleWorld(midpoint);
        if (density <= 1e-9) continue;
        const sigma = density * config.extinction;
        sigmaTotal += sigma;
        perGridOptical[g] += sigma * stepLength;
        perGridGeometric[g] += stepLength;
        const gridColor = grids[g].color;
        for (let channel = 0; channel < 3; channel += 1) {
          weightedColor[channel] += sigma * gridColor[channel];
        }
      }

      if (sigmaTotal > 0) {
        const stepTransmittance = Math.exp(-sigmaTotal * stepLength);
        const alpha = 1 - stepTransmittance;
        for (let channel = 0; channel < 3; channel += 1) {
          accumulated[channel] +=
            transmittance * alpha * (weightedColor[channel] / sigmaTotal);
        }
        transmittance *= stepTransmittance;
        totalFogLength += stepLength;
      }

      t += stepLength;
      steps += 1;
    }
  }

  report.steps = steps;
  report.totalFogLength = totalFogLength;
  report.transmittance = transmittance;
  report.transmittanceAtSurface = transmittance;
  for (let g = 0; g < grids.length; g += 1) {
    report.gridReports[g].geometricLength = perGridGeometric[g];
    report.gridReports[g].opticalLength = perGridOptical[g];
  }

  if (clipAt !== null) {
    report.clipPoint = add(origin, scale(dir, clipAt));
  }

  // 5. Resolve what ended the ray.
  const surfaceVisible = tSolid <= config.maxDistance &&
    tSolid >= tStart - 1e-9 &&
    (report.clipped === false || tSolid < tEnd - 1e-9);

  if (surfaceVisible) {
    finishAtSurface(report, solidTarget, origin, dir, tSolid, config,
      transmittance, accumulated);
  } else if (config.background) {
    for (let channel = 0; channel < 3; channel += 1) {
      accumulated[channel] += transmittance * config.background[channel];
    }
    report.color = accumulated;
    report.alpha = 1;
    report.finalTransmittance = 0;
  } else {
    // Transparent background: premultiplied color, alpha from the fog alone.
    report.color = accumulated;
    report.alpha = clamp01(1 - transmittance);
    report.finalTransmittance = transmittance;
  }

  return report;
}

function finishAtSurface(report, solid, origin, dir, tHit, config,
  transmittance = 1, accumulated = [0, 0, 0]) {
  const point = add(origin, scale(dir, tHit));
  report.solidHit = {
    name: solid.name,
    kind: solid.kind,
    t: tHit,
    point,
    color: solid.color,
  };
  // The opaque surface replaces everything behind it: no light passes through.
  report.color = [
    accumulated[0] + transmittance * solid.color[0],
    accumulated[1] + transmittance * solid.color[1],
    accumulated[2] + transmittance * solid.color[2],
  ];
  report.alpha = 1;
  report.transmittanceAtSurface = transmittance;
  report.finalTransmittance = 0;
  report.transmittance = transmittance;
}

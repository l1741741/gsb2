import { DensityGrid, emptyDensities, uniformDensities } from './density-grid.js';
import { boxSolid, cylinderSolid, solidFromJSON } from './solids.js';

/**
 * A scene is a plain object { name, grids: DensityGrid[], solids: Solid[] }.
 * Grid ordering carries no rendering meaning: the integrator evaluates the
 * combined medium at each point, so swapping two grids yields the same image.
 */
export function createScene({ name = 'scene', grids = [], solids = [] } = {}) {
  if (!Array.isArray(grids) || !Array.isArray(solids)) {
    throw new TypeError('grids and solids must be arrays');
  }
  return { name, grids: [...grids], solids: [...solids] };
}

export function sceneFromJSON(data) {
  if (!data || typeof data !== 'object') {
    throw new TypeError('scene JSON must be an object');
  }
  return createScene({
    name: data.name ?? 'imported scene',
    grids: (data.grids ?? []).map((grid) => DensityGrid.fromJSON(grid)),
    solids: (data.solids ?? []).map((solid) => solidFromJSON(solid)),
  });
}

/**
 * Sample A: a transparent grid (empty cells) next to a uniform fog slab.
 * The empty region must stay fully transparent while the uniform slab
 * darkens smoothly with path length.
 */
export function sampleTransparentAndUniform() {
  const dimensions = [8, 8, 8];
  const transparent = new DensityGrid({
    name: 'empty-grid',
    origin: [-6, 0, -3],
    size: [4, 4, 6],
    dimensions,
    densities: emptyDensities(dimensions),
    color: [0.75, 0.8, 0.85],
  });
  const uniform = new DensityGrid({
    name: 'uniform-fog',
    origin: [-2, 0, -3],
    size: [8, 4, 6],
    dimensions: [16, 8, 12],
    densities: uniformDensities([16, 8, 12], 0.55),
    color: [0.72, 0.78, 0.82],
  });
  const floor = boxSolid({
    name: 'floor',
    minCorner: [-8, -0.4, -5],
    maxCorner: [8, 0, 5],
    color: [0.32, 0.3, 0.28],
  });
  return createScene({
    name: 'transparent-and-uniform',
    grids: [transparent, uniform],
    solids: [floor],
  });
}

/**
 * Sample B: two differently colored overlapping fog regions with one opaque
 * column standing through the overlap. Columns must block the fog behind them
 * and the overlap must blend by physical density, not by input order.
 */
export function sampleOverlapColumn() {
  const cool = new DensityGrid({
    name: 'cool-fog',
    origin: [-5, 0, -2],
    size: [8, 3.4, 4],
    dimensions: [16, 7, 8],
    densities: uniformDensities([16, 7, 8], 0.5),
    color: [0.45, 0.62, 0.85],
  });
  const warm = new DensityGrid({
    name: 'warm-fog',
    origin: [-1, 0, -2],
    size: [8, 3.4, 4],
    dimensions: [16, 7, 8],
    densities: uniformDensities([16, 7, 8], 0.5),
    color: [0.9, 0.62, 0.4],
  });
  const floor = boxSolid({
    name: 'floor',
    minCorner: [-8, -0.4, -5],
    maxCorner: [8, 0, 5],
    color: [0.3, 0.28, 0.26],
  });
  const column = cylinderSolid({
    name: 'column',
    base: [1.4, 0, 0],
    height: 4.2,
    radius: 0.55,
    color: [0.72, 0.68, 0.6],
  });
  const backWall = boxSolid({
    name: 'back-wall',
    minCorner: [-8, 0, -3.6],
    maxCorner: [8, 3.6, -3.2],
    color: [0.4, 0.38, 0.36],
  });
  return createScene({
    name: 'overlap-with-column',
    grids: [cool, warm],
    solids: [floor, column, backWall],
  });
}

/**
 * Sample C: a ground-hugging corridor fog bank with several columns, matching
 * the architectural use case of low fog drifting past pillars.
 */
export function sampleCorridor() {
  const nx = 24;
  const ny = 5;
  const nz = 8;
  const densities = new Array(nx * ny * nz).fill(0);
  // Thick near the floor, thinning upward; gentle variation along the corridor.
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      const vertical = Math.max(0, 1 - y / (ny - 1));
      for (let x = 0; x < nx; x += 1) {
        const wave = 0.85 + 0.15 * Math.sin((x / nx) * Math.PI * 2);
        densities[x + nx * (y + ny * z)] =
          Math.min(1, 0.6 * vertical * vertical * wave);
      }
    }
  }
  const fog = new DensityGrid({
    name: 'ground-fog',
    origin: [-8, 0, -3],
    size: [16, 2, 6],
    dimensions: [nx, ny, nz],
    densities,
    color: [0.78, 0.82, 0.85],
  });
  const solids = [
    boxSolid({
      name: 'floor',
      minCorner: [-9, -0.4, -4],
      maxCorner: [9, 0, 4],
      color: [0.3, 0.29, 0.27],
    }),
    boxSolid({
      name: 'ceiling',
      minCorner: [-9, 3.4, -4],
      maxCorner: [9, 3.8, 4],
      color: [0.34, 0.32, 0.3],
    }),
    boxSolid({
      name: 'back-wall',
      minCorner: [-9, 0, -3.8],
      maxCorner: [9, 3.4, -3.4],
      color: [0.38, 0.36, 0.34],
    }),
  ];
  for (const x of [-5, -1.7, 1.7, 5]) {
    solids.push(cylinderSolid({
      name: `column-${x}`,
      base: [x, 0, 0.6],
      height: 3.4,
      radius: 0.4,
      color: [0.7, 0.66, 0.6],
    }));
  }
  return createScene({ name: 'corridor-ground-fog', grids: [fog], solids });
}

export const BUILTIN_SAMPLES = Object.freeze([
  { key: 'overlap', label: '异色雾区夹柱子', build: sampleOverlapColumn },
  { key: 'uniform', label: '透明格 + 均匀格', build: sampleTransparentAndUniform },
  { key: 'corridor', label: '走廊贴地雾', build: sampleCorridor },
]);

/** Camera positions used by the demo to jump inside or outside the fog. */
export const CAMERA_PRESETS = Object.freeze({
  outside: {
    label: '雾外视角',
    position: [10.5, 4.2, 9.5],
    target: [0, 1.2, 0],
  },
  inside: {
    label: '雾内视角',
    position: [0.2, 1.4, 1.6],
    target: [-4.5, 1.2, -0.6],
  },
  corridor: {
    label: '走廊纵深',
    position: [-8.5, 1.7, 2.4],
    target: [7, 1.1, -0.8],
  },
});

// Full mip pyramids for a normal/roughness surface.
//
// buildAwarePyramid() renormalises averaged normals and folds the normal
// variance into roughness (Toksvig-style) so cancelling fine ridges produce a
// wider highlight.
//
// buildNaivePyramid() mimics a generic texture down-sampler: normals are box
// averaged in their *encoded* RGB space and never renormalised, and roughness
// is box averaged. At small sizes its normal vectors shrink and tilt randomly,
// which is the sparkling seen when a plain RGB mip chain is used for a normal
// map. Both chains use the identical sourceBlock() partition, so level sizes
// and texture coordinates always line up between the two proof samples.

import {
  ALGORITHM_VERSION,
  averageNormals,
  averageRoughness,
  blockCoverage,
  combineRoughness,
  levelCount,
  levelDimensions,
  sourceBlock,
} from './mipmath.js';

function createLevel(level, width, height) {
  const count = width * height;
  return {
    level,
    width,
    height,
    nx: new Float32Array(count),
    ny: new Float32Array(count),
    nz: new Float32Array(count),
    roughness: new Float32Array(count),
    // Per-texel mean-normal length (aware pyramid) / encoded-vector length
    // (naive pyramid). 1 == every source normal agreed.
    meanLength: new Float32Array(count),
    // Fraction of a full 2x2 source block; < 1 only on odd-dimension borders.
    coverage: new Float32Array(count),
  };
}

function copyLevel0(surface) {
  const level = createLevel(0, surface.width, surface.height);
  level.nx.set(surface.nx);
  level.ny.set(surface.ny);
  level.nz.set(surface.nz);
  level.roughness.set(surface.roughness);
  level.meanLength.fill(1);
  level.coverage.fill(1);
  return level;
}

// Build one coarser level from a finer one. `mode` selects how the averaged
// normals are treated; the block partition, weights and sizes are shared.
function reduceLevel(finer, mode) {
  const { width: dstWidth, height: dstHeight } = levelDimensions(
    finer.width,
    finer.height,
    1,
  );
  const dst = createLevel(finer.level + 1, dstWidth, dstHeight);
  for (let y = 0; y < dstHeight; y += 1) {
    for (let x = 0; x < dstWidth; x += 1) {
      const block = sourceBlock(finer.width, finer.height, x, y);
      const mean = averageNormals(finer, block);
      const meanR = averageRoughness(finer, block);
      const dstIndex = y * dstWidth + x;
      dst.coverage[dstIndex] = blockCoverage(block);
      dst.meanLength[dstIndex] = mean.q;
      if (mode === 'aware') {
        dst.nx[dstIndex] = mean.nx;
        dst.ny[dstIndex] = mean.ny;
        dst.nz[dstIndex] = mean.nz;
        dst.roughness[dstIndex] = combineRoughness(meanR, mean.q);
      } else {
        // Naive path: keep the raw box average (its length is < 1) exactly as
        // an RGB box filter would store it, and only box-average roughness.
        dst.nx[dstIndex] = mean.nx * mean.q;
        dst.ny[dstIndex] = mean.ny * mean.q;
        dst.nz[dstIndex] = mean.nz * mean.q;
        dst.roughness[dstIndex] = Math.min(1, Math.max(0, meanR));
      }
    }
  }
  return dst;
}

function buildPyramid(surface, mode) {
  const total = levelCount(surface.width, surface.height);
  const levels = [copyLevel0(surface)];
  while (levels.length < total) {
    levels.push(reduceLevel(levels[levels.length - 1], mode));
  }
  return {
    mode,
    width: surface.width,
    height: surface.height,
    algorithm: mode === 'aware' ? ALGORITHM_VERSION : 'box-rgb-no-renorm-v1',
    levels,
  };
}

export function buildAwarePyramid(surface) {
  return buildPyramid(surface, 'aware');
}

export function buildNaivePyramid(surface) {
  return buildPyramid(surface, 'naive');
}

// Summarise which texels of each level sit on an odd-dimension border and how
// many source texels their blocks covered. Used by the proof page and tests to
// demonstrate that border texels participate in the down-sampling.
export function edgeParticipation(pyramid) {
  return pyramid.levels.map((level) => {
    let minCoverage = 1;
    let partial = 0;
    let borderTexels = 0;
    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        const border = x === level.width - 1 || y === level.height - 1;
        if (!border) continue;
        borderTexels += 1;
        const coverage = level.coverage[y * level.width + x];
        minCoverage = Math.min(minCoverage, coverage);
        if (coverage < 1) partial += 1;
      }
    }
    return {
      level: level.level,
      width: level.width,
      height: level.height,
      borderTexels,
      partialCoverageTexels: partial,
      minCoverage: level.width === 1 && level.height === 1 ? 1 : minCoverage,
    };
  });
}

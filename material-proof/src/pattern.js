// Procedural test surfaces. Every generator returns a plain surface object
// ({ width, height, nx, ny, nz, roughness }) of unit normals in local tangent
// space and roughness values in [0,1]. The code only uses Float32Array and
// Math, so it runs unchanged in the browser and in Node.

const FLAT_ROUGHNESS = 0.35;
const SLOPE = 0.6; // tangent component of the generated斜面
const EDGE_ROUGHNESS = 0.18;

function createSurface(width, height) {
  const count = width * height;
  return {
    width,
    height,
    nx: new Float32Array(count),
    ny: new Float32Array(count),
    nz: new Float32Array(count),
    roughness: new Float32Array(count),
  };
}

function setNormal(surface, x, y, xn, yn, zn, roughness) {
  const index = y * surface.width + x;
  const length = Math.hypot(xn, yn, zn) || 1;
  surface.nx[index] = xn / length;
  surface.ny[index] = yn / length;
  surface.nz[index] = zn / length;
  surface.roughness[index] = Math.min(1, Math.max(0, roughness));
}

// Entirely flat +z surface with uniform input roughness. Down-sampling must
// preserve both the flat normal and this roughness at every level.
export function createFlatSurface(width = 32, height = 16, roughness = FLAT_ROUGHNESS) {
  const surface = createSurface(width, height);
  for (let i = 0; i < width * height; i += 1) {
    surface.nz[i] = 1;
    surface.roughness[i] = roughness;
  }
  return surface;
}

// Dense interleaved slopes: neighbouring columns face +x / -x. The fine ridge
// directions cancel as soon as two columns share a mip texel.
export function createInterleavedSurface(width = 32, height = 16, roughness = FLAT_ROUGHNESS) {
  const surface = createSurface(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const tangent = (x % 2 === 0 ? 1 : -1) * SLOPE;
      setNormal(surface, x, y, tangent, 0, 1, roughness);
    }
  }
  return surface;
}

// Odd-width proof chart (default 33x17). It contains three regions:
//
//   [0, flatWidth)        flat +z area, uniform roughness
//   [flatWidth, width-1)  dense interleaved +x/-x slopes (ny is always 0)
//   width-1               a single edge column whose direction varies on its
//                         own along y (alternating +/-y tilt) and which carries
//                         a distinct roughness value
//
// Because nothing inside the image has a ny component, the edge column's
// contribution is directly visible in an exported coarser level: the border
// texel has a non-zero ny and an intermediate roughness.
export function createTestChart(width = 33, height = 17, options = {}) {
  if (width % 2 === 0) throw new RangeError('test chart width must be odd');
  if (width < 5) throw new RangeError('test chart needs at least 5 columns');
  const flatRoughness = options.flatRoughness ?? FLAT_ROUGHNESS;
  const edgeRoughness = options.edgeRoughness ?? EDGE_ROUGHNESS;
  const surface = createSurface(width, height);
  const flatWidth = Math.floor((width - 1) / 2);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      if (x < flatWidth) {
        setNormal(surface, x, y, 0, 0, 1, flatRoughness);
      } else {
        const tangent = (x % 2 === 0 ? 1 : -1) * SLOPE;
        setNormal(surface, x, y, tangent, 0, 1, flatRoughness);
      }
    }
    // Edge column: direction alternates in y, independent of the x ridges.
    const edgeTilt = (y % 2 === 0 ? 1 : -1) * SLOPE;
    setNormal(surface, width - 1, y, 0, edgeTilt, 1, edgeRoughness);
  }
  return surface;
}

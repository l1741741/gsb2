// Deterministic synthetic scan: colored points arranged in sloped layers,
// plus exact duplicates and an off-layer cluster. No Math.random() — every
// value derives from integer indices, so tests and demos are reproducible.

function hslToRgb(hue, saturation, lightness) {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const prime = ((hue % 360) / 60);
  const x = chroma * (1 - Math.abs((prime % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (prime < 1) [r, g, b] = [chroma, x, 0];
  else if (prime < 2) [r, g, b] = [x, chroma, 0];
  else if (prime < 3) [r, g, b] = [0, chroma, x];
  else if (prime < 4) [r, g, b] = [0, x, chroma];
  else if (prime < 5) [r, g, b] = [x, 0, chroma];
  else [r, g, b] = [chroma, 0, x];
  const match = lightness - chroma / 2;
  return [
    Math.round((r + match) * 255),
    Math.round((g + match) * 255),
    Math.round((b + match) * 255),
  ];
}

// Layer k lies on the tilted plane z = slope * (x + y) + layerGap * k.
// Each layer gets a deterministic jitter so slab membership changes visibly
// when the slice plane moves or the thickness changes.
export function makeObliqueLayers(options = {}) {
  const layerCount = options.layerCount ?? 4;
  const gridSide = options.gridSide ?? 12;
  const layerGap = options.layerGap ?? 2;
  const slope = options.slope ?? 0.25;
  const jitter = options.jitter ?? 0.15;
  const duplicateEvery = options.duplicateEvery ?? 17; // 0 disables duplicates
  const noisePoints = options.noisePoints ?? 24;

  const points = [];
  const duplicates = [];

  for (let layer = 0; layer < layerCount; layer += 1) {
    for (let iy = 0; iy < gridSide; iy += 1) {
      for (let ix = 0; ix < gridSide; ix += 1) {
        const sequence = points.length;
        const jx = ((sequence * 7 + 3) % 11 - 5) / 5 * jitter;
        const jy = ((sequence * 13 + 5) % 11 - 5) / 5 * jitter;
        const x = ix - gridSide / 2 + 0.5 + jx;
        const y = iy - gridSide / 2 + 0.5 + jy;
        const jz = ((sequence * 17 + 11) % 11 - 5) / 5 * jitter;
        const z = slope * (x + y) + layerGap * layer + jz;
        const [r, g, b] = hslToRgb(layer * (360 / layerCount) + ix * 2, 0.65, 0.55);
        const point = { x, y, z, r, g, b };
        points.push(point);

        if (duplicateEvery > 0 && sequence > 0 && sequence % duplicateEvery === 0) {
          // Exact duplicate: same position AND color, like a repeated scan.
          duplicates.push({ ...point });
        }
      }
    }
  }

  // Off-layer cluster sitting well away from every sloped layer; a thin slab
  // placed through the layers must not pick these up, and they give the grid
  // an empty region to prove data-free cells stay background-colored.
  for (let index = 0; index < noisePoints; index += 1) {
    const x = gridSide + 4 + (index % 3);
    const y = gridSide + 4 + Math.floor(index / 3);
    const z = 12 + (index % 4);
    points.push({ x, y, z, r: 40, g: 40, b: 40 });
  }

  return {
    points,
    duplicates,
    allPoints: [...points, ...duplicates],
    meta: {
      layerCount,
      gridSide,
      layerGap,
      slope,
      jitter,
      duplicateEvery,
      noisePoints,
      baseCount: points.length,
      duplicateCount: duplicates.length,
    },
  };
}

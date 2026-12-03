// Shared fixtures for the edge-blend tests.

export function quadrilateral(x, y, width, height) {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

export function greySource(width = 512, height = 512, level = 160) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = level;
    data[i + 1] = level;
    data[i + 2] = level;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

export function rigWith(quadA, quadB, options = {}) {
  return {
    wall: { units: 'mm', width: null, height: null },
    projectors: [
      { name: 'A', resolution: options.resA ?? { width: 960, height: 540 }, quad: quadA },
      { name: 'B', resolution: options.resB ?? { width: 960, height: 540 }, quad: quadB },
    ],
  };
}

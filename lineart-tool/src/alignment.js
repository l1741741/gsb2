// Explicit coordinate mapping between the source line-art image and the
// reduced output. Both images use a top-left origin. A source pixel is a unit
// square; its centre is at (x + 0.5, y + 0.5).
//
// A source pixel belongs to exactly one output pixel ("bin"):
//   outX = floor((srcX + 0.5) * scaleX)
// This is the same partition the resampler accumulates into, so the QA report
// and the pixels it talks about cannot drift apart. The inverse of an output
// pixel centre back into source coordinates is:
//   srcX = (outX + 0.5) / scaleX - 0.5

export function createAlignment(sourceWidth, sourceHeight, outputWidth, outputHeight) {
  if (sourceWidth <= 0 || sourceHeight <= 0 || outputWidth <= 0 || outputHeight <= 0) {
    throw new RangeError('all image dimensions must be positive');
  }
  const scaleX = outputWidth / sourceWidth;
  const scaleY = outputHeight / sourceHeight;

  const mapPixel = (sourceX, sourceY) => ({
    x: Math.min(outputWidth - 1, Math.max(0, Math.floor((sourceX + 0.5) * scaleX))),
    y: Math.min(outputHeight - 1, Math.max(0, Math.floor((sourceY + 0.5) * scaleY))),
  });

  const inversePixel = (outputX, outputY) => ({
    x: Math.min(sourceWidth - 1, Math.max(0, Math.round((outputX + 0.5) / scaleX - 0.5))),
    y: Math.min(sourceHeight - 1, Math.max(0, Math.round((outputY + 0.5) / scaleY - 0.5))),
  });

  // Continuous inverse is useful for documenting and for sub-pixel regions.
  const inversePoint = (outputX, outputY) => ({
    x: (outputX + 0.5) / scaleX - 0.5,
    y: (outputY + 0.5) / scaleY - 0.5,
  });

  const sourcePixelToOutput = (sourceX, sourceY) => mapPixel(sourceX, sourceY);

  const outputBoundsForSourceRect = (x, y, width, height) => {
    const left = Math.max(0, Math.floor(x));
    const top = Math.max(0, Math.floor(y));
    const right = Math.min(sourceWidth - 1, Math.ceil(x + width) - 1);
    const bottom = Math.min(sourceHeight - 1, Math.ceil(y + height) - 1);
    if (right < left || bottom < top) return null;
    const a = mapPixel(left, top);
    const b = mapPixel(right, bottom);
    return {
      x: a.x,
      y: a.y,
      width: b.x - a.x + 1,
      height: b.y - a.y + 1,
    };
  };

  const describe = () => ({
    units: 'pixel',
    source: {
      width: sourceWidth,
      height: sourceHeight,
      origin: 'top-left',
      pixelCentre: [0.5, 0.5],
    },
    output: {
      width: outputWidth,
      height: outputHeight,
      origin: 'top-left',
      pixelCentre: [0.5, 0.5],
    },
    scale: { x: scaleX, y: scaleY, uniform: Math.abs(scaleX - scaleY) < 1e-12 },
    forward: {
      mode: 'source-pixel-centre-to-output-bin',
      x: 'floor((sourceX + 0.5) * scaleX)',
      y: 'floor((sourceY + 0.5) * scaleY)',
    },
    inverse: {
      mode: 'output-pixel-centre-to-source-point',
      x: '(outputX + 0.5) / scaleX - 0.5',
      y: '(outputY + 0.5) / scaleY - 0.5',
      note: 'inversePoint returns the continuous source coordinate; inversePixel rounds and clamps it',
    },
    landmarks: [
      { name: 'source-pixel-0-0', source: { x: 0, y: 0 }, output: mapPixel(0, 0) },
      {
        name: 'source-pixel-last',
        source: { x: sourceWidth - 1, y: sourceHeight - 1 },
        output: mapPixel(sourceWidth - 1, sourceHeight - 1),
      },
      {
        name: 'output-pixel-0-0',
        output: { x: 0, y: 0 },
        source: inversePoint(0, 0),
      },
      {
        name: 'output-pixel-last',
        output: { x: outputWidth - 1, y: outputHeight - 1 },
        source: inversePoint(outputWidth - 1, outputHeight - 1),
      },
    ],
  });

  return {
    sourceWidth,
    sourceHeight,
    outputWidth,
    outputHeight,
    scaleX,
    scaleY,
    mapPixel,
    inversePixel,
    inversePoint,
    outputBoundsForSourceRect,
    describe,
  };
}

// A viewport that draws the exact segment list produced by layoutWireframe.
// No projection maths lives here: the canvas only paints screen coordinates,
// so the preview and the SVG are guaranteed to agree.

import { segmentStyle } from './svg.js';
import { MeshError } from './mesh.js';

export function drawLayout(context, layout, { showHidden = true, devicePixelRatio = 1, style } = {}) {
  if (!context || typeof context.clearRect !== 'function') throw new MeshError('drawLayout needs a Canvas 2D context');
  if (!layout) throw new MeshError('drawLayout needs a layout');
  context.save();
  try {
    context.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    const background = style?.background ?? layout.style?.background;
    context.clearRect(0, 0, layout.width, layout.height);
    if (background) {
      context.fillStyle = background;
      context.fillRect(0, 0, layout.width, layout.height);
    }
    // The layout already lists segments in paint order, and the SVG writer
    // walks the same list. Both use segmentStyle(), so a given line cannot be
    // drawn differently in the two views.
    context.lineCap = 'round';
    for (const segment of layout.segments) {
      const paint = segmentStyle(segment, style ?? layout.style, { showHidden });
      if (!paint) continue;
      context.beginPath();
      context.strokeStyle = paint.stroke;
      context.lineWidth = paint.width;
      context.setLineDash(paint.dash ? paint.dash.split(/\s+/).map(Number) : []);
      context.moveTo(segment.start.x, segment.start.y);
      context.lineTo(segment.end.x, segment.end.y);
      context.stroke();
    }
  } finally {
    context.restore();
  }
}

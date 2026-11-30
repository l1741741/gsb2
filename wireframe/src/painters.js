// Two painters over the same segment records:
//   paintCanvas: draws into a Canvas 2D context
//   buildSVG:    serializes the identical geometry to editable SVG
// Segments carry { x0, y0, x1, y1, style: { stroke, width, dash } }.

function round(value) {
  // Four decimals keep the SVG compact while staying well below a pixel.
  const rounded = Math.round(value * 10000) / 10000;
  if (!Number.isFinite(rounded)) {
    throw new Error('refusing to serialize a non-finite SVG coordinate');
  }
  return rounded;
}

export function paintCanvas(ctx, view, { showHidden = true, background = '#ffffff' } = {}) {
  const { width, height } = view.viewport;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  const draw = (segment) => {
    ctx.beginPath();
    ctx.moveTo(segment.x0, segment.y0);
    ctx.lineTo(segment.x1, segment.y1);
    ctx.strokeStyle = segment.style.stroke;
    ctx.lineWidth = segment.style.width;
    ctx.setLineDash(segment.style.dash ?? []);
    ctx.stroke();
  };

  if (showHidden) for (const segment of view.hiddenSegments) draw(segment);
  for (const segment of view.visibleSegments) draw(segment);
  ctx.setLineDash([]);
  ctx.restore();
}

function svgSegment(segment) {
  const dash = segment.style.dash ? ` stroke-dasharray="${segment.style.dash.join(' ')}"` : '';
  return (
    `<line x1="${round(segment.x0)}" y1="${round(segment.y0)}" ` +
    `x2="${round(segment.x1)}" y2="${round(segment.y1)}" ` +
    `stroke="${segment.style.stroke}" stroke-width="${segment.style.width}"` +
    ` stroke-linecap="round"${dash}/>`
  );
}

// Builds a standalone SVG document string matching the preview viewport.
export function buildSVG(view, { showHidden = true, background = '#ffffff', includeBackground = true } = {}) {
  const { width, height } = view.viewport;
  const lines = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
      `viewBox="0 0 ${width} ${height}">`,
  );
  if (includeBackground) {
    lines.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${background}"/>`);
  }
  if (showHidden && view.hiddenSegments.length > 0) {
    lines.push('<g id="hidden-edges">');
    for (const segment of view.hiddenSegments) lines.push(svgSegment(segment));
    lines.push('</g>');
  }
  lines.push('<g id="visible-edges">');
  for (const segment of view.visibleSegments) lines.push(svgSegment(segment));
  lines.push('</g>');
  lines.push('</svg>');
  return lines.join('\n');
}

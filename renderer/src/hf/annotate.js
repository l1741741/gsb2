// Canvas 2D annotation overlay for a rendered frame: the calibrated lateral
// scale bar, the amber image-edge ring, and magenta hatching over no-data
// cells. Drawing these on top of putImageData keeps the core renderer free
// of DOM/Canvas dependencies while the live view and exported PNGs share the
// exact same annotation geometry.

import { niceScaleBar, projectEdgeRing } from './camera.js';

const AMBER = 'rgba(245, 176, 32, 0.95)';
const MAGENTA = 'rgba(236, 72, 153, 0.95)';

function drawScaleBar(ctx, frame) {
  const { width, height } = frame;
  const bar = niceScaleBar(frame.camera.ppm, Math.round(width * 0.085));
  const x = Math.round(Math.max(20, width * 0.025));
  const y = Math.round(height - Math.max(26, height * 0.045));
  const len = bar.px;
  const tick = Math.max(7, Math.round(height * 0.012));

  ctx.save();
  ctx.lineCap = 'butt';
  // Halo for readability over light or dark surface.
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + len, y);
  ctx.moveTo(x, y - tick);
  ctx.lineTo(x, y + tick);
  ctx.moveTo(x + len, y - tick);
  ctx.lineTo(x + len, y + tick);
  ctx.stroke();

  ctx.strokeStyle = '#f4f7fb';
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + len, y);
  ctx.moveTo(x, y - tick);
  ctx.lineTo(x, y + tick);
  ctx.moveTo(x + len, y - tick);
  ctx.lineTo(x + len, y + tick);
  ctx.stroke();

  ctx.font = `600 ${Math.round(Math.max(13, height * 0.022))}px ui-sans-serif, system-ui, "PingFang SC", sans-serif`;
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(0,0,0,0.65)';
  ctx.fillStyle = '#f4f7fb';
  const label = `${bar.label}  横向标尺`;
  ctx.strokeText(label, x, y - tick - 4);
  ctx.fillText(label, x, y - tick - 4);
  ctx.restore();
}

function drawEdgeRing(ctx, frame, field, params) {
  if (params.mode === 'mask') return; // mask view stays a pure mask
  const ring = projectEdgeRing(frame.camera, field, (k) => frame.vertexZ[k] ?? 0);
  if (ring.length < 3) return;
  ctx.save();
  ctx.strokeStyle = AMBER;
  ctx.lineWidth = Math.max(1.5, frame.width * 0.0016);
  ctx.setLineDash([Math.max(6, frame.width * 0.006), Math.max(4, frame.width * 0.004)]);
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(ring[0].sx, ring[0].sy);
  for (let i = 1; i < ring.length; i += 1) ctx.lineTo(ring[i].sx, ring[i].sy);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

function drawNodataHatch(ctx, frame, field) {
  const { dx, dy } = { dx: field.physicalWidthMm / field.nx, dy: field.physicalHeightMm / field.ny };
  ctx.save();
  ctx.strokeStyle = MAGENTA;
  ctx.lineWidth = Math.max(1, frame.width * 0.0012);
  const hatchGap = Math.max(5, frame.width * 0.006);
  for (let j = 0; j < field.ny; j += 1) {
    for (let i = 0; i < field.nx; i += 1) {
      const k = j * field.nx + i;
      if (field.nodataRaw === null || field.raw[k] !== field.nodataRaw) continue;
      const x = (i + 0.5) * dx - field.physicalWidthMm / 2;
      const y = field.physicalHeightMm / 2 - (j + 0.5) * dy;
      const corners = [
        frame.camera.project(x - dx / 2, y - dy / 2, 0),
        frame.camera.project(x + dx / 2, y - dy / 2, 0),
        frame.camera.project(x + dx / 2, y + dy / 2, 0),
        frame.camera.project(x - dx / 2, y + dy / 2, 0),
      ];
      ctx.beginPath();
      ctx.moveTo(corners[0].sx, corners[0].sy);
      for (let c = 1; c < 4; c += 1) ctx.lineTo(corners[c].sx, corners[c].sy);
      ctx.closePath();
      ctx.fillStyle = 'rgba(236, 72, 153, 0.16)';
      ctx.fill();
      ctx.stroke();
      // Diagonal hatch clipped to the projected cell quad.
      ctx.save();
      ctx.clip();
      const xs = corners.map((c) => c.sx);
      const ys = corners.map((c) => c.sy);
      const minX = Math.min(...xs) - 2; const maxX = Math.max(...xs) + 2;
      const minY = Math.min(...ys) - 2; const maxY = Math.max(...ys) + 2;
      for (let d = minX - (maxY - minY); d < maxX + (maxY - minY); d += hatchGap) {
        ctx.beginPath();
        ctx.moveTo(d, maxY);
        ctx.lineTo(d + (maxY - minY), minY);
        ctx.stroke();
      }
      ctx.restore();
    }
  }
  ctx.restore();
}

/** Draw all enabled overlays onto a context whose canvas matches frame size. */
export function drawAnnotations(ctx, frame, field, params, options = {}) {
  if (options.scaleBar !== false && params.annotations !== false) drawScaleBar(ctx, frame);
  if (options.edgeFrame !== false && params.annotations !== false) drawEdgeRing(ctx, frame, field, params);
  if (options.nodataHatch !== false && params.annotations !== false && params.mode !== 'mask') {
    drawNodataHatch(ctx, frame, field);
  }
}

/** Render a frame's shade buffer plus annotations to PNG bytes (browser only). */
export async function annotatedFramePNGBytes(frame, field, params, options = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  const image = new ImageData(new Uint8ClampedArray(frame.shade.data), frame.width, frame.height);
  ctx.putImageData(image, 0, 0);
  drawAnnotations(ctx, frame, field, params, options);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

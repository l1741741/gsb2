// wave.js — pure timeline/coordinate logic and Canvas envelope drawing.
//
// No DOM access in the coordinate functions so they can be unit-tested with
// `node --test`.  All time coordinates are absolute frame numbers anchored at
// frame 0 of the WAV; cache levels share nested grids with the same origin,
// which is what keeps a fixed time position from jumping to a neighbouring
// region when the zoom crosses a level boundary.

export const MIN_VIEW_SPAN = 1;

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Map an absolute frame to a CSS-pixel x inside [0, width]. */
export function frameToX(frame, view, width) {
  const span = Math.max(1, view.end - view.start);
  return ((frame - view.start) / span) * width;
}

/** Map a CSS-pixel x to an absolute (fractional) frame. */
export function xToFrame(x, view, width) {
  const span = Math.max(1, view.end - view.start);
  return view.start + (clamp(x, 0, width) / width) * span;
}

/**
 * Zoom around a screen anchor.  The frame under ``anchorX`` stays at the same
 * screen position (within rounding).  ``factor > 1`` zooms in (span
 * shrinks); ``factor < 1`` zooms out.  The returned integer view is always
 * contained in [0, totalFrames].
 */
export function anchorZoom(view, factor, anchorX, width, totalFrames) {
  const span = Math.max(1, view.end - view.start);
  const anchorFrame = xToFrame(anchorX, view, width);
  let newSpan = Math.max(MIN_VIEW_SPAN, Math.round(span / factor));
  newSpan = Math.min(newSpan, totalFrames);

  let newStart = Math.round(anchorFrame - (clamp(anchorX, 0, width) / width) * newSpan);
  let newEnd = newStart + newSpan;

  if (newStart < 0) {
    newEnd -= newStart;
    newStart = 0;
  }
  if (newEnd > totalFrames) {
    newStart -= newEnd - totalFrames;
    newEnd = totalFrames;
  }
  if (newStart < 0) newStart = 0;
  return { start: newStart, end: newEnd };
}

/** Pan by a pixel delta (positive dx drags the content to the right, i.e.
 *  the window moves toward earlier frames). */
export function dragPan(view, dxPixels, width, totalFrames) {
  const span = Math.max(1, view.end - view.start);
  const deltaFrames = Math.round((dxPixels / width) * span);
  let start = view.start - deltaFrames;
  let end = view.end - deltaFrames;
  if (start < 0) {
    end -= start;
    start = 0;
  }
  if (end > totalFrames) {
    start -= end - totalFrames;
    end = totalFrames;
  }
  if (start < 0) start = 0;
  return { start, end };
}

/** Build a view for an arbitrary [startSec, endSec] interval. */
export function intervalView(startSec, endSec, sampleRate, totalFrames) {
  let start = Math.round(startSec * sampleRate);
  let end = Math.round(endSec * sampleRate);
  start = clamp(start, 0, totalFrames - 1);
  end = clamp(end, start + 1, totalFrames);
  return { start, end };
}

/** Zoom factor relative to the whole-file span (1 = full overview). */
export function factorForView(view, totalFrames) {
  return totalFrames / Math.max(1, view.end - view.start);
}

/** View whose span is totalFrames / factor, centered on the current center. */
export function zoomToFactor(view, factor, totalFrames) {
  const f = clamp(Number(factor) || 1, 1, totalFrames);
  const span = Math.max(1, Math.round(totalFrames / f));
  const center = (view.start + view.end) / 2;
  let start = Math.round(center - span / 2);
  let end = start + span;
  if (start < 0) {
    end -= start;
    start = 0;
  }
  if (end > totalFrames) {
    start -= end - totalFrames;
    end = totalFrames;
  }
  if (start < 0) start = 0;
  return { start, end };
}

/** mm:ss.mmm time label. */
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  const ss = Math.floor(s);
  const ms = Math.round((s - ss) * 1000);
  const msStr = String(ms).padStart(3, "0");
  return `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${msStr}`;
}

/** y coordinate of a normalized sample value in a lane. */
export function valueToY(value, laneTop, laneHeight) {
  const mid = laneTop + laneHeight / 2;
  const half = Math.max(1, laneHeight / 2 - 1);
  return mid - clamp(value, -1, 1) * half;
}

/**
 * Draw the min/max envelope as per-channel vertical peak segments.
 *
 * `env` is the API envelope (absolute frame points); `view` is the current
 * visible window (may differ slightly from the queried window while
 * dragging).  `layout = { width, height, topPadding, laneGap, colors }`.
 * Returns nothing; calls the 2D context API.
 */
export function drawWaveform(ctx, env, view, layout) {
  const { width, height, topPadding = 26, laneGap = 14, colors = ["#4fc3f7", "#ff8a65"] } = layout;
  const channels = env.channels;
  const plotTop = topPadding;
  const plotHeight = Math.max(10, height - topPadding - 8);
  const laneHeight = (plotHeight - laneGap * (channels - 1)) / channels;

  for (let c = 0; c < channels; c++) {
    const laneTop = plotTop + c * (laneHeight + laneGap);
    const mid = laneTop + laneHeight / 2;

    // center line
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.18)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(mid) + 0.5);
    ctx.lineTo(width, Math.round(mid) + 0.5);
    ctx.stroke();
    ctx.restore();

    // peak segments: one vertical min->max line per envelope point
    ctx.save();
    ctx.strokeStyle = colors[c % colors.length];
    ctx.lineWidth = 1;
    ctx.lineCap = "butt";
    ctx.beginPath();
    for (const p of env.points) {
      const x = frameToX((p.t0 + p.t1) / 2, view, width);
      if (x < -2 || x > width + 2) continue;
      const yHi = valueToY(p.max[c], laneTop, laneHeight); // max -> upper y
      const yLo = valueToY(p.min[c], laneTop, laneHeight); // min -> lower y
      ctx.moveTo(x, yHi);
      ctx.lineTo(x, yLo);
    }
    ctx.stroke();
    ctx.restore();

    // channel label
    ctx.save();
    ctx.fillStyle = colors[c % colors.length];
    ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(channels === 2 ? (c === 0 ? "L" : "R") : `CH${c + 1}`, 6, laneTop + 2);
    ctx.restore();
  }
}

/** Choose "nice" ruler tick seconds for the visible span. */
export function niceTickStep(spanSeconds, targetTicks = 10) {
  const raw = spanSeconds / targetTicks;
  const steps = [0.0001, 0.0002, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  for (const s of steps) {
    if (s >= raw) return s;
  }
  return steps[steps.length - 1];
}

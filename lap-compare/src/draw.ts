/**
 * Drawing helpers for the lap comparison page.
 *
 * Everything here takes a Canvas 2D context and prepared data. It has no DOM
 * event handling and no state of its own, so the same functions could be used
 * from a screenshot test. Colours are chosen so the two laps stay distinct for
 * the most common colour-vision deficiency (blue vs orange, plus dash vs solid
 * and a labelled legend).
 */

import type { MeasuredTrack } from './model.js';
import type { LapAnalysis } from './analysis.js';
import type { SampleStatus } from './matching.js';
import type { Camera } from './view.js';
import { worldToScreen } from './view.js';

export interface Palette {
  readonly background: string;
  readonly grid: string;
  readonly track: string;
  readonly trackOutline: string;
  readonly centre: string;
  readonly startLine: string;
  readonly sectorLine: string;
  readonly reference: string;
  readonly compare: string;
  readonly offTrack: string;
  readonly reacquired: string;
  readonly cursor: string;
  readonly text: string;
  readonly muted: string;
}

export const DARK_PALETTE: Palette = {
  background: '#0e1720',
  grid: '#1b2a36',
  track: '#20323f',
  trackOutline: '#2c4657',
  centre: '#5f8093',
  startLine: '#f0d264',
  sectorLine: '#9fc4d8',
  reference: '#4ea8ff',
  compare: '#ff9d45',
  offTrack: '#d85f6a',
  reacquired: '#c77dff',
  cursor: '#f5f7fa',
  text: '#ecf3f8',
  muted: '#93a7b5',
};

export type ViewMode = 'time' | 'progress';

/** Ready-to-draw progress polyline for one lap. */
export interface LapPolyline {
  /** Screen points in test order, one per sample that has progress. */
  readonly points: readonly { x: number; y: number }[];
  readonly status: readonly SampleStatus[];
}

export function lapPolyline(track: MeasuredTrack, lap: LapAnalysis, camera: Camera): LapPolyline {
  const points: { x: number; y: number }[] = [];
  const status: SampleStatus[] = [];
  for (const sample of lap.samples) {
    if (sample.s === null) {
      // Keep the index alignment: repeat the previous screen point so the
      // polyline stays where the car was last seen.
      const previous = points[points.length - 1] ?? worldToScreen(camera, { x: 0, y: 0 });
      points.push(previous);
      status.push(sample.status);
      continue;
    }
    const centre = trackPointAt(track, sample.s);
    points.push(worldToScreen(camera, centre));
    status.push(sample.status);
  }
  return { points, status };
}

/** Interpolated centre-line point for a wrapped progress value. */
export function trackPointAt(track: MeasuredTrack, s: number): { x: number; y: number } {
  const total = track.totalLength;
  const target = ((s % total) + total) % total;
  const points = track.points;
  let low = 0;
  let high = points.length - 1;
  let index = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (points[mid]!.s <= target) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const a = points[index]!;
  const b = points[(index + 1) % points.length]!;
  const span = index === points.length - 1 ? total - a.s : b.s - a.s;
  const ratio = span > 0 ? Math.max(0, Math.min(1, (target - a.s) / span)) : 0;
  return { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio };
}

export function clearCanvas(context: CanvasRenderingContext2D, width: number, height: number, palette: Palette): void {
  context.save();
  context.fillStyle = palette.background;
  context.fillRect(0, 0, width, height);
  context.strokeStyle = palette.grid;
  context.lineWidth = 1;
  const step = 50;
  for (let x = 0; x < width; x += step) {
    context.beginPath();
    context.moveTo(x + 0.5, 0);
    context.lineTo(x + 0.5, height);
    context.stroke();
  }
  for (let y = 0; y < height; y += step) {
    context.beginPath();
    context.moveTo(0, y + 0.5);
    context.lineTo(width, y + 0.5);
    context.stroke();
  }
  context.restore();
}

function screenPoint(camera: Camera, point: { x: number; y: number }): { x: number; y: number } {
  return worldToScreen(camera, point);
}

/** Track corridor, centre line, start line and sector gates. */
export function drawTrack(
  context: CanvasRenderingContext2D,
  track: MeasuredTrack,
  camera: Camera,
  palette: Palette,
  options: { showCentreLine: boolean; highlightProgress: number | null },
): void {
  context.save();

  // Corridor: the full set of resampled points as one closed path.
  context.beginPath();
  for (const [index, point] of track.points.entries()) {
    const screen = screenPoint(camera, point);
    if (index === 0) context.moveTo(screen.x, screen.y);
    else context.lineTo(screen.x, screen.y);
  }
  const first = screenPoint(camera, track.points[0]!);
  context.lineTo(first.x, first.y);
  context.strokeStyle = palette.trackOutline;
  context.lineWidth = Math.max(8, track.locateDistance * 2 * camera.scale);
  context.lineJoin = 'round';
  context.stroke();
  context.strokeStyle = palette.track;
  context.lineWidth = Math.max(6, track.locateDistance * 2 * camera.scale - 2);
  context.stroke();

  if (options.showCentreLine) {
    context.beginPath();
    for (const [index, point] of track.points.entries()) {
      if (index % 6 !== 0) continue;
      const screen = screenPoint(camera, point);
      if (index === 0) context.moveTo(screen.x, screen.y);
      else context.lineTo(screen.x, screen.y);
    }
    context.strokeStyle = palette.centre;
    context.lineWidth = 1;
    context.setLineDash([2, 4]);
    context.stroke();
    context.setLineDash([]);
  }

  drawGate(context, camera, track.startFinish, palette.startLine, 3, `${track.startFinish.id} 起终线`);
  track.sectors.forEach((gate, index) => {
    const label = `${gate.id}`;
    drawGate(context, camera, gate, palette.sectorLine, 2, label);
    drawGateLabel(context, camera, gate, palette, `${index + 1} · ${gate.id}`, palette.sectorLine);
  });
  drawGateLabel(context, camera, track.startFinish, palette, '起终线', palette.startLine);

  if (options.highlightProgress !== null) {
    const point = trackPointAt(track, options.highlightProgress);
    const screen = screenPoint(camera, point);
    context.beginPath();
    context.arc(screen.x, screen.y, 5, 0, Math.PI * 2);
    context.fillStyle = palette.cursor;
    context.fill();
  }

  context.restore();
}

interface Gate {
  readonly from: { x: number; y: number };
  readonly to: { x: number; y: number };
}

function drawGate(
  context: CanvasRenderingContext2D,
  camera: Camera,
  gate: Gate,
  colour: string,
  width: number,
  label: string,
): void {
  const from = screenPoint(camera, gate.from);
  const to = screenPoint(camera, gate.to);
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  context.strokeStyle = colour;
  context.lineWidth = width;
  context.stroke();
  void label;
}

function drawGateLabel(
  context: CanvasRenderingContext2D,
  camera: Camera,
  gate: Gate,
  palette: Palette,
  text: string,
  colour: string,
): void {
  const mid = screenPoint(camera, { x: (gate.from.x + gate.to.x) / 2, y: (gate.from.y + gate.to.y) / 2 });
  context.save();
  context.font = '11px ui-sans-serif, system-ui, sans-serif';
  context.fillStyle = colour;
  context.strokeStyle = palette.background;
  context.lineWidth = 3;
  context.strokeText(text, mid.x + 7, mid.y - 6);
  context.fillText(text, mid.x + 7, mid.y - 6);
  context.restore();
}

/** Draw a lap's progress trail, with off-track and reacquired segments marked. */
export function drawLapTrail(
  context: CanvasRenderingContext2D,
  track: MeasuredTrack,
  lap: LapAnalysis,
  camera: Camera,
  palette: Palette,
  options: {
    colour: string;
    dashed: boolean;
    /** Max samples to keep for performance; larger laps are decimated. */
    decimation: number;
    showOffTrack: boolean;
  },
): void {
  const polyline = lapPolyline(track, lap, camera);
  context.save();
  context.lineWidth = 2;
  context.strokeStyle = options.colour;
  if (options.dashed) {
    context.setLineDash([6, 4]);
  } else {
    context.setLineDash([]);
  }

  // Split the trail into runs of consecutive matched samples so an off-track
  // excursion does not get a solid painted line through the pit lane.
  const stride = Math.max(1, Math.floor(polyline.points.length / options.decimation));
  let runStart = 0;
  const runs: { start: number; end: number }[] = [];
  for (let i = 0; i < polyline.points.length; i += 1) {
    const broken = polyline.status[i] !== 'matched';
    if (!broken) continue;
    if (i - 1 >= runStart) runs.push({ start: runStart, end: i - 1 });
    runStart = i + 1;
  }
  if (polyline.points.length - 1 >= runStart) runs.push({ start: runStart, end: polyline.points.length - 1 });

  for (const run of runs) {
    if (run.end - run.start < 1) continue;
    context.beginPath();
    for (let i = run.start; i <= run.end; i += stride) {
      const point = polyline.points[i]!;
      if (i === run.start) context.moveTo(point.x, point.y);
      else context.lineTo(point.x, point.y);
    }
    const endPoint = polyline.points[run.end]!;
    context.lineTo(endPoint.x, endPoint.y);
    context.stroke();
  }

  if (options.showOffTrack) {
    // Mark each off-track sample as a small hollow dot so pit-lane excursions
    // and recorded glitches are visible without inventing a path.
    context.setLineDash([]);
    for (let i = 0; i < polyline.points.length; i += 1) {
      const status = polyline.status[i]!;
      if (status === 'matched') continue;
      const point = polyline.points[i]!;
      context.beginPath();
      context.arc(point.x, point.y, 2.5, 0, Math.PI * 2);
      context.strokeStyle = status === 'reacquired' ? palette.reacquired : palette.offTrack;
      context.lineWidth = 1;
      context.stroke();
    }
  }

  context.restore();
}

/** Draw the raw (unsnapped) car positions, so a pit lane stays visible. */
export function drawRawPositions(
  context: CanvasRenderingContext2D,
  lap: LapAnalysis,
  camera: Camera,
  palette: Palette,
  options: { colour: string; radius: number; alpha: number },
): void {
  context.save();
  context.globalAlpha = options.alpha;
  for (const sample of lap.samples) {
    if (sample.status === 'matched' && sample.distance !== null && sample.distance < 1) continue;
    const screen = screenPoint(camera, { x: sample.x, y: sample.y });
    context.beginPath();
    context.arc(screen.x, screen.y, options.radius, 0, Math.PI * 2);
    context.fillStyle = sample.status === 'reacquired' ? palette.reacquired : options.colour;
    context.fill();
  }
  context.restore();
}

/** One car marker, with a short heading tick when the next sample is available. */
export function drawCarMarker(
  context: CanvasRenderingContext2D,
  camera: Camera,
  position: { x: number; y: number },
  colour: string,
  label: string,
  palette: Palette,
): void {
  const screen = screenPoint(camera, position);
  context.save();
  context.beginPath();
  context.arc(screen.x, screen.y, 7, 0, Math.PI * 2);
  context.fillStyle = colour;
  context.fill();
  context.strokeStyle = palette.background;
  context.lineWidth = 2;
  context.stroke();
  context.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
  context.fillStyle = palette.background;
  context.fillText(label, screen.x + 10, screen.y - 9);
  context.restore();
}

/** Dashed radius line at the hovered progress, matching the compare slider. */
export function drawProgressCursor(
  context: CanvasRenderingContext2D,
  track: MeasuredTrack,
  camera: Camera,
  palette: Palette,
  progress: number,
): void {
  const point = trackPointAt(track, progress);
  const screen = screenPoint(camera, point);
  context.save();
  context.beginPath();
  context.arc(screen.x, screen.y, Math.max(4, 6), 0, Math.PI * 2);
  context.strokeStyle = palette.cursor;
  context.lineWidth = 2;
  context.stroke();
  context.restore();
}

/** Compact scale bar with a readable 1-2-5 length. */
export function drawScaleBar(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  unit: string,
  palette: Palette,
  bar: { world: number; pixels: number },
): void {
  const x = 20;
  const y = height - 24;
  context.save();
  context.strokeStyle = palette.muted;
  context.fillStyle = palette.muted;
  context.lineWidth = 2;
  context.beginPath();
  context.moveTo(x, y);
  context.lineTo(x + bar.pixels, y);
  context.moveTo(x, y - 4);
  context.lineTo(x, y + 4);
  context.moveTo(x + bar.pixels, y - 4);
  context.lineTo(x + bar.pixels, y + 4);
  context.stroke();
  context.font = '11px ui-sans-serif, system-ui, sans-serif';
  context.fillText(`${formatNumber(bar.world)} ${unit}`, x, y - 8);
  context.fillText(`视窗 ${formatNumber(width)} × ${formatNumber(height)} px`, 20, 20);
  context.restore();
}

function formatNumber(value: number): string {
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
  if (Math.abs(value) >= 10) return value.toFixed(0);
  return value.toFixed(1);
}

/** Legend at the top right, naming each lap and its validity. */
export function drawLegend(
  context: CanvasRenderingContext2D,
  width: number,
  entries: readonly { label: string; colour: string; dashed: boolean; status: string }[],
  palette: Palette,
): void {
  const boxWidth = 236;
  const x = width - boxWidth - 16;
  const y = 16;
  const lineHeight = 20;
  const height = 14 + entries.length * lineHeight;
  context.save();
  context.fillStyle = 'rgba(10, 20, 28, 0.88)';
  context.strokeStyle = palette.grid;
  context.lineWidth = 1;
  context.beginPath();
  context.roundRect(x, y, boxWidth, height, 8);
  context.fill();
  context.stroke();
  context.font = '11px ui-sans-serif, system-ui, sans-serif';
  entries.forEach((entry, index) => {
    const rowY = y + 18 + index * lineHeight;
    context.strokeStyle = entry.colour;
    context.lineWidth = 2;
    context.setLineDash(entry.dashed ? [5, 3] : []);
    context.beginPath();
    context.moveTo(x + 12, rowY - 4);
    context.lineTo(x + 42, rowY - 4);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = palette.text;
    context.fillText(entry.label, x + 50, rowY);
    context.fillStyle = palette.muted;
    context.fillText(entry.status, x + 50, rowY + 11);
  });
  context.restore();
}

/** Progress strip: a horizontal mini-map of the lap with sector ticks. */
export function drawProgressStrip(
  context: CanvasRenderingContext2D,
  track: MeasuredTrack,
  x: number,
  y: number,
  width: number,
  palette: Palette,
  markers: readonly { progress: number; colour: string; label: string }[],
  cursor: number | null,
): void {
  context.save();
  context.fillStyle = '#0a131b';
  context.strokeStyle = palette.grid;
  context.lineWidth = 1;
  context.beginPath();
  context.roundRect(x, y, width, 14, 7);
  context.fill();
  context.stroke();

  for (const gate of track.sectors) {
    const tickX = x + (gate.progress / track.totalLength) * width;
    context.beginPath();
    context.moveTo(tickX, y + 1);
    context.lineTo(tickX, y + 13);
    context.strokeStyle = palette.sectorLine;
    context.lineWidth = 1;
    context.stroke();
  }

  for (const marker of markers) {
    const markerX = x + (marker.progress / track.totalLength) * width;
    context.beginPath();
    context.arc(markerX, y + 7, 4, 0, Math.PI * 2);
    context.fillStyle = marker.colour;
    context.fill();
    context.strokeStyle = palette.background;
    context.lineWidth = 1;
    context.stroke();
    void marker.label;
  }

  if (cursor !== null) {
    const cursorX = x + (Math.max(0, Math.min(track.totalLength, cursor)) / track.totalLength) * width;
    context.beginPath();
    context.moveTo(cursorX, y - 3);
    context.lineTo(cursorX, y + 17);
    context.strokeStyle = palette.cursor;
    context.lineWidth = 2;
    context.stroke();
  }
  context.restore();
}

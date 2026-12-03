// Canvas 2D renderer for particle snapshots.
//
// renderScene() is a pure-ish drawing function: it takes a Canvas 2D context,
// the normalized config and a collectStates() snapshot and draws the same
// scene for the on-screen canvas and the offscreen PNG export. It never reads
// the clock or mutates the simulation.

import { emitterAt } from './path.js';

const FONT_MONO = '600 14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const FONT_UI = '12px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';

function drawGrid(ctx, width, height) {
  const step = 40;
  ctx.save();
  ctx.strokeStyle = 'rgba(126, 174, 224, 0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = step; x < width; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
  }
  for (let y = step; y < height; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.stroke();

  // Stronger major lines every 200px.
  ctx.strokeStyle = 'rgba(126, 174, 224, 0.14)';
  ctx.beginPath();
  for (let x = 200; x < width; x += 200) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
  }
  for (let y = 200; y < height; y += 200) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

function drawPathArrow(ctx, x, y, angle, size, color) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(size, 0);
  ctx.lineTo(-size * 0.7, -size * 0.62);
  ctx.lineTo(-size * 0.35, 0);
  ctx.lineTo(-size * 0.7, size * 0.62);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawPaths(ctx, config, editPath) {
  for (const path of config.paths) {
    const points = path.points;

    // Polyline.
    ctx.save();
    ctx.strokeStyle = editPath ? 'rgba(157, 205, 255, 0.75)' : 'rgba(157, 205, 255, 0.38)';
    ctx.lineWidth = editPath ? 2.5 : 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(point.x, point.y);
      else ctx.lineTo(point.x, point.y);
    });
    ctx.stroke();
    ctx.restore();

    // Heading arrows at segment midpoints (show rotation along the path).
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i];
      const b = points[i + 1];
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const heading = a.angle ?? Math.atan2(b.y - a.y, b.x - a.x);
      drawPathArrow(ctx, mx, my, heading, editPath ? 9 : 7, 'rgba(157, 205, 255, 0.6)');
    }

    // Keyframes / drag handles.
    points.forEach((point, index) => {
      ctx.save();
      ctx.beginPath();
      ctx.arc(point.x, point.y, editPath ? 7 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = editPath ? '#dcecff' : '#9cc8ff';
      ctx.fill();
      ctx.lineWidth = editPath ? 2.5 : 1.5;
      ctx.strokeStyle = '#0a1320';
      ctx.stroke();
      if (editPath) {
        ctx.fillStyle = '#0a1320';
        ctx.font = '700 10px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(index + 1), point.x, point.y + 0.5);
      }
      ctx.restore();
    });
  }
}

function drawEmitterMarker(ctx, emitter, config, time, stackIndex) {
  const path = config.paths.find((candidate) => candidate.id === emitter.pathId) ?? config.paths[0];
  const transform = emitterAt(path, time);
  const accent = emitter.colorCurve?.[0]?.color ?? '#9ecbff';

  ctx.save();
  ctx.translate(transform.x, transform.y);

  // Colored ring so multiple emitters sharing an origin stay distinguishable.
  ctx.beginPath();
  ctx.arc(0, 0, 14 + stackIndex * 7, 0, Math.PI * 2);
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Nozzle triangle pointing along the current emitter heading (rotation visible).
  ctx.rotate(transform.angle);
  ctx.beginPath();
  ctx.moveTo(15, 0);
  ctx.lineTo(-11, -9);
  ctx.lineTo(-6, 0);
  ctx.lineTo(-11, 9);
  ctx.closePath();
  ctx.fillStyle = '#f2f7ff';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#0a121d';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.restore();

  // Label, stacked for co-located emitters.
  const label = `${emitter.name} · ${emitter.space === 'local' ? '局部' : '世界'}`;
  ctx.save();
  ctx.font = FONT_UI;
  const metrics = ctx.measureText(label);
  const labelX = transform.x + 18;
  const labelY = transform.y - 22 - stackIndex * 18;
  ctx.fillStyle = 'rgba(6, 12, 22, 0.72)';
  const boxW = metrics.width + 12;
  ctx.fillRect(labelX - 6, labelY - 11, boxW, 18);
  ctx.fillStyle = accent;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, labelX, labelY - 1);
  ctx.restore();
}

function drawParticles(ctx, collection) {
  for (const group of collection.groups) {
    if (group.states.length === 0) continue;
    ctx.save();
    ctx.globalCompositeOperation = group.blend === 'lighter' ? 'lighter' : 'source-over';
    ctx.lineCap = 'round';

    for (const state of group.states) {
      const { r, g, b, alpha } = state;
      const fill = `rgba(${r},${g},${b},${alpha})`;

      // Motion streak from the position `trail` seconds earlier.
      if (state.tailX !== state.x || state.tailY !== state.y) {
        ctx.strokeStyle = `rgba(${r},${g},${b},${alpha * 0.4})`;
        ctx.lineWidth = Math.max(0.6, state.radius * 0.9);
        ctx.beginPath();
        ctx.moveTo(state.tailX, state.tailY);
        ctx.lineTo(state.x, state.y);
        ctx.stroke();
      }

      ctx.fillStyle = fill;
      ctx.strokeStyle = fill;
      if (state.shape === 'square') {
        const size = state.radius * 2;
        ctx.fillRect(state.x - state.radius, state.y - state.radius, size, size);
      } else if (state.shape === 'ring') {
        ctx.lineWidth = Math.max(1, state.radius * 0.35);
        ctx.beginPath();
        ctx.arc(state.x, state.y, state.radius, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(state.x, state.y, Math.max(0.4, state.radius), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }
}

function drawLegend(ctx, config, collection) {
  const countByEmitter = new Map(collection.groups.map((group) => [group.emitterId, group.states.length]));
  const rows = config.emitters.filter((emitter) => emitter.enabled !== false);
  if (rows.length === 0) return;

  ctx.save();
  ctx.font = FONT_UI;
  ctx.textBaseline = 'middle';
  const startY = config.scene.height - 18 - rows.length * 22;
  rows.forEach((emitter, index) => {
    const y = startY + index * 22;
    const color = emitter.colorCurve?.[0]?.color ?? '#9ecbff';
    ctx.beginPath();
    ctx.arc(26, y, 5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    const text = `${emitter.name}  ${countByEmitter.get(emitter.id) ?? 0} 个`;
    ctx.fillStyle = 'rgba(226, 236, 246, 0.88)';
    ctx.fillText(text, 38, y + 0.5);
  });
  ctx.restore();
}

function drawHud(ctx, collection, time) {
  const lines = [
    `t = ${time.toFixed(3)} s`,
    `particles = ${collection.count}`,
    `fingerprint = ${collection.fingerprint}`,
  ];
  ctx.save();
  ctx.font = FONT_MONO;
  let maxWidth = 0;
  for (const line of lines) maxWidth = Math.max(maxWidth, ctx.measureText(line).width);
  const boxWidth = maxWidth + 24;
  const boxHeight = lines.length * 19 + 14;
  ctx.fillStyle = 'rgba(4, 10, 18, 0.58)';
  ctx.fillRect(12, 12, boxWidth, boxHeight);
  ctx.strokeStyle = 'rgba(157, 205, 255, 0.18)';
  ctx.lineWidth = 1;
  ctx.strokeRect(12.5, 12.5, boxWidth - 1, boxHeight - 1);
  ctx.fillStyle = 'rgba(224, 238, 252, 0.95)';
  ctx.textBaseline = 'top';
  lines.forEach((line, index) => {
    ctx.fillText(line, 24, 20 + index * 19);
  });
  ctx.restore();
}

// Main entry. `view` may contain:
//   config     normalized scene config
//   collection collectStates(compiled, time)
//   time       evaluation time (seconds)
//   editPath   draw enlarged draggable keyframe handles
//   hud        draw the time/count/fingerprint overlay (default true)
//   legend     draw the emitter legend with live counts (default true)
export function renderScene(ctx, view) {
  const {
    config,
    collection,
    time = collection?.time ?? 0,
    editPath = false,
    hud = true,
    legend = true,
  } = view ?? {};

  if (!ctx || typeof ctx.fillRect !== 'function') {
    throw new TypeError('renderScene: a Canvas 2D context is required');
  }
  if (!config || !collection) {
    throw new TypeError('renderScene: config and collection are required');
  }

  const width = config.scene.width;
  const height = config.scene.height;

  ctx.save();
  try {
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = config.scene.background ?? '#0a1320';
    ctx.fillRect(0, 0, width, height);

    if (config.scene.grid !== false) drawGrid(ctx, width, height);

    drawPaths(ctx, config, editPath);

    let markerIndex = 0;
    for (const emitter of config.emitters) {
      if (emitter.enabled === false) continue;
      drawEmitterMarker(ctx, emitter, config, time, markerIndex);
      markerIndex += 1;
    }

    drawParticles(ctx, collection);

    if (legend) drawLegend(ctx, config, collection);
    if (hud) drawHud(ctx, collection, time);
  } finally {
    ctx.restore();
  }
}

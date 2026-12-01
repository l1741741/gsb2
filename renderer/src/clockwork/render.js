// Canvas drawing for the clockwork plate. Rendering is purely visual: every
// number shown comes from the exact game snapshot, and the smooth motion of
// gears uses floats only for animation easing. Replay and win checks never
// read these floats.

import { equidistant } from './rational.js';

const COLORS = {
  plateEdge: '#30495c',
  grid: 'rgba(120, 170, 200, 0.06)',
  text: '#dce9f2',
  dim: '#7d94a5',
  brass: '#d9a441',
  brassBright: '#f0c874',
  steel: '#9eb7c9',
  idle: '#41525f',
  locked: '#e05d5d',
  driven: '#63d6a0',
  socket: 'rgba(150, 190, 215, 0.32)',
  meshOn: 'rgba(232, 185, 92, 0.55)',
  meshOff: 'rgba(112, 144, 166, 0.28)',
  meshBad: 'rgba(224, 93, 93, 0.75)',
  dialOn: '#63d6a0',
  dialIdle: '#4b6170',
  dialLocked: '#e05d5d',
  hand: '#f4d9a0',
};

const GEAR_TINTS = ['#c9a05b', '#9bb9c9', '#b6a26b', '#8fb7a7', '#c58d6a', '#a7a0c8'];

function gearTint(teeth) {
  return GEAR_TINTS[teeth % GEAR_TINTS.length];
}

function roundRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + width, y, x + width, y + height, radius);
  context.arcTo(x + width, y + height, x, y + height, radius);
  context.arcTo(x, y + height, x, y, radius);
  context.arcTo(x, y, x + width, y, radius);
  context.closePath();
}

function drawGear(context, { x, y, radius, teeth, rotation, tint, state }) {
  const outer = Math.max(8, Math.round(teeth / 2));
  const inner = radius * 0.78;
  context.save();
  context.translate(x, y);
  context.rotate(rotation);
  context.beginPath();
  for (let index = 0; index < outer * 2; index += 1) {
    const angle = (index * Math.PI) / outer;
    const r = index % 2 === 0 ? radius : inner;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (index === 0) context.moveTo(px, py);
    else context.lineTo(px, py);
  }
  context.closePath();
  const gradient = context.createRadialGradient(0, 0, radius * 0.2, 0, 0, radius);
  if (state === 'locked') {
    gradient.addColorStop(0, '#6a3a3a');
    gradient.addColorStop(1, '#3a2323');
  } else if (state === 'idle') {
    gradient.addColorStop(0, '#3a4b57');
    gradient.addColorStop(1, '#26343e');
  } else {
    gradient.addColorStop(0, tint);
    gradient.addColorStop(1, '#5c4a28');
  }
  context.fillStyle = gradient;
  context.fill();
  context.strokeStyle = state === 'locked' ? COLORS.locked : state === 'idle' ? COLORS.idle : '#20180c';
  context.lineWidth = 2;
  context.stroke();

  context.beginPath();
  context.arc(0, 0, radius * 0.3, 0, Math.PI * 2);
  context.fillStyle = '#1b2630';
  context.fill();
  context.strokeStyle = state === 'locked' ? COLORS.locked : COLORS.brass;
  context.lineWidth = 1.5;
  context.stroke();

  context.beginPath();
  context.moveTo(0, 0);
  context.lineTo(radius * 0.72, 0);
  context.strokeStyle = 'rgba(20, 28, 34, 0.55)';
  context.lineWidth = 2;
  context.stroke();
  context.restore();
}

function drawSocket(context, { x, y, radius, highlighted }) {
  context.save();
  context.setLineDash([4, 4]);
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.strokeStyle = highlighted ? COLORS.brassBright : COLORS.socket;
  context.lineWidth = highlighted ? 2.5 : 1.5;
  context.stroke();
  context.setLineDash([]);
  context.beginPath();
  context.arc(x, y, 4, 0, Math.PI * 2);
  context.fillStyle = COLORS.socket;
  context.fill();
  context.restore();
}

function dialColor(status, onTarget) {
  if (onTarget) return COLORS.dialOn;
  if (status === 'locked') return COLORS.dialLocked;
  if (status === 'idle') return COLORS.dialIdle;
  return COLORS.brass;
}

function drawDial(context, { x, y, dial, reading, status, onTarget, radius }) {
  const color = dialColor(status, onTarget);
  context.save();
  context.translate(x, y);

  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.fillStyle = 'rgba(14, 24, 33, 0.9)';
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = onTarget ? 3.5 : 2;
  context.stroke();

  const angles = equidistant(dial.period);
  for (let tick = 0; tick < dial.period; tick += 1) {
    const angle = angles[tick];
    const isTarget = tick === dial.target;
    const inner = radius - (isTarget ? 18 : 10);
    context.beginPath();
    context.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
    context.lineTo(Math.cos(angle) * (radius - 3), Math.sin(angle) * (radius - 3));
    context.strokeStyle = isTarget ? COLORS.dialOn : 'rgba(190, 214, 228, 0.5)';
    context.lineWidth = isTarget ? 4 : 1.4;
    context.stroke();
  }

  if (reading !== null && status === 'driven') {
    const fraction = (Number(reading.n) / Number(reading.d)) / dial.period;
    const angle = -Math.PI / 2 + fraction * Math.PI * 2;
    context.beginPath();
    context.moveTo(0, 0);
    context.lineTo(Math.cos(angle) * (radius - 14), Math.sin(angle) * (radius - 14));
    context.strokeStyle = onTarget ? COLORS.dialOn : COLORS.hand;
    context.lineWidth = 3;
    context.lineCap = 'round';
    context.stroke();
    context.beginPath();
    context.arc(Math.cos(angle) * (radius - 14), Math.sin(angle) * (radius - 14), 4, 0, Math.PI * 2);
    context.fillStyle = onTarget ? COLORS.dialOn : COLORS.hand;
    context.fill();
    context.lineCap = 'butt';
  } else {
    context.beginPath();
    context.moveTo(-10, -10);
    context.lineTo(10, 10);
    context.moveTo(10, -10);
    context.lineTo(-10, 10);
    context.strokeStyle = status === 'locked' ? COLORS.locked : COLORS.dialIdle;
    context.lineWidth = 3;
    context.stroke();
  }

  context.beginPath();
  context.arc(0, 0, 5, 0, Math.PI * 2);
  context.fillStyle = '#101a22';
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = 1.5;
  context.stroke();
  context.restore();
}

function drawCrank(context, { x, y, rotation, status }) {
  const locked = status === 'locked';
  context.save();
  context.translate(x, y);
  context.rotate(rotation);
  context.beginPath();
  context.moveTo(0, 0);
  context.lineTo(48, 0);
  context.strokeStyle = locked ? COLORS.locked : COLORS.steel;
  context.lineWidth = 6;
  context.lineCap = 'round';
  context.stroke();
  context.beginPath();
  context.arc(48, 0, 8, 0, Math.PI * 2);
  context.fillStyle = locked ? '#7a3b3b' : COLORS.brassBright;
  context.fill();
  context.strokeStyle = '#2a2113';
  context.lineWidth = 2;
  context.stroke();
  context.lineCap = 'butt';
  context.restore();
}

function drawDirectionArc(context, { x, y, radius, direction, status }) {
  if (status !== 'driven' || direction === 0) return;
  const start = -Math.PI * 0.75;
  const end = -Math.PI * 0.15;
  context.save();
  context.beginPath();
  context.arc(x, y, radius + 10, start, end, direction < 0);
  context.strokeStyle = COLORS.driven;
  context.lineWidth = 1.8;
  context.stroke();
  const endAngle = direction < 0 ? start : end;
  const sign = direction < 0 ? -1 : 1;
  const tangent = endAngle + sign * Math.PI / 2;
  const ax = x + Math.cos(endAngle) * (radius + 10);
  const ay = y + Math.sin(endAngle) * (radius + 10);
  context.beginPath();
  context.moveTo(ax, ay);
  context.lineTo(ax - Math.cos(tangent) * 7 + Math.cos(endAngle) * 4, ay - Math.sin(tangent) * 7 + Math.sin(endAngle) * 4);
  context.lineTo(ax - Math.cos(tangent) * 7 - Math.cos(endAngle) * 4, ay - Math.sin(tangent) * 7 - Math.sin(endAngle) * 4);
  context.closePath();
  context.fillStyle = COLORS.driven;
  context.fill();
  context.restore();
}

function label(context, text, x, y, { color = COLORS.text, size = 12, align = 'center', weight = '500' } = {}) {
  context.save();
  context.font = `${weight} ${size}px ui-sans-serif, system-ui, sans-serif`;
  context.fillStyle = color;
  context.textAlign = align;
  context.textBaseline = 'middle';
  context.fillText(text, x, y);
  context.restore();
}

function mountsForLevel(level) {
  const byShaft = new Map();
  for (const mount of level.mounts) {
    if (!byShaft.has(mount.shaft)) byShaft.set(mount.shaft, []);
    byShaft.get(mount.shaft).push(mount);
  }
  return byShaft;
}

export function mountPositions(level) {
  const byShaft = mountsForLevel(level);
  const positions = new Map();
  for (const shaft of level.shafts) {
    const mounts = byShaft.get(shaft.id) ?? [];
    mounts.forEach((mount, index) => {
      // Two coaxial mounts sit side by side so their cogs do not overlap.
      const spread = mounts.length === 2 ? 46 : 0;
      const offset = mounts.length === 2 ? (index === 0 ? -spread : spread) : 0;
      positions.set(mount.id, {
        x: shaft.x + offset,
        y: shaft.y,
        shaftId: shaft.id,
      });
    });
  }
  return positions;
}

export function dialPosition(shaft, dial) {
  const offset = dial.dialOffset ?? { x: 0, y: -122 };
  return { x: shaft.x + offset.x, y: shaft.y + offset.y };
}

export function drawPlate(context, {
  level,
  snapshot,
  visualCrank = 0,
  selectedCogId = null,
  hoverMountId = null,
  width = 960,
  height = 640,
}) {
  const positions = mountPositions(level);
  const shafts = snapshot.shafts;
  const solution = snapshot.solution;
  const mountById = new Map(level.mounts.map((mount) => [mount.id, mount]));
  const placementByMount = snapshot.placements;
  const cogById = new Map(level.cogs.map((cog) => [cog.id, cog]));

  context.clearRect(0, 0, width, height);
  const background = context.createLinearGradient(0, 0, 0, height);
  background.addColorStop(0, '#0d1721');
  background.addColorStop(1, '#0a121a');
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  context.save();
  context.strokeStyle = COLORS.grid;
  context.lineWidth = 1;
  for (let x = 40; x < width; x += 40) {
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }
  for (let y = 40; y < height; y += 40) {
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }
  context.restore();

  context.save();
  roundRect(context, 16, 16, width - 32, height - 32, 14);
  context.strokeStyle = COLORS.plateEdge;
  context.lineWidth = 2;
  context.stroke();
  context.restore();

  // Mesh links first, so gears sit on top.
  const conflictMeshes = new Set();
  for (const jam of snapshot.jam) {
    for (const conflict of jam.conflicts) conflictMeshes.add(conflict.meshId);
    if (jam.cycle) for (const meshId of jam.cycle.meshIds) conflictMeshes.add(meshId);
  }
  for (const mesh of level.meshes) {
    const a = positions.get(mesh.a);
    const b = positions.get(mesh.b);
    if (!a || !b) continue;
    const aMounted = placementByMount.has(mesh.a) || mountById.get(mesh.a)?.fixedTeeth !== undefined;
    const bMounted = placementByMount.has(mesh.b) || mountById.get(mesh.b)?.fixedTeeth !== undefined;
    const engaged = aMounted && bMounted;
    const bad = conflictMeshes.has(mesh.id);
    context.save();
    context.beginPath();
    context.moveTo(a.x, a.y);
    context.lineTo(b.x, b.y);
    if (bad) {
      context.strokeStyle = COLORS.meshBad;
      context.lineWidth = 4;
      context.setLineDash([]);
    } else if (engaged) {
      context.strokeStyle = COLORS.meshOn;
      context.lineWidth = 3;
      context.setLineDash([]);
    } else {
      context.strokeStyle = COLORS.meshOff;
      context.lineWidth = 1.5;
      context.setLineDash([6, 6]);
    }
    context.stroke();
    context.setLineDash([]);
    if (engaged) {
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      // Mark the mesh and print its exact tooth ratio so the player can read
      // the transmission directly off the plate.
      const teethA = mountById.get(mesh.a)?.fixedTeeth
        ?? (placementByMount.has(mesh.a) ? cogById.get(placementByMount.get(mesh.a))?.teeth : null);
      const teethB = mountById.get(mesh.b)?.fixedTeeth
        ?? (placementByMount.has(mesh.b) ? cogById.get(placementByMount.get(mesh.b))?.teeth : null);
      context.beginPath();
      context.arc(midX, midY, 4, 0, Math.PI * 2);
      context.fillStyle = bad ? COLORS.locked : COLORS.brass;
      context.fill();
      if (teethA && teethB) {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const lx = midX + Math.cos(angle) * 0 - Math.sin(angle) * 12;
        const ly = midY - Math.cos(angle) * 12 - 0;
        label(context, `${teethA}:${teethB}`, lx, ly - 8, {
          color: bad ? COLORS.locked : COLORS.brassBright,
          size: 10,
          weight: '600',
        });
      }
    }
    context.restore();
  }

  const rotationFor = (shaftId) => {
    const shaft = shafts.get(shaftId);
    // A disconnected or jammed component must not appear to move: only a
    // driven shaft is drawn turning.
    if (!shaft || shaft.status !== 'driven' || !shaft.relativeOmega) return 0;
    return visualCrank * Number(shaft.relativeOmega.n) / Number(shaft.relativeOmega.d);
  };

  // Dials float above the shaft they belong to, with a thin stem.
  for (const dial of level.dials) {
    const shaft = level.shafts.find((item) => item.id === dial.shaft);
    const status = shafts.get(dial.shaft);
    const dialState = snapshot.dials.get(dial.id);
    if (!shaft || !status) continue;
    const reading = dialState?.reading ?? null;
    const usable = dialState?.usable === true;
    const dialAt = dialPosition(shaft, dial);
    context.save();
    context.beginPath();
    context.moveTo(shaft.x, shaft.y);
    context.lineTo(dialAt.x, dialAt.y);
    context.strokeStyle = 'rgba(120, 150, 168, 0.35)';
    context.lineWidth = 1.2;
    context.setLineDash([3, 5]);
    context.stroke();
    context.restore();
    drawDial(context, {
      x: dialAt.x,
      y: dialAt.y,
      dial,
      reading: usable ? reading : null,
      status: status.status,
      onTarget: dialState?.onTarget === true,
      radius: 50,
    });
  }

  // Gears and sockets.
  for (const mount of level.mounts) {
    const position = positions.get(mount.id);
    const shaftStatus = shafts.get(position.shaftId);
    const fixed = mount.fixedTeeth !== undefined;
    const cogId = placementByMount.get(mount.id);
    const teeth = fixed ? mount.fixedTeeth : cogId ? cogById.get(cogId)?.teeth : null;
    const radius = teeth ? 9 + teeth * 0.58 : 15;
    if (teeth) {
      drawGear(context, {
        x: position.x,
        y: position.y,
        radius,
        teeth,
        rotation: rotationFor(position.shaftId),
        tint: fixed ? COLORS.brass : gearTint(teeth),
        state: shaftStatus?.status === 'locked' ? 'locked' : shaftStatus?.status === 'idle' ? 'idle' : 'driven',
      });
      label(context, `${teeth}齿`, position.x, position.y - radius - 10, {
        color: shaftStatus?.status === 'idle' ? COLORS.dim : COLORS.text,
        size: 11,
        weight: '600',
      });
    } else {
      drawSocket(context, {
        x: position.x,
        y: position.y,
        radius,
        highlighted: hoverMountId === mount.id,
      });
      label(context, mount.short ?? mount.label ?? mount.id, position.x, position.y + radius + 12, {
        color: hoverMountId === mount.id ? COLORS.brassBright : COLORS.dim,
        size: 10,
        weight: hoverMountId === mount.id ? '600' : '400',
      });
    }
  }

  // Shaft labels and direction arcs.
  for (const shaft of level.shafts) {
    const status = shafts.get(shaft.id);
    const shaftMounts = level.mounts.filter((mount) => mount.shaft === shaft.id);
    const maxRadius = Math.max(18, ...shaftMounts.map((mount) => {
      const teeth = mount.fixedTeeth ?? (placementByMount.has(mount.id) ? cogById.get(placementByMount.get(mount.id))?.teeth : null);
      return teeth ? 9 + teeth * 0.58 : 15;
    }));
    label(context, shaft.label ?? shaft.id, shaft.x, shaft.y + maxRadius + 40, {
      color: status?.status === 'locked' ? COLORS.locked : status?.status === 'idle' ? COLORS.dim : COLORS.text,
      size: 12,
      weight: '600',
    });
    if (status?.status === 'driven') {
      drawDirectionArc(context, {
        x: shaft.x,
        y: shaft.y,
        radius: maxRadius + 4,
        direction: status.direction,
        status: 'driven',
      });
    }
    if (status?.status === 'locked') {
      context.save();
      context.beginPath();
      context.arc(shaft.x, shaft.y, maxRadius + 10, 0, Math.PI * 2);
      context.setLineDash([5, 5]);
      context.strokeStyle = COLORS.locked;
      context.lineWidth = 2;
      context.stroke();
      context.restore();
    }
  }

  drawCrank(context, {
    x: level.shafts.find((shaft) => shaft.id === level.crank.shaft).x,
    y: level.shafts.find((shaft) => shaft.id === level.crank.shaft).y,
    rotation: visualCrank * Math.PI * 2,
    status: shafts.get(level.crank.shaft)?.status ?? 'driven',
  });

  // Legend line.
  label(context, '实线：啮合中（标注主动:从动齿数）　虚线：允许但未啮合　红色：闭环冲突', width / 2, height - 34, {
    color: COLORS.dim,
    size: 11,
    weight: '400',
  });

  return {
    positions,
    mountById,
  };
}

export function mountHitAreas(level, snapshot) {
  const positions = mountPositions(level);
  const cogById = new Map(level.cogs.map((cog) => [cog.id, cog]));
  const areas = [];
  for (const mount of level.mounts) {
    const position = positions.get(mount.id);
    const fixed = mount.fixedTeeth !== undefined;
    const cogId = snapshot.placements.get(mount.id);
    const teeth = fixed ? mount.fixedTeeth : cogId ? cogById.get(cogId)?.teeth : null;
    const radius = teeth ? 9 + teeth * 0.58 : 15;
    areas.push({ mountId: mount.id, shaftId: position.shaftId, x: position.x, y: position.y, radius: radius + 12 });
  }
  return areas;
}

export { COLORS };

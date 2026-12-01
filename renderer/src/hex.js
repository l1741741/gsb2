// Axial hex-grid helpers for a pointy-top board.
//
// A cell is { q, r }. Directions are ordered so that adding one to a
// direction index is the same as rotating that direction 60 degrees
// clockwise (in screen coordinates) or counter-clockwise in maths space.
//
//   0: E   (1, 0)
//   1: SE  (0, 1)
//   2: SW  (-1, 1)
//   3: W   (-1, 0)
//   4: NW  (0, -1)
//   5: NE  (1, -1)

export const SQRT3 = Math.sqrt(3);
export const HEX_SIZE = 1;

export const DIRECTIONS = Object.freeze([
  Object.freeze({ q: 1, r: 0, label: 'E' }),
  Object.freeze({ q: 0, r: 1, label: 'SE' }),
  Object.freeze({ q: -1, r: 1, label: 'SW' }),
  Object.freeze({ q: -1, r: 0, label: 'W' }),
  Object.freeze({ q: 0, r: -1, label: 'NW' }),
  Object.freeze({ q: 1, r: -1, label: 'NE' }),
]);

export const DIRECTION_LABELS = Object.freeze(['东', '东南', '西南', '西', '西北', '东北']);

export function normalizeDir(dir) {
  if (!Number.isInteger(dir)) throw new TypeError('direction must be an integer');
  return ((dir % 6) + 6) % 6;
}

export function dirVector(dir) {
  return DIRECTIONS[normalizeDir(dir)];
}

export function cell(q, r) {
  if (!Number.isInteger(q) || !Number.isInteger(r)) {
    throw new TypeError('hex coordinates must be integers');
  }
  return Object.freeze({ q, r });
}

function zero(value) {
  return value === 0 ? 0 : value;
}

export function add(a, b) {
  return { q: zero(a.q + b.q), r: zero(a.r + b.r) };
}

export function sub(a, b) {
  return { q: zero(a.q - b.q), r: zero(a.r - b.r) };
}

export function scale(a, factor) {
  return { q: zero(a.q * factor), r: zero(a.r * factor) };
}

export function equals(a, b) {
  return Boolean(a && b) && a.q === b.q && a.r === b.r;
}

export function key(cellValue) {
  return `${cellValue.q},${cellValue.r}`;
}

export function fromKey(value) {
  const [q, r] = value.split(',').map(Number);
  if (!Number.isInteger(q) || !Number.isInteger(r)) {
    throw new TypeError(`invalid hex key: ${value}`);
  }
  return { q, r };
}

export function parseCell(value) {
  if (Array.isArray(value)) return cell(value[0], value[1]);
  if (value && Number.isInteger(value.q) && Number.isInteger(value.r)) {
    return cell(value.q, value.r);
  }
  throw new TypeError(`invalid hex cell: ${JSON.stringify(value)}`);
}

export function hexDistance(a, b) {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}

export function neighbors(cellValue) {
  return DIRECTIONS.map((direction) => add(cellValue, direction));
}

export function cellsWithinRadius(radius) {
  const result = [];
  for (let q = -radius; q <= radius; q += 1) {
    const minR = Math.max(-radius, -q - radius);
    const maxR = Math.min(radius, -q + radius);
    for (let r = minR; r <= maxR; r += 1) result.push({ q, r });
  }
  return result;
}

// Rotate a cell around the origin by 60 degrees clockwise, `steps` times.
export function rotateAxial(cellValue, steps = 1) {
  let q = cellValue.q;
  let r = cellValue.r;
  const normalized = ((steps % 6) + 6) % 6;
  for (let i = 0; i < normalized; i += 1) {
    const nextQ = -r;
    const nextR = q + r;
    q = nextQ;
    r = nextR;
  }
  return { q: zero(q), r: zero(r) };
}

export function rotateDir(dir, steps) {
  return normalizeDir(dir + steps);
}

// Rotate a cell 60 degrees around a pivot cell, `steps` times.
export function rotateAround(cellValue, pivot, steps = 1) {
  return add(rotateAxial(sub(cellValue, pivot), steps), pivot);
}

// Pointy-top layout. One unit of HEX_SIZE is the circumradius.
export function toPixel(cellValue, size = HEX_SIZE) {
  return {
    x: SQRT3 * size * (cellValue.q + cellValue.r / 2),
    y: 1.5 * size * cellValue.r,
  };
}

export function roundAxial({ q, r }) {
  // Round in cube coordinates so the result stays an exact hex cell.
  const x = q;
  const z = r;
  const y = -x - z;
  let rx = Math.round(x);
  let ry = Math.round(y);
  let rz = Math.round(z);
  const diffX = Math.abs(rx - x);
  const diffY = Math.abs(ry - y);
  const diffZ = Math.abs(rz - z);
  if (diffX > diffY && diffX > diffZ) {
    rx = -ry - rz;
  } else if (diffY > diffZ) {
    ry = -rx - rz;
  } else {
    rz = -rx - ry;
  }
  return { q: rx, r: rz };
}

export function fromPixel(x, y, size = HEX_SIZE) {
  const r = y / (1.5 * size);
  const q = x / (SQRT3 * size) - r / 2;
  return roundAxial({ q, r });
}

export function corners(cellValue, size = HEX_SIZE) {
  const center = toPixel(cellValue, size);
  const points = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = ((60 * i - 90) * Math.PI) / 180;
    points.push({
      x: center.x + Math.cos(angle) * size,
      y: center.y + Math.sin(angle) * size,
    });
  }
  return points;
}

export function polygonPath(context, cellValue, size = HEX_SIZE) {
  const points = corners(cellValue, size);
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i += 1) context.lineTo(points[i].x, points[i].y);
  context.closePath();
}

// Rotate {x, y} around {x, y} by `angle` radians (screen coordinates).
export function rotatePoint(point, center, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = point.x - center.x;
  const dy = point.y - center.y;
  return {
    x: center.x + dx * cos - dy * sin,
    y: center.y + dx * sin + dy * cos,
  };
}

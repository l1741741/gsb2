// Grid model and ASCII level parsing for the magnetic push-pull puzzle.
//
// Level legend (one character per cell):
//   '#' wall          '.' floor
//   'N' / 'S'   metal part with fixed N / S polarity (cell is also floor)
//   'n' / 's'   target marker that requires an N / S part on it
//   'x'         neutral target marker, any part satisfies it
//   '@' / '+'   cart starting cell, cart pole N (@) or S (+)
//
// Every cell that is not '#' is walkable floor. Markers and entities may
// share a cell in the parsed model even though the ASCII source keeps at
// most one character per cell.

export const DIRS = Object.freeze({
  up: { x: 0, y: -1, id: 'up' },
  down: { x: 0, y: 1, id: 'down' },
  left: { x: -1, y: 0, id: 'left' },
  right: { x: 1, y: 0, id: 'right' },
});

export const DIR_LIST = Object.freeze([DIRS.up, DIRS.down, DIRS.left, DIRS.right]);

export const POLES = Object.freeze({ N: 'N', S: 'S' });

export function oppositePole(pole) {
  if (pole === POLES.N) return POLES.S;
  if (pole === POLES.S) return POLES.N;
  throw new TypeError(`unknown pole: ${pole}`);
}

export function key(x, y) {
  return `${x},${y}`;
}

export function parseLevel(name, asciiRows) {
  const rows = asciiRows.map((row) => row.replace(/\s+$/g, ''));
  const height = rows.length;
  const width = Math.max(...rows.map((row) => row.length));
  if (width === 0) throw new Error(`level ${name}: empty map`);

  const walls = new Set();
  const parts = [];
  const markers = [];
  let cart = null;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const ch = rows[y][x] ?? '.';
      switch (ch) {
        case '#':
          walls.add(key(x, y));
          break;
        case '.':
        case ' ':
          break;
        case 'N':
        case 'S':
          parts.push({ id: `p${parts.length}`, x, y, pole: ch });
          break;
        case 'n':
        case 's':
        case 'x':
          markers.push({ x, y, requires: ch === 'x' ? null : ch.toUpperCase() });
          break;
        case '@':
          if (cart) throw new Error(`level ${name}: more than one cart`);
          cart = { x, y, pole: POLES.N };
          break;
        case '+':
          if (cart) throw new Error(`level ${name}: more than one cart`);
          cart = { x, y, pole: POLES.S };
          break;
        default:
          throw new Error(`level ${name}: unknown tile '${ch}' at ${x},${y}`);
      }
    }
  }

  if (!cart) throw new Error(`level ${name}: missing cart (@ or +)`);

  const level = {
    name,
    width,
    height,
    walls,
    parts,
    markers,
    cartStart: { x: cart.x, y: cart.y, pole: cart.pole },
  };
  validateLevel(level);
  return level;
}

function validateLevel(level) {
  const { width, height, walls, parts, markers, cartStart } = level;
  const inBounds = (x, y) => x >= 0 && y >= 0 && x < width && y < height;
  if (!inBounds(cartStart.x, cartStart.y) || walls.has(key(cartStart.x, cartStart.y))) {
    throw new Error(`level ${level.name}: cart starts outside the floor`);
  }
  const occupied = new Set([key(cartStart.x, cartStart.y)]);
  for (const part of parts) {
    if (!inBounds(part.x, part.y) || walls.has(key(part.x, part.y))) {
      throw new Error(`level ${level.name}: part ${part.id} outside the floor`);
    }
    const k = key(part.x, part.y);
    if (occupied.has(k)) throw new Error(`level ${level.name}: two entities on ${k}`);
    occupied.add(k);
  }
  for (const marker of markers) {
    if (!inBounds(marker.x, marker.y) || walls.has(key(marker.x, marker.y))) {
      throw new Error(`level ${level.name}: marker outside the floor`);
    }
  }
}

// True when no wall sits strictly between two same-row / same-column cells.
// Callers must first confirm the two cells share a row or column.
export function hasLineOfSight(level, ax, ay, bx, by) {
  const dx = Math.sign(bx - ax);
  const dy = Math.sign(by - ay);
  let x = ax + dx;
  let y = ay + dy;
  while (x !== bx || y !== by) {
    if (level.walls.has(key(x, y))) return false;
    x += dx;
    y += dy;
  }
  return true;
}

export function isWall(level, x, y) {
  return x < 0 || y < 0 || x >= level.width || y >= level.height || level.walls.has(key(x, y));
}

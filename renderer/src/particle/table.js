// Particle state table serialization. The rows come from the exact same
// collectStates() snapshot that the canvas and PNG export use, so preview and
// table always agree on which particles exist at the requested time.

export const CSV_COLUMNS = [
  'emitter_id',
  'emitter_name',
  'space',
  'shape',
  'particle_id',
  'birth_time',
  'death_time',
  'age',
  'life',
  'normalized_age',
  'x_world',
  'y_world',
  'local_x',
  'local_y',
  'vx_simulation_space',
  'vy_simulation_space',
  'vx_world',
  'vy_world',
  'radius_px',
  'color_hex',
  'alpha',
  'recycled_at',
];

export function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function fixed(value, digits = 6) {
  if (value === null || value === undefined || Number.isNaN(value)) return '';
  return Number(value).toFixed(digits);
}

export function stateToRow(state) {
  return [
    state.emitterId,
    state.emitterName,
    state.space,
    state.shape,
    state.id,
    fixed(state.birth, 6),
    fixed(state.death, 6),
    fixed(state.age, 6),
    fixed(state.life, 6),
    fixed(state.u, 6),
    fixed(state.x, 3),
    fixed(state.y, 3),
    state.localX === null ? '' : fixed(state.localX, 3),
    state.localY === null ? '' : fixed(state.localY, 3),
    fixed(state.vxSpace, 3),
    fixed(state.vySpace, 3),
    fixed(state.worldVx, 3),
    fixed(state.worldVy, 3),
    fixed(state.radius, 3),
    state.color,
    fixed(state.alpha, 4),
    state.recycledAt === null ? '' : fixed(state.recycledAt, 6),
  ];
}

// Returns CSV text (CRLF, no BOM — add a BOM in the browser download for Excel
// if desired). Only active particles under the half-open convention are rows.
export function statesToCSV(collection) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const state of collection.states) {
    lines.push(stateToRow(state).map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

// A Markdown-ish plain text summary used by the in-page table and diagnostics.
export function collectionSummary(collection) {
  const perEmitter = collection.groups
    .map((group) => `${group.name}: ${group.states.length}`)
    .join('；');
  return `t=${collection.time.toFixed(3)}s，粒子 ${collection.count}（${perEmitter || '无'}），指纹 ${collection.fingerprint}`;
}

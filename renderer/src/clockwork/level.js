// Level schema and validation for the clocktower mechanism puzzle.
//
// A level is plain JSON-compatible data:
//   shafts  — fixed axles on the plate
//   mounts  — coaxial positions on a shaft; a free mount may hold one cog,
//             a fixed mount has its cog riveted on
//   meshes  — allowed meshing positions between two mounts; a mesh engages
//             only when both mounts carry cogs
//   cogs    — the loose-cog inventory (each cog can be used once)
//   crank   — the shaft and fixed mount the player turns
//   dials   — one dial per shaft, with its own period, start tick and target
//
// Levels contain no behavior. They can be serialized, diffed, and replayed.

function fail(message) {
  throw new TypeError(`invalid level: ${message}`);
}

function finite(value, name) {
  if (!Number.isFinite(value)) fail(`${name} must be a finite number`);
  return value;
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) fail(`${name} must be a positive integer`);
  return value;
}

function uniqueIds(items, name) {
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || item.id.length === 0) {
      fail(`${name} entries need a non-empty string id`);
    }
    if (seen.has(item.id)) fail(`duplicate ${name} id: ${item.id}`);
    seen.add(item.id);
  }
}

export function validateLevel(level) {
  if (!level || typeof level !== 'object') fail('level must be an object');
  if (typeof level.id !== 'string' || level.id.length === 0) fail('id is required');
  if (typeof level.title !== 'string' || level.title.length === 0) fail('title is required');

  if (!Array.isArray(level.shafts) || level.shafts.length === 0) fail('shafts are required');
  uniqueIds(level.shafts, 'shaft');
  const shafts = new Map();
  for (const shaft of level.shafts) {
    finite(shaft.x, `shaft ${shaft.id} x`);
    finite(shaft.y, `shaft ${shaft.id} y`);
    shafts.set(shaft.id, shaft);
  }

  if (!Array.isArray(level.mounts) || level.mounts.length === 0) fail('mounts are required');
  uniqueIds(level.mounts, 'mount');
  const mounts = new Map();
  for (const mount of level.mounts) {
    if (!shafts.has(mount.shaft)) fail(`mount ${mount.id} references unknown shaft ${mount.shaft}`);
    if (mount.fixedTeeth !== undefined) {
      positiveInteger(mount.fixedTeeth, `mount ${mount.id} fixedTeeth`);
    }
    mounts.set(mount.id, mount);
  }
  const mountsPerShaft = new Map();
  for (const mount of level.mounts) {
    const count = (mountsPerShaft.get(mount.shaft) ?? 0) + 1;
    if (count > 2) fail(`shaft ${mount.shaft} may carry at most two coaxial mounts`);
    mountsPerShaft.set(mount.shaft, count);
  }

  if (!Array.isArray(level.meshes)) fail('meshes are required');
  uniqueIds(level.meshes, 'mesh');
  const pairs = new Set();
  for (const mesh of level.meshes) {
    const a = mounts.get(mesh.a);
    const b = mounts.get(mesh.b);
    if (!a) fail(`mesh ${mesh.id} references unknown mount ${mesh.a}`);
    if (!b) fail(`mesh ${mesh.id} references unknown mount ${mesh.b}`);
    if (a.id === b.id) fail(`mesh ${mesh.id} joins a mount to itself`);
    if (a.shaft === b.shaft) fail(`mesh ${mesh.id} joins mounts on the same shaft`);
    const key = [a.id, b.id].sort().join('|');
    if (pairs.has(key)) fail(`duplicate mesh ${mesh.id} between ${a.id} and ${b.id}`);
    pairs.add(key);
  }

  if (!Array.isArray(level.cogs) || level.cogs.length === 0) fail('cogs are required');
  uniqueIds(level.cogs, 'cog');
  for (const cog of level.cogs) positiveInteger(cog.teeth, `cog ${cog.id} teeth`);

  if (!level.crank || typeof level.crank !== 'object') fail('crank is required');
  const crankShaft = shafts.get(level.crank.shaft);
  const crankMount = mounts.get(level.crank.mount);
  if (!crankShaft) fail(`crank shaft ${level.crank.shaft} does not exist`);
  if (!crankMount) fail(`crank mount ${level.crank.mount} does not exist`);
  if (crankMount.shaft !== crankShaft.id) fail('crank mount is not on the crank shaft');
  if (crankMount.fixedTeeth === undefined) fail('crank mount must be fixed');

  if (!Array.isArray(level.dials) || level.dials.length === 0) fail('dials are required');
  uniqueIds(level.dials, 'dial');
  const dialShafts = new Set();
  for (const dial of level.dials) {
    if (!shafts.has(dial.shaft)) fail(`dial ${dial.id} references unknown shaft ${dial.shaft}`);
    if (dialShafts.has(dial.shaft)) fail(`shaft ${dial.shaft} carries more than one dial`);
    dialShafts.add(dial.shaft);
    if (!Number.isInteger(dial.period) || dial.period < 2) {
      fail(`dial ${dial.id} period must be an integer of at least 2`);
    }
    if (!Number.isInteger(dial.start ?? 0) || (dial.start ?? 0) < 0) {
      fail(`dial ${dial.id} start must be a non-negative integer tick`);
    }
    if ((dial.start ?? 0) >= dial.period) fail(`dial ${dial.id} start must be inside its period`);
    if (!Number.isInteger(dial.target) || dial.target < 0 || dial.target >= dial.period) {
      fail(`dial ${dial.id} target must be a tick inside its period`);
    }
    if ((dial.start ?? 0) === dial.target) fail(`dial ${dial.id} starts on its target`);
    if (dial.sense !== undefined && dial.sense !== 1 && dial.sense !== -1) {
      fail(`dial ${dial.id} sense must be 1 or -1`);
    }
  }

  return level;
}

export function normalizeLevel(level) {
  validateLevel(level);
  return {
    ...level,
    shafts: level.shafts.map((shaft) => ({ label: shaft.id, ...shaft })),
    mounts: level.mounts.map((mount) => ({ ...mount })),
    meshes: level.meshes.map((mesh) => ({ ...mesh })),
    cogs: level.cogs.map((cog) => ({ label: `${cog.teeth} 齿`, ...cog })),
    dials: level.dials.map((dial) => ({
      label: dial.id,
      start: 0,
      sense: 1,
      ...dial,
    })),
  };
}

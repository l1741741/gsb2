// Deterministic randomness and stable serialization.
//
// Every random value in a compiled scene comes from a mulberry32 stream that
// is seeded from the config (scene seed + emitter id + emitter index). The
// engine never calls Math.random / Date, so the same config always produces the
// same particle ledger regardless of playback speed, pause count or frame rate.

export function fnv1a32(input) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Mulberry32 PRNG. Returns a function yielding floats in [0, 1).
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// JSON serialization with object keys sorted at every level. Arrays keep
// their order (emission order / stop order are part of the configuration).
export function stableStringify(value) {
  return JSON.stringify(value, (_key, val) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const sorted = {};
      for (const key of Object.keys(val).sort()) {
        sorted[key] = val[key];
      }
      return sorted;
    }
    return val;
  });
}

export function configSignature(config) {
  return fnv1a32(stableStringify(config)).toString(16).padStart(8, '0');
}

// Short deterministic fingerprint for a snapshot of particle states.
// Input should already be rounded/normalized by the caller if needed.
export function fingerprintStates(states) {
  const payload = states.map((state) => [
    state.id,
    round6(state.x),
    round6(state.y),
    round6(state.age),
    round3(state.radius),
    state.color,
    round4(state.alpha),
  ]);
  return fnv1a32(stableStringify(payload)).toString(16).padStart(8, '0');
}

function round6(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}
function round4(value) {
  return Math.round((Number(value) || 0) * 1e4) / 1e4;
}
function round3(value) {
  return Math.round((Number(value) || 0) * 1e3) / 1e3;
}

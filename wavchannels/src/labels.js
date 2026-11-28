// Canonical channel labels follow the WAVEFORMATEXTENSIBLE speaker-mask bit
// order.  They are also the vocabulary used by this tool's CLI.
export const CHANNEL_LABELS = Object.freeze([
  'FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'FLC', 'FRC', 'BC', 'SL', 'SR',
  'TC', 'TFL', 'TFC', 'TFR', 'TBL', 'TBC', 'TBR',
]);



export const LABEL_BITS = Object.freeze(Object.fromEntries(
  CHANNEL_LABELS.map((label, index) => [label, 1 << index]),
));

// Deliberately small alias table: only names that are unambiguous in common
// interchange files.  Anything else must use a canonical label.
export const LABEL_ALIASES = Object.freeze({
  L: 'FL',
  R: 'FR',
  C: 'FC',
  F: 'FC',
  M: 'FC',
  U: 'TFC',
  SW: 'LFE',
  LFE1: 'LFE',
  LS: 'BL',
  RS: 'BR',
});

const MASK_NAMES = Object.freeze(Object.fromEntries(
  CHANNEL_LABELS.map((label, index) => [1 << index, label]),
));

/**
 * Decode a WAVEFORMATEXTENSIBLE dwChannelMask into labels, in bit order.
 * Returns null for mask 0 ("unspecified"), which means the file does not
 * declare a layout.  Throws for undefined bits instead of guessing.
 */
export function labelsFromMask(mask) {
  if (!Number.isInteger(mask) || mask < 0 || mask > 0xffffffff) {
    throw new TypeError('channel mask must be a 32-bit non-negative integer');
  }
  const labels = [];
  for (let bit = 0; bit < 32; bit += 1) {
    if ((mask & (1 << bit)) === 0) continue;
    const label = MASK_NAMES[1 << bit];
    if (!label) throw new RangeError(`channel mask 0x${mask.toString(16)} sets undefined speaker bit ${bit}`);
    labels.push(label);
  }
  return labels.length ? labels : null;
}

export function maskFromLabels(labels) {
  let mask = 0;
  for (const raw of labels) {
    const label = normaliseLabel(raw);
    const bit = LABEL_BITS[label];
    if (!bit) throw new TypeError(`unknown channel label: ${raw}`);
    mask |= bit;
  }
  return mask;
}

export function normaliseLabel(raw) {
  if (typeof raw !== 'string') throw new TypeError('channel label must be a string');
  const key = raw.trim().toUpperCase();
  if (!key) throw new TypeError('channel label must not be empty');
  if (LABEL_BITS[key]) return key;
  if (LABEL_ALIASES[key]) return LABEL_ALIASES[key];
  throw new TypeError(`unknown channel label: ${raw}`);
}

export function tryNormaliseLabel(raw) {
  try {
    return normaliseLabel(raw);
  } catch {
    return null;
  }
}



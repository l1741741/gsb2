// Color parsing and the palette used to tell adjacent selected parts apart.

const NAMED_COLORS = {
  black: '#000000', white: '#ffffff', red: '#ff0000', lime: '#00ff00',
  blue: '#0000ff', yellow: '#ffff00', cyan: '#00ffff', magenta: '#ff00ff',
  gray: '#808080', grey: '#808080', orange: '#ffa500',
};

export function parseColor(input) {
  if (Array.isArray(input)) {
    const [r, g, b] = input;
    return [clampByte(r), clampByte(g), clampByte(b)];
  }
  let text = String(input).trim().toLowerCase();
  if (NAMED_COLORS[text]) text = NAMED_COLORS[text];
  let match = /^#([0-9a-f]{3})$/.exec(text);
  if (match) {
    const [, hex] = match;
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  match = /^#([0-9a-f]{6})$/.exec(text);
  if (match) {
    const [, hex] = match;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(text);
  if (match) {
    return [clampByte(match[1]), clampByte(match[2]), clampByte(match[3])];
  }
  throw new RangeError(`unsupported color: ${input}`);
}

export function rgbToNormalized(rgb) {
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

export function rgbToCss(rgb) {
  const hex = rgb.map((value) => clampByte(value).toString(16).padStart(2, '0')).join('');
  return `#${hex}`;
}

export function normalizeColor(input) {
  return rgbToNormalized(parseColor(input));
}

// Visually distinct hues so two touching selected parts do not merge into one
// outline. Cycled by selection index when multi-color mode is on.
const TINT_CYCLE = [
  '#ffd23f', '#4cc9f0', '#ff6b6b', '#80ed99',
  '#c77dff', '#ff9f1c', '#90e0ef', '#f72585',
];

export function tintColor(index) {
  return TINT_CYCLE[((index % TINT_CYCLE.length) + TINT_CYCLE.length) % TINT_CYCLE.length];
}

function clampByte(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new RangeError(`invalid color channel: ${value}`);
  return Math.max(0, Math.min(255, Math.round(number)));
}

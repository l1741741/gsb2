// Lifetime curves: numeric size stops and RGBA color stops.
// Stops are [{ at: 0..1, ... }] and are linearly interpolated. Sampling is a
// pure function of normalized age u, so scrubbing always yields the same value.

import { clamp01, lerp } from './util.js';

export function parseColor(input) {
  if (typeof input !== 'string') return null;
  let hex = input.trim();
  if (hex.startsWith('#')) hex = hex.slice(1);
  if (hex.length === 3) {
    hex = hex.split('').map((c) => c + c).join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const value = Number.parseInt(hex, 16);
  return {
    r: (value >> 16) & 255,
    g: (value >> 8) & 255,
    b: value & 255,
  };
}

export function rgbToHex({ r, g, b }) {
  const toHex = (channel) => Math.round(clamp(channel, 0, 255)).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function clamp(channel, min, max) {
  return channel < min ? min : channel > max ? max : channel;
}

function sortedStops(stops) {
  return [...stops].sort((a, b) => a.at - b.at);
}

// Interpolates the numeric `value` field across stops.
export function sampleNumberStops(stops, u, valueKey = 'radius') {
  const list = sortedStops(stops ?? []);
  const x = clamp01(u);
  if (list.length === 0) return 0;
  if (x <= list[0].at) return Number(list[0][valueKey]) || 0;
  const last = list[list.length - 1];
  if (x >= last.at) return Number(last[valueKey]) || 0;
  for (let i = 0; i < list.length - 1; i += 1) {
    const a = list[i];
    const b = list[i + 1];
    if (x >= a.at && x <= b.at) {
      const span = b.at - a.at;
      const t = span > 0 ? (x - a.at) / span : 0;
      return lerp(Number(a[valueKey]) || 0, Number(b[valueKey]) || 0, t);
    }
  }
  return Number(last[valueKey]) || 0;
}

// Returns { r, g, b, alpha, color } for a color-curve at normalized age u.
export function sampleColorStops(stops, u) {
  const list = sortedStops(stops ?? []);
  const x = clamp01(u);
  const fallback = { r: 160, g: 200, b: 255, alpha: 1 };
  if (list.length === 0) return { ...fallback, color: rgbToHex(fallback) };

  const at = (stop) => parseColor(stop.color) ?? fallback;
  const alphaOf = (stop) => (Number.isFinite(Number(stop.alpha)) ? clamp01(Number(stop.alpha)) : 1);

  if (x <= list[0].at) {
    const c = at(list[0]);
    const alpha = alphaOf(list[0]);
    return { ...c, alpha, color: rgbToHex(c) };
  }
  const last = list[list.length - 1];
  if (x >= last.at) {
    const c = at(last);
    const alpha = alphaOf(last);
    return { ...c, alpha, color: rgbToHex(c) };
  }
  for (let i = 0; i < list.length - 1; i += 1) {
    const a = list[i];
    const b = list[i + 1];
    if (x >= a.at && x <= b.at) {
      const span = b.at - a.at;
      const t = span > 0 ? (x - a.at) / span : 0;
      const ca = at(a);
      const cb = at(b);
      const c = {
        r: lerp(ca.r, cb.r, t),
        g: lerp(ca.g, cb.g, t),
        b: lerp(ca.b, cb.b, t),
      };
      return {
        ...c,
        alpha: lerp(alphaOf(a), alphaOf(b), t),
        color: rgbToHex(c),
      };
    }
  }
  const c = at(last);
  return { ...c, alpha: alphaOf(last), color: rgbToHex(c) };
}

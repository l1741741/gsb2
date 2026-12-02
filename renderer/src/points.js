// Local point-data loading and normalisation.
//
// A "point" here is a coloured sample in millimetres. This module accepts the
// shape the fixtures use, plus a few common alternatives (top-level x/y/z,
// colour arrays or hex strings, and a simple CSV table) so that scanning
// exports can be dropped in without rewriting them.
//
// Normalised point records are flat and carry a canonical id:
//   { id, x, y, z, r, g, b }
// If the input supplies ids they are kept and must be unique. Without ids a
// content-derived id is built, including an occurrence counter for identical
// records. Canonical ids are therefore a permutation-invariant identity for the
// data set, which is what lets reordered input produce an identical report.

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function fnv1a32(text) {
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function number(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function colorChannel(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  if (value < 0 || value > 255) {
    throw new RangeError(`${label} must be between 0 and 255`);
  }
  return Math.round(value);
}

function parseColor(raw, label) {
  if (Array.isArray(raw)) {
    if (raw.length !== 3) throw new TypeError(`${label} must have three channels`);
    return {
      r: colorChannel(raw[0], `${label}[0]`),
      g: colorChannel(raw[1], `${label}[1]`),
      b: colorChannel(raw[2], `${label}[2]`),
    };
  }
  if (typeof raw === 'string') {
    const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw.trim());
    if (!match) throw new TypeError(`${label} must be a #rgb or #rrggbb hex colour`);
    let hex = match[1];
    if (hex.length === 3) hex = hex.split('').map((char) => char + char).join('');
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  if (raw && typeof raw === 'object') {
    return {
      r: colorChannel(raw.r, `${label}.r`),
      g: colorChannel(raw.g, `${label}.g`),
      b: colorChannel(raw.b, `${label}.b`),
    };
  }
  throw new TypeError(`${label} must be an [r,g,b] triplet, a hex string, or an {r,g,b} object`);
}

function parsePosition(point, index) {
  const label = `points[${index}]`;
  const raw = point.position ?? point;
  if (Array.isArray(raw)) {
    if (raw.length !== 3) throw new TypeError(`${label}.position must have x, y and z`);
    return {
      x: number(raw[0], `${label}.x`),
      y: number(raw[1], `${label}.y`),
      z: number(raw[2], `${label}.z`),
    };
  }
  if (!raw || typeof raw !== 'object') {
    throw new TypeError(`${label}.position must be an object or an [x,y,z] array`);
  }
  return {
    x: number(raw.x, `${label}.x`),
    y: number(raw.y, `${label}.y`),
    z: number(raw.z, `${label}.z`),
  };
}

function parseColorField(point, index) {
  const label = `points[${index}]`;
  return parseColor(point.color ?? point.rgb ?? point.colour, `${label}.color`);
}

function contentKey(x, y, z, r, g, b) {
  return `${x}|${y}|${z}|${r}|${g}|${b}`;
}

function autoId(x, y, z, r, g, b, occurrence) {
  const base = `auto-${fnv1a32(contentKey(x, y, z, r, g, b)).toString(16).padStart(8, '0')}`;
  return occurrence === 0 ? base : `${base}-${occurrence}`;
}

/**
 * Normalise a parsed JSON array/object into flat point records.
 * Accepts: an array of points, or an object with a `points` array.
 * Metadata (`name`, `units`) is returned alongside the points.
 */
export function normalizePoints(input) {
  let rawPoints;
  let name = null;
  let units = null;
  if (Array.isArray(input)) {
    rawPoints = input;
  } else if (input && typeof input === 'object' && Array.isArray(input.points)) {
    rawPoints = input.points;
    if (input.name !== undefined) name = String(input.name);
    if (input.units !== undefined) units = String(input.units);
  } else {
    throw new TypeError('point data must be an array of points or an object with a points array');
  }
  if (rawPoints.length === 0) throw new TypeError('point data is empty');

  const points = [];
  const seenIds = new Set();
  const autoOccurrences = new Map();
  let derivedCount = 0;
  for (let i = 0; i < rawPoints.length; i += 1) {
    const raw = rawPoints[i];
    if (!raw || typeof raw !== 'object') throw new TypeError(`points[${i}] must be an object`);
    const { x, y, z } = parsePosition(raw, i);
    const { r, g, b } = parseColorField(raw, i);

    let id;
    if (raw.id !== undefined && raw.id !== null) {
      id = String(raw.id);
      if (id.length === 0) throw new TypeError(`points[${i}].id must not be empty`);
      if (seenIds.has(id)) throw new TypeError(`duplicate point id: ${id}`);
    } else {
      const key = contentKey(x, y, z, r, g, b);
      const occurrence = autoOccurrences.get(key) ?? 0;
      autoOccurrences.set(key, occurrence + 1);
      id = autoId(x, y, z, r, g, b, occurrence);
      derivedCount += 1;
    }
    seenIds.add(id);
    points.push({ id, x, y, z, r, g, b });
  }

  return {
    name,
    units,
    points,
    idSource: derivedCount === points.length ? 'derived' : 'input',
  };
}

/** Parse a JSON string into normalised points. */
export function parsePointJson(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`invalid point JSON: ${error.message}`);
  }
  return normalizePoints(value);
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((value) => value.trim().length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (quoted) throw new SyntaxError('unterminated quoted CSV field');
  row.push(field);
  if (row.some((value) => value.trim().length > 0)) rows.push(row);
  return rows;
}

/**
 * Parse CSV with a header row. Required columns: x,y,z,r,g,b; optional: id.
 * Extra columns are ignored.
 */
export function parsePointCsv(text) {
  const rows = parseCsvRows(text.replace(/﻿/, ''));
  if (rows.length < 2) throw new TypeError('CSV must contain a header and at least one point');
  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  const required = ['x', 'y', 'z', 'r', 'g', 'b'];
  for (const key of required) {
    if (!header.includes(key)) throw new TypeError(`CSV header is missing column "${key}"`);
  }
  const index = Object.fromEntries(header.map((key, position) => [key, position]));
  const data = [];
  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const cells = rows[rowIndex];
    const point = { position: {}, color: {} };
    let id = null;
    for (const key of ['x', 'y', 'z', 'r', 'g', 'b']) {
      const raw = cells[index[key]]?.trim() ?? '';
      const value = Number(raw);
      if (raw === '' || !Number.isFinite(value)) {
        throw new TypeError(`CSV row ${rowIndex + 1}: ${key} must be a finite number`);
      }
      if (key === 'x' || key === 'y' || key === 'z') point.position[key] = value;
      else point.color[key] = value;
    }
    if (index.id !== undefined && cells[index.id] !== undefined) {
      const rawId = cells[index.id].trim();
      if (rawId !== '') id = rawId;
    }
    if (id !== null) point.id = id;
    data.push(point);
  }
  return normalizePoints(data);
}

/** Parse either a file's text given its name/extension. */
export function parsePointFile(text, filename) {
  const lower = String(filename).toLowerCase();
  if (lower.endsWith('.csv')) return parsePointCsv(text);
  if (lower.endsWith('.json')) return parsePointJson(text);
  if (text.trimStart().startsWith('[') || text.trimStart().startsWith('{')) {
    return parsePointJson(text);
  }
  return parsePointCsv(text);
}

/** Deterministic codepoint ordering; avoids locale-dependent sorting. */
export function compareIds(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// Narration-interval input parsing.
//
// Accepted formats, all in seconds unless the token says otherwise:
//
//   JSON
//     [[1.0, 2.0], [2.5, 3.0]]
//     [{"start": 1.0, "end": 2.0}]
//     {"ranges": [...]} / {"regions": [...]} / {"intervals": [...]}
//
//   Text (one interval per line, blank lines and # comments ignored)
//     1.5 2.0         whitespace separated
//     1.5, 2.0        comma (also CSV)
//     1.5-2.0         hyphen
//     1500ms 2000ms   explicit millisecond suffix
//
// `--interval-unit ms` makes bare numbers milliseconds as well. Times are
// half-open [start, end) on the export timeline.

import { readFileSync } from 'node:fs';
import { IntervalError } from './intervals.js';

const TIME_TOKEN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:ms)?$/i;
// For the hyphen form, split between two complete numbers; the inner sign may
// start the second number, so "-0.5--0.1" parses as -0.5 .. -0.1.
const HYPHEN_PAIR = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:ms)?)-([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:ms)?)$/i;

function parseTime(token, unit) {
  if (typeof token === 'number') {
    if (!Number.isFinite(token)) throw new IntervalError(`invalid time ${token}`);
    return unit === 'ms' ? token / 1000 : token;
  }
  if (typeof token !== 'string') throw new IntervalError(`invalid time ${JSON.stringify(token)}`);
  const text = token.trim();
  if (!TIME_TOKEN.test(text)) throw new IntervalError(`invalid time "${text}"`);
  const value = Number.parseFloat(text.replace(/ms$/i, ''));
  if (!Number.isFinite(value)) throw new IntervalError(`invalid time "${text}"`);
  const milliseconds = /ms$/i.test(text) || unit === 'ms';
  return milliseconds ? value / 1000 : value;
}

function parseLine(line, unit, lineNumber) {
  const cleaned = line.split('#')[0].trim();
  if (!cleaned) return null;

  let parts;
  if (/[\s,;\t]/.test(cleaned)) {
    parts = cleaned.split(/[\s,;\t]+/).filter(Boolean);
    if (parts.length !== 2) {
      throw new IntervalError(`line ${lineNumber} "${line}" is not a start,end pair`);
    }
  } else {
    const match = cleaned.match(HYPHEN_PAIR);
    if (!match) throw new IntervalError(`line ${lineNumber} "${line}" is not a start,end pair`);
    parts = [match[1], match[2]];
  }
  try {
    return { start: parseTime(parts[0], unit), end: parseTime(parts[1], unit) };
  } catch (error) {
    throw new IntervalError(`line ${lineNumber} "${line}": ${error.message}`);
  }
}

function parseJsonEntry(entry, index, unit) {
  if (Array.isArray(entry)) {
    if (entry.length !== 2) throw new IntervalError(`interval entry ${index} must be [start, end]`);
    return { start: parseTime(entry[0], unit), end: parseTime(entry[1], unit) };
  }
  if (entry && typeof entry === 'object') {
    if (!('start' in entry) || !('end' in entry)) {
      throw new IntervalError(`interval entry ${index} must have start and end`);
    }
    return { start: parseTime(entry.start, unit), end: parseTime(entry.end, unit) };
  }
  throw new IntervalError(`interval entry ${index} is not a pair`);
}

/**
 * Parse interval text.
 * @param {string} text
 * @param {{unit?: 's'|'ms'}} [options]
 * @returns {Array<{start:number,end:number}>}
 */
export function parseIntervals(text, { unit = 's' } = {}) {
  if (typeof text !== 'string') throw new IntervalError('interval content must be text');
  if (unit !== 's' && unit !== 'ms') throw new IntervalError('unit must be "s" or "ms"');
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new IntervalError(`invalid JSON intervals: ${error.message}`);
    }
    if (Array.isArray(parsed)) return parsed.map((entry, index) => parseJsonEntry(entry, index, unit));
    const list = parsed.ranges ?? parsed.regions ?? parsed.intervals;
    if (!Array.isArray(list)) {
      throw new IntervalError('JSON interval object needs a "ranges", "regions" or "intervals" array');
    }
    return list.map((entry, index) => parseJsonEntry(entry, index, unit));
  }

  const result = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const pair = parseLine(lines[i], unit, i + 1);
    if (pair) result.push(pair);
  }
  return result;
}

export function readIntervals(path, { unit = 's' } = {}) {
  return parseIntervals(readFileSync(path, 'utf8'), { unit });
}

// Narration interval input formats.
//
// Accepted, all in seconds by default:
//   - JSON array of [start, end] pairs, or [{start, end}] objects
//   - JSON object {"ranges": [...]} or {"regions": [...]}
//   - plain text / .txt / .csv / .srt-like lines, one interval per line:
//       "start end", "start, end", "start-end", "start<TAB>end"
//   - optional "ms" suffix on both numbers, or `--interval-unit ms`
//
// Blank lines and lines starting with # are ignored. Times are half-open
// [start, end) in the export timeline.

import { readFileSync } from 'node:fs';
import { IntervalError } from './intervals.js';

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:\s*ms)?$/i;

function parseTime(token, unit) {
  if (typeof token === 'number') {
    if (!Number.isFinite(token)) throw new IntervalError(`invalid time ${token}`);
    return token;
  }
  if (typeof token !== 'string') throw new IntervalError(`invalid time ${JSON.stringify(token)}`);
  const text = token.trim();
  if (!NUMBER_RE.test(text)) throw new IntervalError(`invalid time "${text}"`);
  const isMs = /ms$/i.test(text);
  const value = Number.parseFloat(text.replace(/ms$/i, ''));
  if (!Number.isFinite(value)) throw new IntervalError(`invalid time "${text}"`);
  const effective = isMs ? 'ms' : unit;
  return effective === 'ms' ? value / 1000 : value;
}

function parsePairText(line, unit) {
  const cleaned = line.split('#')[0].trim();
  if (!cleaned) return null;
  let parts;
  if (!/[\s,;]/.test(cleaned)) {
    // Split on the first hyphen that follows a complete number, so leading
    // signs stay attached: "-0.5--0.1" -> ["-0.5", "-0.1"].
    const match = cleaned.match(/^(-?\d+\.?\d*(?:ms)?)-(-?\d+\.?\d*(?:ms)?)$/i);
    if (!match) throw new IntervalError(`line "${line}" is not a start,end pair`);
    parts = [match[1], match[2]];
  } else {
    parts = cleaned.split(/[\s,;\t]+/).filter(Boolean);
  }
  if (parts.length !== 2) {
    throw new IntervalError(`line "${line}" is not a start,end pair`);
  }
  return { start: parseTime(parts[0], unit), end: parseTime(parts[1], unit) };
}

/**
 * Parse interval content from a string.
 * @param {string} text
 * @param {{unit?: 's'|'ms'}} [options]
 * @returns {Array<{start:number,end:number}>}
 */
export function parseIntervals(text, { unit = 's' } = {}) {
  if (typeof text !== 'string') throw new IntervalError('interval content must be text');
  const trimmed = text.trim();
  if (!trimmed) return [];

  // JSON first: arrays and objects are unambiguous and easy to validate.
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new IntervalError(`invalid JSON intervals: ${error.message}`);
    }
    if (Array.isArray(parsed)) return normaliseJsonIntervals(parsed, unit);
    const list = parsed.ranges ?? parsed.regions ?? parsed.intervals;
    if (Array.isArray(list)) return normaliseJsonIntervals(list, unit);
    throw new IntervalError('JSON interval object needs a "ranges", "regions" or "intervals" array');
  }

  const lines = trimmed.split(/\r?\n/);
  const result = [];
  for (const line of lines) {
    const pair = parsePairText(line, unit);
    if (pair) result.push(pair);
  }
  return result;
}

function normaliseJsonIntervals(list, unit) {
  return list.map((item, index) => {
    if (Array.isArray(item)) {
      if (item.length !== 2) throw new IntervalError(`interval entry ${index} must be [start, end]`);
      return { start: parseTime(item[0], unit), end: parseTime(item[1], unit) };
    }
    if (item && typeof item === 'object') {
      if (!('start' in item) || !('end' in item)) {
        throw new IntervalError(`interval entry ${index} must have start and end`);
      }
      return { start: parseTime(item.start, unit), end: parseTime(item.end, unit) };
    }
    throw new IntervalError(`interval entry ${index} is not a pair`);
  });
}

export function readIntervals(path, { unit = 's' } = {}) {
  return parseIntervals(readFileSync(path, 'utf8'), { unit });
}

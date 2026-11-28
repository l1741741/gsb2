import { LABEL_BITS, normaliseLabel, tryNormaliseLabel } from './labels.js';

/**
 * Mapping model.
 *
 * A mapping is one entry per physical channel of the file:
 *   { channel: number, target: label, source?: label|null, note?: string }
 *
 * `target` is the role that channel *actually* carries (verified by the
 * operator), while `source` records what the file/declaration claimed.  The
 * export step writes output channels in canonical target order.
 *
 * Rules enforced here:
 *   - Every channel must have a target (no implicit default).
 *   - Targets must be unique (no duplicates).
 *   - Every target must be a known label (no fabricated labels).
 *   - Missing channels / out-of-range indexes are reported, never filled in.
 *   - A mapping is never produced automatically from analysis.
 */

export class MappingError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MappingError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Validate mapping entries against a channel count.  Returns the canonical
 * mapping (sorted by channel) or throws a MappingError with a machine
 * readable `code`.  It never repairs an entry.
 */
export function validateMapping(entries, { channelCount = null } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('mapping must be an array');
  if (entries.length === 0) throw new MappingError('empty-mapping', 'mapping is empty');
  if (channelCount !== null && (!Number.isInteger(channelCount) || channelCount <= 0)) {
    throw new TypeError('channelCount must be a positive integer');
  }

  const seenChannels = new Map();
  const seenTargets = new Map();
  const result = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new TypeError('mapping entries must be objects');
    if (!Number.isInteger(entry.channel) || entry.channel < 0) {
      throw new MappingError('invalid-channel', `mapping entry has invalid channel index: ${entry.channel}`, {
        channel: entry.channel,
      });
    }
    if (seenChannels.has(entry.channel)) {
      throw new MappingError('duplicate-channel', `channel ${entry.channel} appears more than once in the mapping`, {
        channel: entry.channel,
      });
    }
    seenChannels.set(entry.channel, true);
    if (channelCount !== null && entry.channel >= channelCount) {
      throw new MappingError(
        'channel-out-of-range',
        `channel index ${entry.channel} is out of range; the file has ${channelCount} channels (0..${channelCount - 1})`,
        { channel: entry.channel, channelCount },
      );
    }
    if (entry.target == null) {
      throw new MappingError(
        'missing-target',
        `channel ${entry.channel} has no target label; an unknown layout cannot be guessed`,
        { channel: entry.channel },
      );
    }
    const target = tryNormaliseLabel(entry.target);
    if (target === null) {
      throw new MappingError(
        'unknown-label',
        `channel ${entry.channel} has an unknown target label: ${entry.target}`,
        { channel: entry.channel, label: String(entry.target) },
      );
    }
    if (seenTargets.has(target)) {
      throw new MappingError(
        'duplicate-target',
        `target ${target} is assigned to channels ${seenTargets.get(target)} and ${entry.channel}; each target must be unique`,
        { target, channels: [seenTargets.get(target), entry.channel] },
      );
    }
    seenTargets.set(target, entry.channel);
    result.push({ channel: entry.channel, target, source: entry.source ?? null, note: entry.note ?? null });
  }

  if (channelCount !== null) {
    if (result.length !== channelCount) {
      throw new MappingError(
        'count-mismatch',
        `mapping has ${result.length} entries but the file has ${channelCount} channels`,
        { mapped: result.length, channelCount },
      );
    }
    const indexes = result.map((entry) => entry.channel).sort((a, b) => a - b);
    for (let expected = 0; expected < channelCount; expected += 1) {
      if (indexes[expected] !== expected) {
        throw new MappingError(
          'missing-channel',
          `channel ${expected} is missing from the mapping; channels must be 0..${channelCount - 1}`,
          { channel: expected, channelCount },
        );
      }
    }
  }
  return result.sort((a, b) => a.channel - b.channel);
}

/**
 * Parse expressions such as:
 *   "FL,FR,FC,LFE,BL,BR"    one target per physical channel, in file order
 *   "0:FL,1:FR,..."         explicit channel index (useful to catch transposed rows)
 *   "FL->FR,FR->FL"         record what the file declared vs what was verified
 */
export function parseMappingExpression(text, channelCount) {
  if (typeof text !== 'string') throw new TypeError('mapping expression must be a string');
  const parts = text.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  if (!parts.length) throw new MappingError('empty-mapping', 'mapping expression is empty');
  const explicit = parts.some((part) => /^[0-9]+\s*:/.test(part));
  if (explicit && !parts.every((part) => /^[0-9]+\s*:/.test(part))) {
    throw new MappingError(
      'mixed-syntax',
      'mapping expression must use either all "index:TARGET" forms or all bare "TARGET" forms',
    );
  }
  const label = (raw, part) => {
    try {
      return normaliseLabel(raw);
    } catch (error) {
      throw new MappingError('unknown-label', `${part}: ${error.message}`, { label: raw });
    }
  };
  const entries = parts.map((part, order) => {
    if (explicit) {
      const match = /^([0-9]+)\s*:\s*(.*)$/.exec(part);
      if (!match) throw new MappingError('invalid-entry', `invalid mapping entry: ${part}`);
      const channel = Number(match[1]);
      const targetText = match[2].trim();
      if (!targetText) throw new MappingError('missing-target', `mapping entry "${part}" has no target label`, { channel });
      return { channel, target: label(targetText, part) };
    }
    let targetText = part;
    let sourceText = null;
    if (part.includes('->')) {
      const [left, right] = part.split('->').map((value) => value.trim());
      if (!left || !right) throw new MappingError('invalid-entry', `invalid mapping entry: ${part}`);
      sourceText = label(left, part);
      targetText = right;
    }
    return { channel: order, target: label(targetText, part), source: sourceText };
  });
  if (channelCount !== null) {
    for (const entry of entries) {
      if (!Number.isInteger(channelCount) || channelCount <= 0) throw new TypeError('channelCount must be a positive integer');
      if (entry.channel >= channelCount) {
        throw new MappingError(
          'channel-out-of-range',
          `channel index ${entry.channel} is out of range; the file has ${channelCount} channels (0..${channelCount - 1})`,
          { channel: entry.channel, channelCount },
        );
      }
    }
  }
  const byChannel = new Map();
  const byTarget = new Map();
  for (const entry of entries) {
    if (byChannel.has(entry.channel)) {
      throw new MappingError('duplicate-channel', `channel index ${entry.channel} is assigned more than once`, {
        channel: entry.channel,
      });
    }
    byChannel.set(entry.channel, entry);
    if (byTarget.has(entry.target)) {
      throw new MappingError(
        'duplicate-target',
        `target ${entry.target} is assigned to channels ${byTarget.get(entry.target)} and ${entry.channel}; each target must be unique`,
        { target: entry.target, channels: [byTarget.get(entry.target), entry.channel] },
      );
    }
    byTarget.set(entry.target, entry.channel);
  }
  if (channelCount !== null && byChannel.size !== channelCount) {
    throw new MappingError(
      'count-mismatch',
      `mapping assigns ${byChannel.size} channels but the file has ${channelCount}`,
      { mapped: byChannel.size, channelCount },
    );
  }
  const result = [];
  for (let channel = 0; channel < channelCount; channel += 1) {
    const entry = byChannel.get(channel);
    if (!entry) throw new MappingError('missing-channel', `channel ${channel} is missing from the mapping`, { channel });
    result.push({ channel, target: entry.target, source: entry.source ?? null, note: null });
  }
  return result;
}

/**
 * Output order chosen by the tool: canonical speaker-mask order of the
 * verified targets.  `sourcePerOutput[outputIndex]` is the input channel
 * that becomes output channel `outputIndex`.
 */
export function outputOrder(mapping) {
  const sorted = [...mapping].sort((a, b) => LABEL_BITS[a.target] - LABEL_BITS[b.target]);
  return {
    labels: sorted.map((entry) => entry.target),
    sourcePerOutput: sorted.map((entry) => entry.channel),
    entries: sorted,
  };
}

import { CODES } from './diagnostic-codes.ts';
import type {
  AttributeModifier,
  Diagnostic,
  EventTarget,
  NormalizedEffect,
  NormalizedEvent,
  NormalizedGroup,
  NormalizedScenario,
  StackCapPolicy,
  StackingMode,
  ValidationResult,
} from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function quote(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

class DiagnosticSink {
  readonly items: Diagnostic[] = [];

  error(code: string, path: string, message: string): void {
    this.items.push({ severity: 'error', code, path, message });
  }

  warning(code: string, path: string, message: string): void {
    this.items.push({ severity: 'warning', code, path, message });
  }

  hasErrors(): boolean {
    return this.items.some((diagnostic) => diagnostic.severity === 'error');
  }
}

/**
 * Validate a raw JSON scenario and normalize it.
 *
 * Returns `scenario: null` when any error diagnostic was produced. Warnings never block
 * simulation; they are returned alongside the normalized scenario.
 */
export function validateScenario(raw: unknown): ValidationResult {
  const sink = new DiagnosticSink();
  if (!isRecord(raw)) {
    sink.error(CODES.SCENARIO_NOT_OBJECT, '$', 'scenario must be a JSON object');
    return { scenario: null, diagnostics: sink.items };
  }

  const attributeNames: string[] = [];
  const baseAttributes = parseBaseAttributes(raw['baseAttributes'], sink, attributeNames);
  const { groups, groupById } = parseGroups(raw['groups'], sink);
  const { effects, effectById } = parseEffects(raw['effects'], sink, attributeNames, groupById);
  const events = parseEvents(raw['events'], sink, effectById, groupById);

  if (sink.hasErrors()) return { scenario: null, diagnostics: sink.items };

  const scenario: NormalizedScenario = {
    baseAttributes,
    attributeNames,
    groups,
    groupById,
    effects,
    effectById,
    events,
  };
  return { scenario, diagnostics: sink.items };
}

// ---------------------------------------------------------------------------

function parseBaseAttributes(
  raw: unknown,
  sink: DiagnosticSink,
  attributeNames: string[],
): Record<string, number> {
  const base: Record<string, number> = {};
  if (!isRecord(raw)) {
    sink.error(CODES.BASE_ATTRIBUTES_NOT_OBJECT, 'baseAttributes', 'baseAttributes must be an object');
    return base;
  }
  for (const [name, value] of Object.entries(raw)) {
    const path = `baseAttributes.${name}`;
    if (!isNonEmptyString(name)) {
      sink.error(CODES.ATTRIBUTE_NAME_EMPTY, path, 'attribute name must be a non-empty string');
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      sink.error(
        CODES.BASE_ATTRIBUTE_NOT_FINITE,
        path,
        `base value for "${name}" must be a finite number (got ${quote(value)})`,
      );
      continue;
    }
    attributeNames.push(name);
    base[name] = value;
  }
  return base;
}

function parseGroups(
  raw: unknown,
  sink: DiagnosticSink,
): { groups: NormalizedGroup[]; groupById: Map<string, NormalizedGroup> } {
  const groups: NormalizedGroup[] = [];
  const groupById = new Map<string, NormalizedGroup>();
  if (!Array.isArray(raw)) {
    sink.error(CODES.GROUPS_NOT_ARRAY, 'groups', 'groups must be an array');
    return { groups, groupById };
  }
  raw.forEach((entry, index) => {
    const path = `groups[${index}]`;
    if (!isRecord(entry)) {
      sink.error(CODES.GROUP_NOT_OBJECT, path, 'group must be an object');
      return;
    }
    const id = entry['id'];
    if (!isNonEmptyString(id)) {
      sink.error(CODES.GROUP_ID_MISSING, `${path}.id`, 'group id must be a non-empty string');
      return;
    }
    if (groupById.has(id)) {
      sink.error(CODES.GROUP_ID_DUPLICATE, `${path}.id`, `duplicate group id "${id}"`);
      return;
    }
    const mode = entry['mode'];
    if (mode !== 'independent' && mode !== 'strongest' && mode !== 'single') {
      sink.error(
        CODES.GROUP_MODE_INVALID,
        `${path}.mode`,
        `group mode must be "independent", "strongest" or "single" (got ${quote(mode)})`,
      );
      return;
    }
    const group: NormalizedGroup = { id, mode: mode as StackingMode };
    groups.push(group);
    groupById.set(id, group);
  });
  return { groups, groupById };
}

function parseEffects(
  raw: unknown,
  sink: DiagnosticSink,
  attributeNames: string[],
  groupById: Map<string, NormalizedGroup>,
): { effects: NormalizedEffect[]; effectById: Map<string, NormalizedEffect> } {
  const effects: NormalizedEffect[] = [];
  const effectById = new Map<string, NormalizedEffect>();
  if (!Array.isArray(raw)) {
    sink.error(CODES.EFFECTS_NOT_ARRAY, 'effects', 'effects must be an array');
    return { effects, effectById };
  }
  raw.forEach((entry, index) => {
    const path = `effects[${index}]`;
    if (!isRecord(entry)) {
      sink.error(CODES.EFFECT_NOT_OBJECT, path, 'effect must be an object');
      return;
    }
    const id = entry['id'];
    if (!isNonEmptyString(id)) {
      sink.error(CODES.EFFECT_ID_MISSING, `${path}.id`, 'effect id must be a non-empty string');
      return;
    }
    if (effectById.has(id)) {
      sink.error(CODES.EFFECT_ID_DUPLICATE, `${path}.id`, `duplicate effect id "${id}"`);
      return;
    }
    const groupId = entry['groupId'];
    if (!isNonEmptyString(groupId) || !groupById.has(groupId)) {
      sink.error(
        CODES.EFFECT_GROUP_UNKNOWN,
        `${path}.groupId`,
        `effect "${id}" references unknown group ${quote(groupId)}`,
      );
      return;
    }
    const source = entry['source'];
    if (!isNonEmptyString(source)) {
      sink.error(CODES.EFFECT_SOURCE_MISSING, `${path}.source`, `effect "${id}" must declare a source`);
      return;
    }
    const durationMs = entry['durationMs'];
    if (!isInteger(durationMs)) {
      sink.error(
        CODES.EFFECT_DURATION_INVALID,
        `${path}.durationMs`,
        `durationMs must be integer milliseconds (got ${quote(durationMs)})`,
      );
      return;
    }
    if (durationMs < 0) {
      sink.error(CODES.EFFECT_DURATION_NEGATIVE, `${path}.durationMs`, 'durationMs must not be negative');
      return;
    }
    if (durationMs === 0) {
      sink.error(
        CODES.EFFECT_DURATION_NON_POSITIVE,
        `${path}.durationMs`,
        'durationMs must be at least 1ms; use a tick-only effect or remove the event instead',
      );
      return;
    }

    let maxStacks = 1;
    if (entry['maxStacks'] !== undefined) {
      const value = entry['maxStacks'];
      if (!isInteger(value) || value < 1) {
        sink.error(
          CODES.EFFECT_STACKS_INVALID,
          `${path}.maxStacks`,
          `maxStacks must be an integer >= 1 (got ${quote(value)})`,
        );
        return;
      }
      maxStacks = value;
    }

    let stackCapPolicy: StackCapPolicy = 'refresh-oldest';
    if (entry['stackCapPolicy'] !== undefined) {
      const value = entry['stackCapPolicy'];
      if (value !== 'refresh-oldest' && value !== 'replace-oldest' && value !== 'ignore') {
        sink.error(
          CODES.EFFECT_STACK_POLICY_INVALID,
          `${path}.stackCapPolicy`,
          `stackCapPolicy must be "refresh-oldest", "replace-oldest" or "ignore" (got ${quote(value)})`,
        );
        return;
      }
      stackCapPolicy = value;
    }

    let rank = 0;
    if (entry['rank'] !== undefined) {
      const value = entry['rank'];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        sink.error(CODES.EFFECT_RANK_INVALID, `${path}.rank`, `rank must be a finite number (got ${quote(value)})`);
        return;
      }
      rank = value;
    }

    const modifiers = parseModifiers(entry['modifiers'], `${path}.modifiers`, attributeNames, sink);
    if (modifiers === null) return;

    let tick: NormalizedEffect['tick'] = null;
    if (entry['tick'] !== undefined) {
      const rawTick = entry['tick'];
      const tickPath = `${path}.tick`;
      if (!isRecord(rawTick)) {
        sink.error(CODES.TICK_NOT_OBJECT, tickPath, 'tick must be an object');
        return;
      }
      const intervalMs = rawTick['intervalMs'];
      if (!isInteger(intervalMs)) {
        sink.error(
          CODES.TICK_INTERVAL_INVALID,
          `${tickPath}.intervalMs`,
          `intervalMs must be integer milliseconds (got ${quote(intervalMs)})`,
        );
        return;
      }
      if (intervalMs <= 0) {
        sink.error(CODES.TICK_INTERVAL_NON_POSITIVE, `${tickPath}.intervalMs`, 'intervalMs must be > 0');
        return;
      }
      let tickModifiers: AttributeModifier[] = [];
      if (rawTick['modifiers'] !== undefined) {
        const parsed = parseModifiers(rawTick['modifiers'], `${tickPath}.modifiers`, attributeNames, sink);
        if (parsed === null) return;
        tickModifiers = parsed;
      }
      if (intervalMs >= durationMs) {
        sink.warning(
          CODES.WARN_TICK_SHORTER_THAN_EFFECT,
          tickPath,
          `first tick (${intervalMs}ms after apply) would land on or after expiry (${durationMs}ms), so no tick fires`,
        );
      }
      tick = { intervalMs, modifiers: tickModifiers };
    }

    const group = groupById.get(groupId)!;
    if (group.mode === 'single' && entry['maxStacks'] !== undefined && maxStacks > 1) {
      sink.warning(
        CODES.WARN_SINGLE_GROUP_MAX_STACKS_IGNORED,
        `${path}.maxStacks`,
        `group "${groupId}" uses single mode, so maxStacks is ignored (effective cap 1)`,
      );
    }

    const label = isNonEmptyString(entry['label']) ? entry['label'] : null;
    const effect: NormalizedEffect = {
      id,
      groupId,
      source,
      durationMs,
      maxStacks,
      stackCapPolicy,
      rank,
      modifiers,
      tick,
      label,
    };
    effects.push(effect);
    effectById.set(id, effect);
  });
  return { effects, effectById };
}

function parseModifiers(
  raw: unknown,
  path: string,
  attributeNames: string[],
  sink: DiagnosticSink,
): AttributeModifier[] | null {
  if (!Array.isArray(raw)) {
    sink.error(CODES.EFFECT_MODIFIERS_NOT_ARRAY, path, 'modifiers must be an array');
    return null;
  }
  const modifiers: AttributeModifier[] = [];
  let failed = false;
  raw.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      sink.error(CODES.MODIFIER_NOT_OBJECT, entryPath, 'modifier must be an object');
      failed = true;
      return;
    }
    const attribute = entry['attribute'];
    if (!isNonEmptyString(attribute)) {
      sink.error(CODES.MODIFIER_ATTRIBUTE_MISSING, `${entryPath}.attribute`, 'attribute must be a non-empty string');
      failed = true;
      return;
    }
    if (!attributeNames.includes(attribute)) {
      sink.error(
        CODES.MODIFIER_ATTRIBUTE_UNKNOWN,
        `${entryPath}.attribute`,
        `attribute "${attribute}" is not declared in baseAttributes`,
      );
      failed = true;
      return;
    }
    const op = entry['op'];
    if (op !== 'add' && op !== 'mul') {
      sink.error(CODES.MODIFIER_OP_INVALID, `${entryPath}.op`, `op must be "add" or "mul" (got ${quote(op)})`);
      failed = true;
      return;
    }
    const value = entry['value'];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      sink.error(CODES.MODIFIER_VALUE_INVALID, `${entryPath}.value`, 'value must be a finite number');
      failed = true;
      return;
    }
    if (op === 'mul' && value < 0) {
      sink.error(CODES.MODIFIER_VALUE_INVALID, `${entryPath}.value`, 'multiplicative value must not be negative');
      failed = true;
      return;
    }
    modifiers.push({ attribute, op, value });
  });
  return failed ? null : modifiers;
}

function parseEvents(
  raw: unknown,
  sink: DiagnosticSink,
  effectById: Map<string, NormalizedEffect>,
  groupById: Map<string, NormalizedGroup>,
): NormalizedEvent[] {
  const events: NormalizedEvent[] = [];
  if (!Array.isArray(raw)) {
    sink.error(CODES.EVENTS_NOT_ARRAY, 'events', 'events must be an array');
    return events;
  }
  raw.forEach((entry, index) => {
    const path = `events[${index}]`;
    if (!isRecord(entry)) {
      sink.error(CODES.EVENT_NOT_OBJECT, path, 'event must be an object');
      return;
    }
    const kind = entry['kind'];
    if (kind !== 'apply' && kind !== 'remove' && kind !== 'clear') {
      sink.error(
        CODES.EVENT_KIND_INVALID,
        `${path}.kind`,
        `event kind must be "apply", "remove" or "clear" (got ${quote(kind)})`,
      );
      return;
    }
    const at = entry['at'];
    if (!isInteger(at)) {
      sink.error(CODES.EVENT_TIME_INVALID, `${path}.at`, `at must be integer milliseconds (got ${quote(at)})`);
      return;
    }
    if (at < 0) {
      sink.error(CODES.EVENT_TIME_NEGATIVE, `${path}.at`, 'at must not be negative');
      return;
    }
    const note = isNonEmptyString(entry['note']) ? entry['note'] : null;
    const eventId = `E${index}`;

    if (kind === 'apply') {
      const effectId = entry['effectId'];
      if (!isNonEmptyString(effectId) || !effectById.has(effectId)) {
        sink.error(
          CODES.EVENT_EFFECT_UNKNOWN,
          `${path}.effectId`,
          `apply references unknown effect ${quote(effectId)}`,
        );
        return;
      }
      let source: string | null = null;
      if (entry['source'] !== undefined) {
        if (!isNonEmptyString(entry['source'])) {
          sink.error(CODES.EVENT_SOURCE_MISSING, `${path}.source`, 'apply source must be a non-empty string');
          return;
        }
        source = entry['source'];
      }
      const effect = effectById.get(effectId)!;
      events.push({
        kind: 'apply',
        at,
        inputIndex: index,
        eventId,
        effect,
        source: source ?? effect.source,
        note,
      });
      return;
    }

    const target = parseTarget(entry, path, kind, effectById, groupById, sink);
    if (target === null) return;

    if (kind === 'remove') {
      const source = entry['source'];
      if (!isNonEmptyString(source)) {
        sink.error(
          CODES.EVENT_SOURCE_MISSING,
          `${path}.source`,
          'remove must name the source whose stacks are removed',
        );
        return;
      }
      events.push({ kind: 'remove', at, inputIndex: index, eventId, target, source, note });
      return;
    }

    let source: string | null = null;
    if (entry['source'] !== undefined) {
      if (!isNonEmptyString(entry['source'])) {
        sink.error(CODES.EVENT_SOURCE_MISSING, `${path}.source`, 'clear source must be a non-empty string');
        return;
      }
      source = entry['source'];
    }
    if ('all' in target) {
      sink.warning(
        CODES.WARN_CLEAR_ALL,
        `${path}.all`,
        'clear-all removes every active layer; confirm this is intended',
      );
    }
    events.push({ kind: 'clear', at, inputIndex: index, eventId, target, source, note });
  });

  return [...events].sort((a, b) => a.at - b.at || a.inputIndex - b.inputIndex);
}

function parseTarget(
  entry: Record<string, unknown>,
  path: string,
  kind: 'remove' | 'clear',
  effectById: Map<string, NormalizedEffect>,
  groupById: Map<string, NormalizedGroup>,
  sink: DiagnosticSink,
): EventTarget | null {
  const effectId = entry['effectId'];
  const groupId = entry['groupId'];
  const all = entry['all'];
  const hasAll = all !== undefined;

  const selectors = Number(effectId !== undefined) + Number(groupId !== undefined) + Number(hasAll);
  if (selectors > 1) {
    sink.error(
      CODES.EVENT_TARGET_AMBIGUOUS,
      path,
      `${kind} must name exactly one of effectId, groupId or all (got ${selectors})`,
    );
    return null;
  }

  if (effectId !== undefined) {
    if (!isNonEmptyString(effectId) || !effectById.has(effectId)) {
      sink.error(
        CODES.EVENT_EFFECT_UNKNOWN,
        `${path}.effectId`,
        `${kind} references unknown effect ${quote(effectId)}`,
      );
      return null;
    }
    return { effectId };
  }

  if (groupId !== undefined) {
    if (!isNonEmptyString(groupId) || !groupById.has(groupId)) {
      sink.error(
        CODES.EVENT_GROUP_UNKNOWN,
        `${path}.groupId`,
        `${kind} references unknown group ${quote(groupId)}`,
      );
      return null;
    }
    return { groupId };
  }

  if (hasAll) {
    if (kind === 'remove') {
      sink.error(
        CODES.EVENT_REMOVE_SCOPE_INVALID,
        `${path}.all`,
        'remove cannot target all; name an effectId or groupId and a source',
      );
      return null;
    }
    if (all !== true) {
      sink.error(
        CODES.EVENT_CLEAR_TARGET_INVALID,
        `${path}.all`,
        'clear all must be `all: true`; `all: false` is not a valid target',
      );
      return null;
    }
    return { all: true };
  }

  if (kind === 'clear') {
    sink.error(
      CODES.EVENT_CLEAR_TARGET_INVALID,
      path,
      'clear must name effectId, groupId or all:true; a source alone is not a target',
    );
    return null;
  }
  sink.error(
    CODES.EVENT_REMOVE_SCOPE_INVALID,
    path,
    'remove must name an effectId or groupId; a source alone is not a target',
  );
  return null;
}

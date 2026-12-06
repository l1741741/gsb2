import type {
  AttributeAudit,
  Diagnostic,
  EventRecord,
  GroupView,
  LayerRef,
  Snapshot,
} from './types.ts';

export interface ReportOptions {
  title?: string;
  /** Attributes to print as a compact value table. Defaults to every snapshot attribute. */
  attributes?: string[];
}

export interface PointReportOptions extends ReportOptions {
  timePoints: number[];
}

interface RunLike {
  events: EventRecord[];
  timePoints: Snapshot[];
}

function pad(value: string | number, width: number): string {
  return String(value).padStart(width, ' ');
}

function fixed(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

function layerLine(layer: LayerRef, action: string): string {
  const label = layer.label === null ? '' : ` "${layer.label}"`;
  return `  ${action.padEnd(9)} ${layer.layerId} ${layer.effectId}${label} group=${layer.groupId} source=${layer.source} rank=${fixed(layer.rank)}`;
}

function contributionText(audit: AttributeAudit): string[] {
  const lines: string[] = [];
  const attributes = Object.keys(audit.values);
  for (const attribute of attributes) {
    const contributions = audit.contributions[attribute] ?? [];
    if (contributions.length === 0) {
      lines.push(`  ${attribute}: no selected layer contributes; value is the base (or 0)`);
      continue;
    }
    const parts = contributions.map((entry) => {
      const sign = entry.op === 'add' ? '+' : '×';
      return `${entry.layer.layerId}(${entry.layer.effectId}/${entry.layer.source}) ${sign}${fixed(entry.value)}`;
    });
    lines.push(`  ${attribute}: ${parts.join(', ')} => ${fixed(audit.values[attribute] ?? 0)}`);
  }
  return lines;
}

function attributeTable(values: Record<string, number>, attributes: string[]): string {
  const names = attributes.length > 0 ? attributes : Object.keys(values);
  if (names.length === 0) return '  (no attributes declared)';
  const width = Math.max(...names.map((name) => name.length));
  return names.map((name) => `  ${name.padEnd(width)} = ${fixed(values[name] ?? 0)}`).join('\n');
}

/**
 * Per-event sheet: one block per engine record, in processing order. Every record says what
 * it removed/added/refreshed, whether a tick fired, and which layers feed the attributes.
 */
export function formatEventReport(run: RunLike, options: ReportOptions = {}): string {
  const lines: string[] = [];
  const title = options.title ?? 'state-effect event report';
  lines.push(`=== ${title} ===`);
  lines.push(
    `events (${run.events.length}) — phases order: expire > remove/clear > apply > tick at the same millisecond`,
  );
  lines.push('');
  for (const record of run.events) {
    lines.push(
      `[${pad(record.seq, 3)}] ${pad(record.at, 6)}ms ${record.phase.padEnd(7)} ${record.eventId ?? '-'}  ${record.summary}`,
    );
    for (const layer of record.removedLayers) lines.push(layerLine(layer, 'removed'));
    for (const layer of record.addedLayers) lines.push(layerLine(layer, 'added'));
    for (const layer of record.refreshedLayers) lines.push(layerLine(layer, 'refreshed'));
    if (record.tick !== null) {
      const tick = record.tick;
      lines.push(
        `  tick      ${tick.layer.layerId} #${tick.tickNumber} ${tick.layer.effectId}/${tick.layer.source} selected=${tick.selected} next=${tick.nextTickAt === null ? 'none' : `${tick.nextTickAt}ms`}`,
      );
      if (tick.pulse !== null) {
        const pulse = tick.pulse;
        const pulses = pulse.modifiers
          .map((modifier) => `${modifier.attribute} ${modifier.op === 'add' ? '+' : '×'}${fixed(modifier.value)}`)
          .join(', ');
        const values = Object.keys(pulse.values)
          .map((name) => `${name}=${fixed(pulse.values[name] ?? 0)}`)
          .join(', ');
        lines.push(`  pulse     ${pulses} => ${values} (one-off, not persisted)`);
      }
    }
    for (const note of record.notes) lines.push(`  note      ${note}`);
    lines.push(
      `  before    ${formatInline(record.attributesBefore)}`,
    );
    lines.push(`  after     ${formatInline(record.attributesAfter)}`);
    const selected = record.auditAfter.selectedLayerIds;
    const suppressed = record.auditAfter.suppressedLayerIds;
    lines.push(`  selected  ${selected.length === 0 ? 'none' : selected.join(', ')}`);
    if (suppressed.length > 0) lines.push(`  suppressed ${suppressed.join(', ')}`);
    lines.push('  contributions:');
    for (const line of contributionText(record.auditAfter)) lines.push(line);
    lines.push('');
  }
  if (run.events.length === 0) lines.push('  (no events processed)');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function formatInline(values: Record<string, number>): string {
  const keys = Object.keys(values);
  if (keys.length === 0) return '(none)';
  return keys.map((key) => `${key}=${fixed(values[key] ?? 0)}`).join(' ');
}

/**
 * Per-time-point sheet for spot reconciliation: attribute values, remaining layers,
 * next tick, and which layer contributed what.
 */
export function formatPointReport(run: RunLike, options: PointReportOptions): string {
  const lines: string[] = [];
  const title = options.title ?? 'state-effect time-point report';
  lines.push(`=== ${title} ===`);
  lines.push('');
  if (run.timePoints.length === 0) {
    lines.push('(no time points requested; pass --at <ms[,ms...]> to inspect states)');
    return lines.join('\n');
  }
  for (const snapshot of run.timePoints) {
    lines.push(`-- t=${snapshot.at}ms --`);
    lines.push('attributes:');
    lines.push(attributeTable(snapshot.attributes, options.attributes ?? []));
    lines.push(
      `next tick: ${
        snapshot.nextTick === null
          ? 'none'
          : `${snapshot.nextTick.at}ms ${snapshot.nextTick.layerId} ${snapshot.nextTick.effectId}/${snapshot.nextTick.source}`
      }`,
    );
    if (snapshot.groups.length === 0) {
      lines.push('groups: (no active layers)');
    } else {
      lines.push('groups:');
      for (const group of snapshot.groups) lines.push(...formatGroup(group));
    }
    lines.push('contributions:');
    for (const line of contributionText(snapshot.audit)) lines.push(line);
    lines.push('');
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function formatGroup(group: GroupView): string[] {
  const lines: string[] = [];
  lines.push(`  group ${group.groupId} (${group.mode})`);
  for (const layer of group.layers) {
    const state = layer.selected ? 'SELECTED' : 'suppressed';
    const tick =
      layer.tickIntervalMs === null
        ? 'no tick'
        : `tick every ${layer.tickIntervalMs}ms, next=${layer.nextTickAt === null ? 'none' : `${layer.nextTickAt}ms`}`;
    const label = layer.label === null ? '' : ` "${layer.label}"`;
    lines.push(
      `    ${layer.layerId} ${layer.effectId}${label} source=${layer.source} ${state} applied=${layer.appliedAt}ms expires=${layer.expiresAt}ms remaining=${layer.remainingMs}ms ticks=${layer.tickCount} ${tick}`,
    );
  }
  for (const stack of group.stacks) {
    lines.push(
      `    stacks: ${stack.effectId}/${stack.source} = ${stack.count}/${stack.maxStacks}`,
    );
  }
  return lines;
}

/** JSON-friendly export used by the CLI. */
export function toJsonReport(run: RunLike, diagnostics: Diagnostic[] = []): string {
  return JSON.stringify({ diagnostics, events: run.events, timePoints: run.timePoints }, null, 2);
}

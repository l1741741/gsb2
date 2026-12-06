import type {
  AttributeAudit,
  AttributeModifier,
  Diagnostic,
  EventRecord,
  GroupView,
  LayerRef,
  LayerView,
  ModifierContribution,
  NextTickView,
  NormalizedEffect,
  NormalizedEvent,
  NormalizedGroup,
  NormalizedScenario,
  PulseView,
  Snapshot,
  StackCount,
  TickView,
} from './types.ts';
import { validateScenario } from './validation.ts';

/**
 * Deterministic simulator.
 *
 * Processing order at one integer millisecond T:
 *   1. expiries of layers whose `expiresAt === T`
 *   2. explicit `remove` and `clear` events at T, in input order
 *   3. `apply` events at T, in input order
 *   4. periodic ticks scheduled at T, in layer creation order
 *
 * A tick never fires at the expiry boundary: the layer is already gone in phase 1.
 * The first tick of a new or refreshed layer is `appliedAt + interval`, and only fires
 * while that timestamp is strictly before `expiresAt`.
 *
 * The simulator keeps an immutable checkpoint after every processed timestamp, so any
 * time in `[0, lastAdvancedTime]` can be inspected without replaying (and snapshots do
 * not depend on how the timeline was split into `advanceTo` calls).
 */

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScenarioError';
  }
}

interface Layer {
  readonly id: string;
  effect: NormalizedEffect;
  readonly source: string;
  appliedAt: number;
  expiresAt: number;
  nextTickAt: number | null;
  tickCount: number;
}

interface Resolution {
  values: Record<string, number>;
  contributions: Record<string, ModifierContribution[]>;
  selectedLayerIds: string[];
  suppressedLayerIds: string[];
}

interface Checkpoint {
  at: number;
  layers: readonly Layer[];
  resolution: Resolution;
}

function round6(value: number): number {
  const scaled = Math.round(value * 1e6) / 1e6;
  return Object.is(scaled, -0) ? 0 : scaled;
}

function refOf(layer: Layer): LayerRef {
  return {
    layerId: layer.id,
    effectId: layer.effect.id,
    groupId: layer.effect.groupId,
    source: layer.source,
    rank: layer.effect.rank,
    label: layer.effect.label,
  };
}

function describeLayer(layer: Layer): string {
  return `${layer.effect.id}[${layer.id}] from "${layer.source}"`;
}

function describeTarget(event: Extract<NormalizedEvent, { kind: 'remove' | 'clear' }>): string {
  if ('all' in event.target) return 'all active layers';
  if ('effectId' in event.target) return `effect "${event.target.effectId}"`;
  return `group "${event.target.groupId}"`;
}

export class Simulation {
  readonly scenario: NormalizedScenario;
  private readonly active = new Map<string, Layer>();
  private readonly records: EventRecord[] = [];
  private readonly checkpoints: Checkpoint[] = [];
  private readonly initialCheckpoint: Checkpoint;
  private readonly scripted: NormalizedEvent[];
  private cursor = 0;
  private layerCounter = 0;
  private recordCounter = 0;
  private advancedTo = 0;

  constructor(scenario: NormalizedScenario) {
    this.scenario = scenario;
    this.scripted = scenario.events;
    this.initialCheckpoint = {
      at: -1,
      layers: [],
      resolution: this.resolve([]),
    };
    this.checkpoints.push(this.initialCheckpoint);
  }

  /** Latest time processed. */
  get currentTime(): number {
    return this.advancedTo;
  }

  /** Every record produced so far, in processing order. */
  get eventRecords(): readonly EventRecord[] {
    return this.records;
  }

  /**
   * Process all events with timestamp <= timeMs (integer, non-decreasing).
   * Returns the records produced by this call. The concatenation of records across
   * any sequence of calls is identical to one call to the largest timestamp.
   */
  advanceTo(timeMs: number): EventRecord[] {
    if (!Number.isInteger(timeMs)) {
      throw new ScenarioError(`advanceTo requires an integer millisecond (got ${timeMs})`);
    }
    if (timeMs < 0) throw new ScenarioError(`advanceTo requires a non-negative time (got ${timeMs})`);
    if (timeMs < this.advancedTo) {
      throw new ScenarioError(`time cannot move backwards: already at ${this.advancedTo}ms, got ${timeMs}ms`);
    }
    const produced: EventRecord[] = [];
    while (true) {
      const at = this.nextTimestamp();
      if (at === null || at > timeMs) break;
      this.processTimestamp(at, produced);
    }
    this.advancedTo = timeMs;
    return produced;
  }

  /** Process every event until no scheduled expiry, tick or scripted event remains. */
  advanceToEnd(): EventRecord[] {
    const produced: EventRecord[] = [];
    while (true) {
      const at = this.nextTimestamp();
      if (at === null) break;
      this.processTimestamp(at, produced);
    }
    return produced;
  }

  /** Snapshot of attributes, layers and next tick at `timeMs` (requires `advanceTo(timeMs)` first). */
  snapshot(timeMs: number): Snapshot {
    if (!Number.isInteger(timeMs) || timeMs < 0) {
      throw new ScenarioError(`snapshot requires a non-negative integer millisecond (got ${timeMs})`);
    }
    if (timeMs > this.advancedTo) {
      throw new ScenarioError(
        `snapshot at ${timeMs}ms requested but simulation has only advanced to ${this.advancedTo}ms`,
      );
    }
    const checkpoint = this.checkpointAt(timeMs);
    return this.buildSnapshot(checkpoint, timeMs);
  }

  /** Advance to `timeMs` and snapshot, returning both. */
  viewAt(timeMs: number): { events: EventRecord[]; snapshot: Snapshot } {
    const events = this.advanceTo(timeMs);
    return { events, snapshot: this.snapshot(timeMs) };
  }

  // -------------------------------------------------------------------------

  private nextTimestamp(): number | null {
    let best: number | null = null;
    const nextScripted = this.scripted[this.cursor];
    if (nextScripted !== undefined) best = nextScripted.at;
    for (const layer of this.active.values()) {
      if (best === null || layer.expiresAt < best) best = layer.expiresAt;
      if (layer.nextTickAt !== null && (best === null || layer.nextTickAt < best)) best = layer.nextTickAt;
    }
    return best;
  }

  private processTimestamp(at: number, produced: EventRecord[]): void {
    // Phase 1: expiries.
    for (const layer of this.layersInOrder().filter((candidate) => candidate.expiresAt === at)) {
      this.active.delete(layer.id);
      const record = this.beginRecord('expire', at, null, `expired ${describeLayer(layer)}`);
      record.removedLayers.push(refOf(layer));
      record.notes.push(`layer ${layer.id} was active ${layer.appliedAt}..${layer.expiresAt}ms`);
      this.finishRecord(record, produced);
    }

    // Phase 2: remove and clear, interleaved by input order.
    const scriptedHere: NormalizedEvent[] = [];
    while (true) {
      const event = this.scripted[this.cursor];
      if (event === undefined || event.at !== at) break;
      scriptedHere.push(event);
      this.cursor += 1;
    }
    for (const event of scriptedHere) {
      if (event.kind === 'apply') continue;
      this.applyRemoveOrClear(event, at, produced);
    }

    // Phase 3: applies, in input order.
    for (const event of scriptedHere) {
      if (event.kind !== 'apply') continue;
      this.applyApply(event, at, produced);
    }

    // Phase 4: ticks still alive after the phases above.
    for (const layer of this.layersInOrder()) {
      if (layer.nextTickAt === at && layer.expiresAt > at) {
        this.fireTick(layer, at, produced);
      }
    }

    const checkpointLayers = this.layersInOrder().map((layer) => ({
      ...layer,
      effect: layer.effect,
    }));
    this.checkpoints.push({
      at,
      layers: checkpointLayers,
      resolution: this.resolve(checkpointLayers),
    });
    // Processing this timestamp is itself an advance; keeps snapshots valid after advanceToEnd().
    if (at > this.advancedTo) this.advancedTo = at;
  }

  private layersInOrder(): Layer[] {
    return [...this.active.values()].sort((a, b) => layerOrdinal(a) - layerOrdinal(b));
  }

  // -------------------------------------------------------------------------
  // Scripted events
  // -------------------------------------------------------------------------

  private applyRemoveOrClear(event: Extract<NormalizedEvent, { kind: 'remove' | 'clear' }>, at: number, produced: EventRecord[]): void {
    const record = this.beginRecord(
      event.kind,
      at,
      event.eventId,
      `${event.kind} ${describeTarget(event)}`,
    );
    if (event.note !== null) record.notes.push(`designer note: ${event.note}`);

    const matches: Layer[] = [];
    for (const layer of this.layersInOrder()) {
      if (!this.matchesTarget(layer, event)) continue;
      if (event.kind === 'remove' && layer.source !== event.source) continue;
      if (event.kind === 'clear' && event.source !== null && layer.source !== event.source) continue;
      matches.push(layer);
    }
    for (const layer of matches) {
      this.active.delete(layer.id);
      record.removedLayers.push(refOf(layer));
      record.notes.push(`removed layer ${layer.id} (${layer.effect.id} from "${layer.source}")`);
    }
    if (matches.length === 0) {
      record.notes.push(
        event.kind === 'remove'
          ? `no active layer of ${describeTarget(event)} from source "${event.source}"`
          : `no active layer matched ${describeTarget(event)}`,
      );
    }
    this.finishRecord(record, produced);
  }

  private matchesTarget(
    layer: Layer,
    event: Extract<NormalizedEvent, { kind: 'remove' | 'clear' }>,
  ): boolean {
    if ('all' in event.target) return true;
    if ('effectId' in event.target) return layer.effect.id === event.target.effectId;
    return layer.effect.groupId === event.target.groupId;
  }

  private applyApply(
    event: Extract<NormalizedEvent, { kind: 'apply' }>,
    at: number,
    produced: EventRecord[],
  ): void {
    const effect = event.effect;
    const source = event.source;
    const group = this.scenario.groupById.get(effect.groupId)!;
    const record = this.beginRecord(
      'apply',
      at,
      event.eventId,
      `apply ${effect.id} from "${source}"`,
    );
    if (event.note !== null) record.notes.push(`designer note: ${event.note}`);

    if (group.mode === 'single') {
      // Only one layer may remain in the group. A same effect+source application
      // refreshes that layer; anything else is replaced.
      const others = this.layersInOrder().filter(
        (layer) => layer.effect.groupId === group.id && !(layer.effect.id === effect.id && layer.source === source),
      );
      for (const layer of others) {
        this.active.delete(layer.id);
        record.removedLayers.push(refOf(layer));
        record.notes.push(`single-mode group "${group.id}" replaced ${layer.id}`);
      }
      const same = this.layersInOrder().find(
        (layer) => layer.effect.id === effect.id && layer.source === source,
      );
      if (same !== undefined) {
        this.refreshLayer(same, effect, at);
        record.refreshedLayers.push(refOf(same));
        record.notes.push(`refreshed ${same.id}: new expiry ${same.expiresAt}ms, next tick ${describeNextTick(same)}`);
      } else {
        const layer = this.createLayer(effect, source, at);
        record.addedLayers.push(refOf(layer));
        record.notes.push(`added ${layer.id}: expires ${layer.expiresAt}ms, next tick ${describeNextTick(layer)}`);
      }
      this.finishRecord(record, produced);
      return;
    }

    const stacks = this.layersInOrder().filter(
      (layer) => layer.effect.id === effect.id && layer.source === source,
    );
    if (stacks.length >= effect.maxStacks) {
      const oldest = stacks[0]!;
      if (effect.stackCapPolicy === 'ignore') {
        record.notes.push(
          `stack cap ${effect.maxStacks} reached for ${effect.id} from "${source}"; application ignored`,
        );
        this.finishRecord(record, produced);
        return;
      }
      if (effect.stackCapPolicy === 'replace-oldest') {
        this.active.delete(oldest.id);
        record.removedLayers.push(refOf(oldest));
        const layer = this.createLayer(effect, source, at);
        record.addedLayers.push(refOf(layer));
        record.notes.push(
          `stack cap ${effect.maxStacks} reached for ${effect.id} from "${source}"; replaced oldest ${oldest.id}`,
        );
        record.notes.push(`added ${layer.id}: expires ${layer.expiresAt}ms, next tick ${describeNextTick(layer)}`);
        this.finishRecord(record, produced);
        return;
      }
      // refresh-oldest: refresh the oldest stack, keeping the stack count stable.
      this.refreshLayer(oldest, effect, at);
      record.refreshedLayers.push(refOf(oldest));
      record.notes.push(
        `stack cap ${effect.maxStacks} reached for ${effect.id} from "${source}"; refreshed oldest ${oldest.id}`,
      );
      record.notes.push(`new expiry ${oldest.expiresAt}ms, next tick ${describeNextTick(oldest)}`);
      this.finishRecord(record, produced);
      return;
    }

    const layer = this.createLayer(effect, source, at);
    record.addedLayers.push(refOf(layer));
    record.notes.push(`added ${layer.id}: expires ${layer.expiresAt}ms, next tick ${describeNextTick(layer)}`);
    if (group.mode === 'strongest') {
      const winner = this.strongestWinner(group);
      record.notes.push(
        `strongest in "${group.id}" is currently ${
          winner === null ? 'none' : `${winner.effect.id} from "${winner.source}"`
        }`,
      );
    }
    this.finishRecord(record, produced);
  }

  private createLayer(effect: NormalizedEffect, source: string, at: number): Layer {
    this.layerCounter += 1;
    const layer: Layer = {
      id: `L${this.layerCounter}`,
      effect,
      source,
      appliedAt: at,
      expiresAt: at + effect.durationMs,
      nextTickAt: effect.tick === null ? null : at + effect.tick.intervalMs,
      tickCount: 0,
    };
    if (layer.nextTickAt !== null && layer.nextTickAt >= layer.expiresAt) layer.nextTickAt = null;
    this.active.set(layer.id, layer);
    return layer;
  }

  private refreshLayer(layer: Layer, effect: NormalizedEffect, at: number): void {
    layer.effect = effect;
    layer.appliedAt = at;
    layer.expiresAt = at + effect.durationMs;
    layer.tickCount = 0;
    layer.nextTickAt = effect.tick === null ? null : at + effect.tick.intervalMs;
    if (layer.nextTickAt !== null && layer.nextTickAt >= layer.expiresAt) layer.nextTickAt = null;
  }

  private fireTick(layer: Layer, at: number, produced: EventRecord[]): void {
    const tickDef = layer.effect.tick!;
    const resolution = this.resolve(this.layersInOrder());
    const selected = resolution.selectedLayerIds.includes(layer.id);
    layer.tickCount += 1;
    const pulse: PulseView | null =
      tickDef.modifiers.length === 0
        ? null
        : { modifiers: tickDef.modifiers.map((modifier) => ({ ...modifier })), values: pulseValues(tickDef.modifiers, resolution.values, this.scenario.baseAttributes) };

    const record = this.beginRecord(
      'tick',
      at,
      null,
      `tick #${layer.tickCount} of ${describeLayer(layer)}`,
    );
    const next = at + tickDef.intervalMs;
    layer.nextTickAt = next < layer.expiresAt ? next : null;
    const tick: TickView = {
      tickNumber: layer.tickCount,
      layer: refOf(layer),
      selected,
      nextTickAt: layer.nextTickAt,
      pulse,
    };
    record.tick = tick;
    record.notes.push(
      selected
        ? `layer ${layer.id} is selected; it contributes to the attribute values`
        : `layer ${layer.id} is suppressed by group mode; this tick does not change attributes`,
    );
    record.notes.push(
      layer.nextTickAt === null
        ? `no further tick before expiry at ${layer.expiresAt}ms`
        : `next tick at ${layer.nextTickAt}ms`,
    );
    this.finishRecord(record, produced);
  }

  // -------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------

  private resolve(activeLayers: readonly Layer[]): Resolution {
    const values: Record<string, number> = {};
    const contributions: Record<string, ModifierContribution[]> = {};
    for (const name of this.scenario.attributeNames) {
      values[name] = this.scenario.baseAttributes[name] ?? 0;
      contributions[name] = [];
    }

    const ordered = [...activeLayers].sort((a, b) => layerOrdinal(a) - layerOrdinal(b));
    const selectedIds = new Set<string>();

    for (const group of this.scenario.groups) {
      const inGroup = ordered.filter((layer) => layer.effect.groupId === group.id);
      if (inGroup.length === 0) continue;
      for (const layer of this.selectGroup(group, inGroup)) selectedIds.add(layer.id);
    }

    const selected = ordered.filter((layer) => selectedIds.has(layer.id));

    // Additive pass, then multiplicative pass; both in layer creation order.
    for (const layer of selected) {
      for (const modifier of layer.effect.modifiers) {
        if (modifier.op !== 'add') continue;
        values[modifier.attribute] = (values[modifier.attribute] ?? 0) + modifier.value;
        contributions[modifier.attribute]!.push({
          layer: refOf(layer),
          op: 'add',
          value: modifier.value,
        });
      }
    }
    for (const layer of selected) {
      for (const modifier of layer.effect.modifiers) {
        if (modifier.op !== 'mul') continue;
        values[modifier.attribute] = (values[modifier.attribute] ?? 0) * modifier.value;
        contributions[modifier.attribute]!.push({
          layer: refOf(layer),
          op: 'mul',
          value: modifier.value,
        });
      }
    }
    for (const name of this.scenario.attributeNames) values[name] = round6(values[name] ?? 0);

    return {
      values,
      contributions,
      selectedLayerIds: selected.map((layer) => layer.id),
      suppressedLayerIds: ordered.filter((layer) => !selectedIds.has(layer.id)).map((layer) => layer.id),
    };
  }

  private selectGroup(group: NormalizedGroup, layers: Layer[]): Layer[] {
    if (group.mode === 'independent') return layers;
    if (group.mode === 'single') {
      // Only one layer should exist; select the most recently refreshed/applied one.
      let winner = layers[0]!;
      for (const layer of layers) {
        if (layer.appliedAt > winner.appliedAt) winner = layer;
        else if (layer.appliedAt === winner.appliedAt && layerOrdinal(layer) > layerOrdinal(winner)) winner = layer;
      }
      return [winner];
    }
    // strongest: pick one (effect, source) stack group: highest rank, then most recently
    // applied, then lexicographically smallest source and effect id for a stable tie-break.
    const winner = this.strongestStackGroup(layers);
    return layers.filter((layer) => layer.effect.id === winner.effect.id && layer.source === winner.source);
  }

  private strongestWinner(group: NormalizedGroup): Layer | null {
    const layers = this.layersInOrder().filter((layer) => layer.effect.groupId === group.id);
    if (layers.length === 0) return null;
    const winner = this.strongestStackGroup(layers);
    return layers.find((layer) => layer.effect.id === winner.effect.id && layer.source === winner.source) ?? null;
  }

  private strongestStackGroup(layers: Layer[]): Layer {
    const groups = new Map<string, Layer[]>();
    for (const layer of layers) {
      const key = `${layer.effect.id}\u0000${layer.source}`;
      const bucket = groups.get(key);
      if (bucket === undefined) groups.set(key, [layer]);
      else bucket.push(layer);
    }
    let best: Layer[] | null = null;
    for (const bucket of groups.values()) {
      const representative = bucket[0]!;
      const latest = Math.max(...bucket.map((layer) => layer.appliedAt));
      if (best === null || this.beats(representative, latest, best)) best = bucket;
    }
    return best![0]!;
  }

  private beats(candidate: Layer, latestAppliedAt: number, incumbent: Layer[]): boolean {
    const current = incumbent[0]!;
    if (candidate.effect.rank !== current.effect.rank) return candidate.effect.rank > current.effect.rank;
    const incumbentLatest = Math.max(...incumbent.map((layer) => layer.appliedAt));
    if (latestAppliedAt !== incumbentLatest) return latestAppliedAt > incumbentLatest;
    if (candidate.source !== current.source) return candidate.source < current.source;
    return candidate.effect.id < current.effect.id;
  }

  // -------------------------------------------------------------------------
  // Records and snapshots
  // -------------------------------------------------------------------------

  private beginRecord(
    phase: EventRecord['phase'],
    at: number,
    eventId: string | null,
    summary: string,
  ): EventRecord {
    this.recordCounter += 1;
    const before = this.resolve(this.layersInOrder());
    return {
      seq: this.recordCounter,
      at,
      phase,
      eventId,
      summary,
      removedLayers: [],
      addedLayers: [],
      refreshedLayers: [],
      tick: null,
      attributesBefore: { ...before.values },
      attributesAfter: {},
      auditAfter: {
        values: {},
        contributions: {},
        selectedLayerIds: [],
        suppressedLayerIds: [],
      },
      notes: [],
    };
  }

  private finishRecord(record: EventRecord, produced: EventRecord[]): void {
    const after = this.resolve(this.layersInOrder());
    record.attributesAfter = { ...after.values };
    record.auditAfter = {
      values: { ...after.values },
      contributions: after.contributions,
      selectedLayerIds: after.selectedLayerIds,
      suppressedLayerIds: after.suppressedLayerIds,
    };
    this.records.push(record);
    produced.push(record);
  }

  private checkpointAt(timeMs: number): Checkpoint {
    let found = this.initialCheckpoint;
    for (const checkpoint of this.checkpoints) {
      if (checkpoint.at <= timeMs) found = checkpoint;
      else break;
    }
    return found;
  }

  private buildSnapshot(checkpoint: Checkpoint, timeMs: number): Snapshot {
    const layerViews = new Map<number, LayerView>();
    const selectedIds = new Set(checkpoint.resolution.selectedLayerIds);
    for (const layer of checkpoint.layers) {
      layerViews.set(layerOrdinal(layer), {
        ...refOf(layer),
        appliedAt: layer.appliedAt,
        expiresAt: layer.expiresAt,
        remainingMs: layer.expiresAt - timeMs,
        tickIntervalMs: layer.effect.tick?.intervalMs ?? null,
        nextTickAt: layer.nextTickAt,
        tickCount: layer.tickCount,
        selected: selectedIds.has(layer.id),
      });
    }

    const groups: GroupView[] = [];
    for (const group of this.scenario.groups) {
      const inGroup = checkpoint.layers.filter((layer) => layer.effect.groupId === group.id);
      if (inGroup.length === 0) continue;
      const layers = inGroup
        .map((layer) => layerViews.get(layerOrdinal(layer))!)
        .sort((a, b) => a.appliedAt - b.appliedAt || a.layerId.localeCompare(b.layerId));
      const stacks: StackCount[] = [];
      for (const layer of inGroup) {
        const existing = stacks.find(
          (stack) => stack.effectId === layer.effect.id && stack.source === layer.source,
        );
        if (existing !== undefined) existing.count += 1;
        else
          stacks.push({
            effectId: layer.effect.id,
            source: layer.source,
            count: 1,
            maxStacks: group.mode === 'single' ? 1 : layer.effect.maxStacks,
          });
      }
      groups.push({
        groupId: group.id,
        mode: group.mode,
        selectedLayerIds: layers.filter((layer) => layer.selected).map((layer) => layer.layerId),
        suppressedLayerIds: layers.filter((layer) => !layer.selected).map((layer) => layer.layerId),
        layers,
        stacks,
      });
    }

    let nextTick: NextTickView | null = null;
    for (const layer of checkpoint.layers) {
      if (layer.nextTickAt === null) continue;
      if (nextTick === null || layer.nextTickAt < nextTick.at) {
        nextTick = {
          at: layer.nextTickAt,
          layerId: layer.id,
          effectId: layer.effect.id,
          groupId: layer.effect.groupId,
          source: layer.source,
        };
      }
    }

    const audit: AttributeAudit = {
      values: { ...checkpoint.resolution.values },
      contributions: checkpoint.resolution.contributions,
      selectedLayerIds: checkpoint.resolution.selectedLayerIds,
      suppressedLayerIds: checkpoint.resolution.suppressedLayerIds,
    };

    return {
      at: timeMs,
      attributes: { ...checkpoint.resolution.values },
      audit,
      groups,
      nextTick,
    };
  }
}

function layerOrdinal(layer: Layer): number {
  return Number(layer.id.slice(1));
}

function describeNextTick(layer: Layer): string {
  return layer.nextTickAt === null ? 'none' : `${layer.nextTickAt}ms`;
}

function pulseValues(
  modifiers: AttributeModifier[],
  current: Record<string, number>,
  base: Record<string, number>,
): Record<string, number> {
  const running: Record<string, number> = {};
  for (const name of Object.keys(current)) running[name] = current[name] ?? base[name] ?? 0;
  for (const modifier of modifiers) {
    if (modifier.op === 'add') running[modifier.attribute] = (running[modifier.attribute] ?? 0) + modifier.value;
  }
  for (const modifier of modifiers) {
    if (modifier.op === 'mul') running[modifier.attribute] = (running[modifier.attribute] ?? 0) * modifier.value;
  }
  const out: Record<string, number> = {};
  for (const name of Object.keys(current)) out[name] = round6(running[name] ?? 0);
  return out;
}

export interface RunOptions {
  /** Times to snapshot; sorted and deduplicated internally. Must be integer >= 0. */
  timePoints?: number[];
}

export interface RunResult {
  scenario: NormalizedScenario;
  diagnostics: Diagnostic[];
  events: EventRecord[];
  timePoints: Snapshot[];
}

/**
 * Validate and simulate in one call, selecting the records and snapshots requested.
 * The simulation advances only as far as the largest requested time point (or the last
 * scheduled event when no time points are given), so the report contains no invented
 * future state.
 */
export function runScenario(raw: unknown, options: RunOptions = {}): RunResult {
  const validation = validateScenario(raw);
  if (validation.scenario === null) {
    throw new ScenarioError(
      `scenario is invalid:\n${validation.diagnostics
        .filter((diagnostic) => diagnostic.severity === 'error')
        .map((diagnostic) => `  [${diagnostic.code}] ${diagnostic.path}: ${diagnostic.message}`)
        .join('\n')}`,
    );
  }
  return runValidated(validation.scenario, validation.diagnostics, options);
}

export function runValidated(
  scenario: NormalizedScenario,
  diagnostics: RunResult['diagnostics'],
  options: RunOptions = {},
): RunResult {
  const times = [...new Set(options.timePoints ?? [])].sort((a, b) => a - b);
  for (const time of times) {
    if (!Number.isInteger(time) || time < 0) {
      throw new ScenarioError(`time points must be non-negative integer milliseconds (got ${time})`);
    }
  }
  const simulation = new Simulation(scenario);
  const timePoints: Snapshot[] = [];
  const lastRequested = times.at(-1) ?? 0;
  // Snapshot at every requested time, then complete the event work sheet through the
  // scenario's natural end (last expiry/tick). A time point filters snapshots, not events.
  simulation.advanceTo(lastRequested);
  simulation.advanceToEnd();
  for (const time of times) timePoints.push(simulation.snapshot(time));
  return { scenario, diagnostics, events: [...simulation.eventRecords], timePoints };
}

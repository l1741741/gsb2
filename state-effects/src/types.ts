/**
 * Public scenario schema and normalized internal shapes for the state-effect simulator.
 * All times are integer milliseconds; attribute values are finite numbers.
 */

export type StackingMode = 'independent' | 'strongest' | 'single';

/** Behaviour when a (effect, source) pair is already at `maxStacks`. */
export type StackCapPolicy = 'refresh-oldest' | 'replace-oldest' | 'ignore';

export type AttributeOp = 'add' | 'mul';

export interface AttributeModifier {
  attribute: string;
  op: AttributeOp;
  value: number;
}

export interface TickDefinition {
  intervalMs: number;
  /** Instantaneous pulse modifiers: reported but never persisted. */
  modifiers?: AttributeModifier[];
}

export interface EffectDefinition {
  id: string;
  groupId: string;
  source: string;
  durationMs: number;
  /** Cap on stacks per (effect, source). Defaults to 1. Ignored in `single` groups. */
  maxStacks?: number;
  /** At the cap: refresh the oldest stack (default), replace it, or ignore the application. */
  stackCapPolicy?: StackCapPolicy;
  /** Strength used by `strongest` groups; higher wins. Defaults to 0. */
  rank?: number;
  modifiers: AttributeModifier[];
  tick?: TickDefinition;
  label?: string;
}

export interface GroupDefinition {
  id: string;
  /** independent = every source contributes; strongest = best rank only; single = newest only. */
  mode: StackingMode;
}

export type ScenarioEvent =
  | { kind: 'apply'; at: number; effectId: string; source?: string; note?: string }
  | {
      kind: 'remove';
      at: number;
      effectId?: string;
      groupId?: string;
      source: string;
      note?: string;
    }
  | {
      kind: 'clear';
      at: number;
      effectId?: string;
      groupId?: string;
      all?: boolean;
      source?: string;
      note?: string;
    };

export interface ScenarioDefinition {
  version?: number;
  baseAttributes: Record<string, number>;
  groups: GroupDefinition[];
  effects: EffectDefinition[];
  events: ScenarioEvent[];
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export type Severity = 'error' | 'warning';

export interface Diagnostic {
  severity: Severity;
  code: string;
  /** JSON-path-like location, e.g. `effects[2].durationMs` or `events[3].target`. */
  path: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Normalized scenario used by the engine
// ---------------------------------------------------------------------------

export interface NormalizedTick {
  intervalMs: number;
  modifiers: AttributeModifier[];
}

export interface NormalizedEffect {
  id: string;
  groupId: string;
  source: string;
  durationMs: number;
  maxStacks: number;
  stackCapPolicy: StackCapPolicy;
  rank: number;
  modifiers: AttributeModifier[];
  tick: NormalizedTick | null;
  label: string | null;
}

export interface NormalizedGroup {
  id: string;
  mode: StackingMode;
}

export type EventTarget = { effectId: string } | { groupId: string } | { all: true };

export type NormalizedEvent =
  | {
      kind: 'apply';
      at: number;
      inputIndex: number;
      eventId: string;
      effect: NormalizedEffect;
      source: string;
      note: string | null;
    }
  | {
      kind: 'remove';
      at: number;
      inputIndex: number;
      eventId: string;
      target: EventTarget;
      source: string;
      note: string | null;
    }
  | {
      kind: 'clear';
      at: number;
      inputIndex: number;
      eventId: string;
      target: EventTarget;
      /** When set, the clear only removes layers from this source. */
      source: string | null;
      note: string | null;
    };

export interface NormalizedScenario {
  baseAttributes: Record<string, number>;
  attributeNames: string[];
  groups: NormalizedGroup[];
  groupById: Map<string, NormalizedGroup>;
  effects: NormalizedEffect[];
  effectById: Map<string, NormalizedEffect>;
  events: NormalizedEvent[];
}

export interface ValidationResult {
  scenario: NormalizedScenario | null;
  diagnostics: Diagnostic[];
}

// ---------------------------------------------------------------------------
// Simulation reports
// ---------------------------------------------------------------------------

export interface LayerRef {
  layerId: string;
  effectId: string;
  groupId: string;
  source: string;
  rank: number;
  label: string | null;
}

export interface LayerView extends LayerRef {
  appliedAt: number;
  expiresAt: number;
  remainingMs: number;
  tickIntervalMs: number | null;
  nextTickAt: number | null;
  tickCount: number;
  selected: boolean;
}

export interface StackCount {
  effectId: string;
  source: string;
  count: number;
  /** Effective cap: 1 for `single` groups, otherwise `maxStacks`. */
  maxStacks: number;
}

export interface GroupView {
  groupId: string;
  mode: StackingMode;
  selectedLayerIds: string[];
  suppressedLayerIds: string[];
  layers: LayerView[];
  stacks: StackCount[];
}

export interface ModifierContribution {
  layer: LayerRef;
  op: AttributeOp;
  value: number;
}

export interface AttributeAudit {
  /** Final value per declared attribute, rounded to 6 decimals. */
  values: Record<string, number>;
  /** Which selected layers contributed to each attribute. */
  contributions: Record<string, ModifierContribution[]>;
  selectedLayerIds: string[];
  suppressedLayerIds: string[];
}

export interface NextTickView {
  at: number;
  layerId: string;
  effectId: string;
  groupId: string;
  source: string;
}

export interface Snapshot {
  at: number;
  attributes: Record<string, number>;
  audit: AttributeAudit;
  groups: GroupView[];
  nextTick: NextTickView | null;
}

export interface PulseView {
  modifiers: AttributeModifier[];
  /** Value computed against the persisted attributes at the instant before the tick. */
  values: Record<string, number>;
}

export interface TickView {
  tickNumber: number;
  layer: LayerRef;
  selected: boolean;
  nextTickAt: number | null;
  /** Present only when the effect's tick declares pulse modifiers. */
  pulse: PulseView | null;
}

export interface EventRecord {
  /** 0-based report ordinal. */
  seq: number;
  at: number;
  phase: 'expire' | 'remove' | 'clear' | 'apply' | 'tick';
  /** Input event id (E0, E1, ...) for scripted phases, otherwise null. */
  eventId: string | null;
  summary: string;
  removedLayers: LayerRef[];
  addedLayers: LayerRef[];
  refreshedLayers: LayerRef[];
  tick: TickView | null;
  attributesBefore: Record<string, number>;
  attributesAfter: Record<string, number>;
  auditAfter: AttributeAudit;
  notes: string[];
}

export interface TimelineResult {
  events: EventRecord[];
  timePoints: Snapshot[];
}

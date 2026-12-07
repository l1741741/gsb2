import { applyLayoutOps, describeOp, groupById, itemById, parseLayout } from './layout.ts';
import {
  clamp,
  compareRank,
  computeScrollMetrics,
  isForward,
  scoreCandidate,
  squaredDistance,
} from './geometry.ts';
import type {
  CandidateScore,
  Direction,
  FocusState,
  InputEvent,
  IneligibleReason,
  KeyEvent,
  KeyName,
  LayoutEvent,
  LayoutInspection,
  NormalizedFocusable,
  Rect,
  RestoreCandidateScore,
  RestoreOutcome,
  RuntimeLayout,
  ScrollState,
  StepReason,
  StepResult,
} from './types.ts';

interface ScrollOffset {
  x: number;
  y: number;
}

/** What the engine remembers about the last focused item, independent of layout edits. */
export interface FocusMemory {
  itemId: string;
  groupId: string;
  /** Item rect in group content space at the moment it was focused. */
  localRect: Rect;
}

export interface EngineState {
  layout: RuntimeLayout;
  layoutRevision: number;
  focusItemId: string | null;
  overlayOpen: boolean;
  /** Focus at the instant the confirm layer opened. */
  savedFocus: FocusMemory | null;
  /** Latest focus memory, used when a layout update removes the focused item. */
  focusMemory: FocusMemory | null;
  scrolls: Record<string, ScrollOffset>;
}

export interface AdvanceResult {
  state: EngineState;
  reason: StepReason;
  error: string | null;
}

const KEY_NAMES: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right', 'accept', 'back']);

export function isKeyName(value: unknown): value is KeyName {
  return typeof value === 'string' && KEY_NAMES.has(value);
}

export function eligibility(
  layout: RuntimeLayout,
  itemId: string,
  layerGroupId: string | null,
): { eligible: boolean; reason: IneligibleReason | null } {
  const item = itemById(layout, itemId);
  if (!item) return { eligible: false, reason: 'missing' };
  const group = groupById(layout, item.groupId);
  if (!group) return { eligible: false, reason: 'missing' };
  if (layerGroupId !== null && item.groupId !== layerGroupId) {
    return { eligible: false, reason: 'outside-layer' };
  }
  // The confirm layer's items only exist while the layer is open. Without this,
  // closing the layer would leave its buttons competing for direction focus.
  if (layerGroupId === null && layout.overlay !== null && item.groupId === layout.overlay.groupId) {
    return { eligible: false, reason: 'layer-closed' };
  }
  if (!group.visible) return { eligible: false, reason: 'group-hidden' };
  if (group.disabled) return { eligible: false, reason: 'group-disabled' };
  if (!item.visible) return { eligible: false, reason: 'hidden' };
  if (item.disabled) return { eligible: false, reason: 'disabled' };
  return { eligible: true, reason: null };
}

export function pageRectOf(
  layout: RuntimeLayout,
  item: NormalizedFocusable,
  offset: ScrollOffset = { x: 0, y: 0 },
): Rect {
  const group = groupById(layout, item.groupId);
  const originX = group ? group.rect.x : 0;
  const originY = group ? group.rect.y : 0;
  return {
    x: originX + item.rect.x - offset.x,
    y: originY + item.rect.y - offset.y,
    width: item.rect.width,
    height: item.rect.height,
  };
}

function layerOf(state: EngineState, layout: RuntimeLayout = state.layout): string | null {
  if (!state.overlayOpen || !layout.overlay) return null;
  return layout.overlay.groupId;
}

function eligibleItems(layout: RuntimeLayout, layerGroupId: string | null): NormalizedFocusable[] {
  return layout.focusables.filter((item) => eligibility(layout, item.id, layerGroupId).eligible);
}

function firstEligibleInGroup(
  layout: RuntimeLayout,
  groupId: string,
  layerGroupId: string | null,
): NormalizedFocusable | null {
  for (const item of layout.focusables) {
    if (item.groupId !== groupId) continue;
    if (eligibility(layout, item.id, layerGroupId).eligible) return item;
  }
  return null;
}

function initialFocus(layout: RuntimeLayout): { itemId: string | null; reason: StepReason } {
  if (layout.initialFocusId !== null) {
    const status = eligibility(layout, layout.initialFocusId, null);
    if (status.eligible) {
      return {
        itemId: layout.initialFocusId,
        reason: {
          kind: 'initial',
          itemId: layout.initialFocusId,
          strategy: 'configured',
          message: `initialFocusId "${layout.initialFocusId}" is available`,
        },
      };
    }
    const first = eligibleItems(layout, null)[0] ?? null;
    return {
      itemId: first?.id ?? null,
      reason: {
        kind: 'initial',
        itemId: first?.id ?? null,
        strategy: first ? 'configured-unavailable' : 'none',
        message: `initialFocusId "${layout.initialFocusId}" is not eligible (${status.reason ?? 'unknown'}); ${
          first ? `fell back to first available "${first.id}"` : 'no eligible item is available'
        }`,
      },
    };
  }
  const first = eligibleItems(layout, null)[0] ?? null;
  return {
    itemId: first?.id ?? null,
    reason: {
      kind: 'initial',
      itemId: first?.id ?? null,
      strategy: first ? 'first-available' : 'none',
      message: first
        ? `no initialFocusId configured; first available is "${first.id}"`
        : 'no eligible item is available',
    },
  };
}

function scoreAll(
  layout: RuntimeLayout,
  from: NormalizedFocusable,
  direction: Direction,
  layerGroupId: string | null,
): CandidateScore[] {
  // Relative-position navigation works on unscrolled page rectangles. Scrolling
  // only changes visibility, never who wins a direction, which is what keeps a
  // replay deterministic no matter which viewport offset a previous step produced.
  const origin = pageRectOf(layout, from);
  const scored: CandidateScore[] = [];
  layout.focusables.forEach((item, index) => {
    if (item.id === from.id) return;
    if (!eligibility(layout, item.id, layerGroupId).eligible) return;
    const rect = pageRectOf(layout, item);
    if (!isForward(origin, rect, direction)) return;
    scored.push({ itemId: item.id, ...scoreCandidate(direction, origin, rect, index) });
  });
  scored.sort((a, b) => compareRank(a.rank, b.rank));
  return scored;
}

function findOverride(
  layout: RuntimeLayout,
  item: NormalizedFocusable,
  direction: Direction,
): { source: 'item' | 'group'; targetId: string | null } | null {
  if (Object.hasOwn(item.overrides, direction)) {
    return { source: 'item', targetId: item.overrides[direction] ?? null };
  }
  const group = groupById(layout, item.groupId);
  if (group && Object.hasOwn(group.overrides, direction)) {
    return { source: 'group', targetId: group.overrides[direction] ?? null };
  }
  return null;
}

function describeIneligible(reason: IneligibleReason): string {
  switch (reason) {
    case 'missing': return 'the target item no longer exists';
    case 'outside-layer': return 'the target is outside the open confirm layer';
    case 'layer-closed': return "the target is in the confirm layer, which is not open";
    case 'hidden': return 'the target item is hidden';
    case 'disabled': return 'the target item is disabled';
    case 'group-hidden': return "the target item's group is hidden";
    case 'group-disabled': return "the target item's group is disabled";
  }
}

function navigate(state: EngineState, direction: Direction): { itemId: string | null; reason: StepReason } {
  const layout = state.layout;
  const layerGroupId = layerOf(state);
  const current = state.focusItemId === null ? null : itemById(layout, state.focusItemId);
  if (!current) {
    return {
      itemId: null,
      reason: {
        kind: 'ignored-key',
        key: direction,
        code: 'no-focus',
        message: 'there is no focused item, so the direction is ignored',
      },
    };
  }

  const override = findOverride(layout, current, direction);
  let overrideReport: Extract<StepReason, { kind: 'direction' }>['override'] = null;
  let fallbackNote = '';
  if (override) {
    if (override.targetId === null) {
      return {
        itemId: current.id,
        reason: {
          kind: 'direction',
          direction,
          strategy: 'override-blocked',
          itemId: current.id,
          override: { source: override.source, targetId: null, outcome: 'blocked', ineligibleReason: null },
          candidates: [],
          message: `${override.source} override blocks ${direction}; focus stays on "${current.id}"`,
        },
      };
    }
    const target = itemById(layout, override.targetId);
    if (target) {
      const status = eligibility(layout, target.id, layerGroupId);
      if (status.eligible) {
        return {
          itemId: target.id,
          reason: {
            kind: 'direction',
            direction,
            strategy: 'override',
            itemId: target.id,
            override: { source: override.source, targetId: target.id, outcome: 'used', ineligibleReason: null },
            candidates: [],
            message: `${override.source} override sends ${direction} to "${target.id}"`,
          },
        };
      }
      overrideReport = {
        source: override.source,
        targetId: target.id,
        outcome: 'ineligible',
        ineligibleReason: status.reason,
      };
      fallbackNote = `override target "${target.id}" is unusable: ${describeIneligible(status.reason ?? 'missing')}`;
    } else {
      overrideReport = {
        source: override.source,
        targetId: override.targetId,
        outcome: 'ineligible',
        ineligibleReason: 'missing',
      };
      fallbackNote = `override target "${override.targetId}" does not exist`;
    }
  }

  const candidates = scoreAll(layout, current, direction, layerGroupId);
  const winner = candidates[0];
  if (!winner) {
    const inLayer = layerGroupId !== null;
    return {
      itemId: current.id,
      reason: {
        kind: 'direction',
        direction,
        strategy: inLayer ? 'layer-empty' : 'at-edge',
        itemId: current.id,
        override: overrideReport,
        candidates,
        message: [
          fallbackNote,
          inLayer
            ? `nothing inside the confirm layer lies ${direction} of "${current.id}"; focus stays`
            : `nothing usable lies ${direction} of "${current.id}"; focus stays`,
        ].filter(Boolean).join('; '),
      },
    };
  }

  return {
    itemId: winner.itemId,
    reason: {
      kind: 'direction',
      direction,
      strategy: overrideReport ? 'override-fallback' : 'geometry',
      itemId: winner.itemId,
      override: overrideReport,
      candidates,
      message: [
        fallbackNote,
        `fell back to relative position and chose "${winner.itemId}" (${direction}, rank ${winner.rank.join('/')})`,
      ].filter(Boolean).join('; '),
    },
  };
}

function restore(
  layout: RuntimeLayout,
  saved: FocusMemory | null,
  layerGroupId: string | null,
  trigger: 'overlay-close' | 'layout-update',
): { itemId: string | null; outcome: RestoreOutcome } {
  if (saved === null) {
    return {
      itemId: null,
      outcome: {
        previousItemId: null,
        previousAvailable: false,
        strategy: 'none',
        chosenItemId: null,
        candidates: [],
        fallbackDetail: null,
        message: 'there was no focused item to return to',
      },
    };
  }

  const previousItemId = saved.itemId;
  const direct = eligibility(layout, previousItemId, layerGroupId);
  if (direct.eligible) {
    return {
      itemId: previousItemId,
      outcome: {
        previousItemId,
        previousAvailable: true,
        strategy: 'kept',
        chosenItemId: previousItemId,
        candidates: [],
        fallbackDetail: null,
        message: trigger === 'overlay-close'
          ? `returned to "${previousItemId}", the item focused before the confirm layer opened`
          : `focus stayed on "${previousItemId}"`,
      },
    };
  }

  const sameGroup: RestoreCandidateScore[] = [];
  layout.focusables.forEach((item) => {
    if (item.groupId !== saved.groupId) return;
    if (!eligibility(layout, item.id, layerGroupId).eligible) return;
    sameGroup.push({
      itemId: item.id,
      distanceSquared: squaredDistance(saved.localRect, item.rect),
      rank: 0,
    });
  });
  sameGroup.sort((a, b) => a.distanceSquared - b.distanceSquared
    || registrationIndex(layout, a.itemId) - registrationIndex(layout, b.itemId));
  const candidates = sameGroup.map((candidate, index) => ({ ...candidate, rank: index + 1 }));

  const nearest = candidates[0];
  if (nearest) {
    return {
      itemId: nearest.itemId,
      outcome: {
        previousItemId,
        previousAvailable: false,
        strategy: 'same-group-nearest',
        chosenItemId: nearest.itemId,
        candidates,
        fallbackDetail: `nearest eligible item in group "${saved.groupId}" by center distance`,
        message: `previous "${previousItemId}" is unavailable (${direct.reason ?? 'unknown'}); picked "${nearest.itemId}", the nearest remaining item in the same group (distance² ${nearest.distanceSquared})`,
      },
    };
  }

  const fallback = pageFallback(layout, layerGroupId);
  return {
    itemId: fallback.itemId,
    outcome: {
      previousItemId,
      previousAvailable: false,
      strategy: fallback.itemId === null ? 'none' : 'page-fallback',
      chosenItemId: fallback.itemId,
      candidates,
      fallbackDetail: fallback.detail,
      message: [
        `previous "${previousItemId}" is unavailable (${direct.reason ?? 'unknown'})`,
        `group "${saved.groupId}" has no other usable item`,
        fallback.detail,
      ].join('; '),
    },
  };
}

function pageFallback(
  layout: RuntimeLayout,
  layerGroupId: string | null,
): { itemId: string | null; detail: string } {
  const fallback = layout.restoreFallback;
  switch (fallback.kind) {
    case 'none':
      return { itemId: null, detail: 'page fallback is "none", so focus stays empty' };
    case 'item': {
      const status = eligibility(layout, fallback.id, layerGroupId);
      if (status.eligible) {
        return { itemId: fallback.id, detail: `page fallback item "${fallback.id}" by configuration` };
      }
      return {
        itemId: null,
        detail: `configured fallback item "${fallback.id}" is unusable (${status.reason ?? 'unknown'}); focus stays empty`,
      };
    }
    case 'firstAvailable': {
      const first = firstEligibleInGroup(layout, fallback.groupId, layerGroupId);
      if (first) {
        return {
          itemId: first.id,
          detail: `page fallback "firstAvailable" in group "${fallback.groupId}" chose "${first.id}"`,
        };
      }
      return {
        itemId: null,
        detail: `page fallback group "${fallback.groupId}" has no usable item; focus stays empty`,
      };
    }
    default:
      return { itemId: null, detail: 'unknown page fallback; focus stays empty' };
  }
}

function registrationIndex(layout: RuntimeLayout, itemId: string): number {
  const index = layout.focusables.findIndex((item) => item.id === itemId);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

function overlayEntry(layout: RuntimeLayout): { itemId: string | null; reason: StepReason } {
  const overlay = layout.overlay as NonNullable<RuntimeLayout['overlay']>;
  const requested = overlay.initialFocusId;
  if (requested !== null && eligibility(layout, requested, overlay.groupId).eligible) {
    return {
      itemId: requested,
      reason: {
        kind: 'overlay-open',
        overlayId: overlay.id,
        requestedItemId: requested,
        itemId: requested,
        strategy: 'requested',
        message: `opened "${overlay.id}" on its configured initial item "${requested}"`,
      },
    };
  }
  const first = firstEligibleInGroup(layout, overlay.groupId, overlay.groupId);
  return {
    itemId: first?.id ?? null,
    reason: {
      kind: 'overlay-open',
      overlayId: overlay.id,
      requestedItemId: requested,
      itemId: first?.id ?? null,
      strategy: first ? 'first-available' : 'none',
      message: first
        ? `opened "${overlay.id}"; configured initial item ${requested === null ? 'is not set' : `"${requested}" is unusable`}, so first usable "${first.id}" is used`
        : `opened "${overlay.id}" but it has no usable item`,
    },
  };
}

function revealOffset(
  previous: number,
  itemStart: number,
  itemSize: number,
  viewport: number,
  margin: number,
  max: number,
): number {
  let offset = clamp(previous, 0, max);
  if (itemStart - offset < margin) offset = itemStart - margin;
  if (itemStart + itemSize - offset > viewport - margin) offset = itemStart + itemSize + margin - viewport;
  return clamp(offset, 0, max);
}

function recomputeScrolls(
  layout: RuntimeLayout,
  focusItem: NormalizedFocusable | null,
  previous: Record<string, ScrollOffset>,
): Record<string, ScrollOffset> {
  const next: Record<string, ScrollOffset> = {};
  for (const group of layout.groups) {
    if (!group.scroll) continue;
    const metrics = computeScrollMetrics(
      { width: group.rect.width, height: group.rect.height },
      { width: group.scroll.contentWidth, height: group.scroll.contentHeight },
    );
    let x = clamp(previous[group.id]?.x ?? 0, 0, metrics.maxX);
    let y = clamp(previous[group.id]?.y ?? 0, 0, metrics.maxY);
    if (focusItem && focusItem.groupId === group.id) {
      const { axis, margin } = group.scroll;
      if (axis === 'x' || axis === 'both') {
        x = revealOffset(x, focusItem.rect.x, focusItem.rect.width, group.rect.width, margin, metrics.maxX);
      }
      if (axis === 'y' || axis === 'both') {
        y = revealOffset(y, focusItem.rect.y, focusItem.rect.height, group.rect.height, margin, metrics.maxY);
      }
    }
    next[group.id] = { x, y };
  }
  return next;
}

function memoryOf(layout: RuntimeLayout, itemId: string | null): FocusMemory | null {
  if (itemId === null) return null;
  const item = itemById(layout, itemId);
  if (!item) return null;
  return {
    itemId,
    groupId: item.groupId,
    localRect: { ...item.rect },
  };
}

function withFocus(
  state: EngineState,
  layout: RuntimeLayout,
  focusItemId: string | null,
): EngineState {
  const item = focusItemId === null ? null : itemById(layout, focusItemId);
  const scrolls = recomputeScrolls(layout, item, state.scrolls);
  return {
    ...state,
    layout,
    focusItemId,
    scrolls,
    focusMemory: focusItemId === null ? null : memoryOf(layout, focusItemId) ?? state.focusMemory,
  };
}

function applyKey(state: EngineState, event: KeyEvent): AdvanceResult {
  const layout = state.layout;
  const key = event.key;

  if (key === 'back') {
    if (!state.overlayOpen || !layout.overlay) {
      return {
        state,
        reason: {
          kind: 'ignored-key',
          key,
          code: 'no-overlay',
          message: 'back ignored: the confirm layer is not open',
        },
        error: null,
      };
    }
    const restored = restore(layout, state.savedFocus, null, 'overlay-close');
    const next = withFocus({ ...state, overlayOpen: false, savedFocus: null }, layout, restored.itemId);
    return {
      state: next,
      reason: { kind: 'overlay-close', overlayId: layout.overlay.id, restore: restored.outcome },
      error: null,
    };
  }

  if (key === 'accept') {
    if (!layout.overlay) {
      return {
        state,
        reason: {
          kind: 'ignored-key',
          key,
          code: 'no-overlay',
          message: 'accept ignored: layout has no confirm layer',
        },
        error: null,
      };
    }
    if (state.overlayOpen) {
      return {
        state,
        reason: {
          kind: 'ignored-key',
          key,
          code: 'already-open',
          message: 'accept ignored: the confirm layer is already open',
        },
        error: null,
      };
    }
    const entry = overlayEntry(layout);
    const next = withFocus(
      { ...state, overlayOpen: true, savedFocus: state.focusMemory },
      layout,
      entry.itemId,
    );
    return { state: next, reason: entry.reason, error: null };
  }

  if (state.overlayOpen && layout.overlay) {
    const { groupId, id } = layout.overlay;
    const usable = eligibleItems(layout, groupId);
    if (usable.length === 0) {
      return {
        state,
        reason: {
          kind: 'ignored-key',
          key,
          code: 'overlay-empty',
          message: `the open confirm layer "${id}" has no usable item; direction ignored`,
        },
        error: null,
      };
    }
  }

  const result = navigate(state, key);
  return {
    state: withFocus(state, layout, result.itemId),
    reason: result.reason,
    error: null,
  };
}

function applyLayoutEvent(state: EngineState, event: LayoutEvent): AdvanceResult {
  let layout: RuntimeLayout;
  try {
    layout = applyLayoutOps(state.layout, event.ops);
  } catch (error) {
    return {
      state,
      reason: {
        kind: 'layout-update',
        ops: event.ops.map(describeOp),
        focus: {
          previousItemId: state.focusItemId,
          previousAvailable: true,
          strategy: 'kept',
          chosenItemId: state.focusItemId,
          candidates: [],
          fallbackDetail: null,
          message: 'layout update was rejected; layout and focus are unchanged',
        },
      },
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const layerGroupId = layerOf(state, layout);
  const currentStatus = state.focusItemId === null
    ? null
    : eligibility(layout, state.focusItemId, layerGroupId);

  let focusItemId = state.focusItemId;
  let outcome: RestoreOutcome;
  if (state.focusItemId === null) {
    outcome = {
      previousItemId: null,
      previousAvailable: false,
      strategy: 'none',
      chosenItemId: null,
      candidates: [],
      fallbackDetail: null,
      message: 'focus was already empty',
    };
  } else if (currentStatus?.eligible) {
    outcome = {
      previousItemId: state.focusItemId,
      previousAvailable: true,
      strategy: 'kept',
      chosenItemId: state.focusItemId,
      candidates: [],
      fallbackDetail: null,
      message: `focus stayed on "${state.focusItemId}"`,
    };
  } else {
    const memory = state.focusItemId === state.focusMemory?.itemId
      ? state.focusMemory
      : state.focusItemId === state.savedFocus?.itemId
        ? state.savedFocus
        : null;
    const restored = restore(layout, memory, layerGroupId, 'layout-update');
    focusItemId = restored.itemId;
    outcome = restored.outcome;
  }

  let overlayOpen = state.overlayOpen;
  let savedFocus = state.savedFocus;
  if (overlayOpen && !layout.overlay) {
    overlayOpen = false;
    savedFocus = null;
  }

  const next: EngineState = {
    layout,
    layoutRevision: state.layoutRevision + 1,
    focusItemId,
    overlayOpen,
    savedFocus,
    focusMemory: state.focusMemory,
    scrolls: state.scrolls,
  };
  return {
    state: withFocus(next, layout, focusItemId),
    reason: { kind: 'layout-update', ops: event.ops.map(describeOp), focus: outcome },
    error: null,
  };
}

function buildScrollState(layout: RuntimeLayout, scrolls: Record<string, ScrollOffset>): ScrollState[] {
  return layout.groups.flatMap((group) => {
    if (!group.scroll) return [];
    const offset = scrolls[group.id] ?? { x: 0, y: 0 };
    const metrics = computeScrollMetrics(
      { width: group.rect.width, height: group.rect.height },
      { width: group.scroll.contentWidth, height: group.scroll.contentHeight },
    );
    return [{
      groupId: group.id,
      axis: group.scroll.axis,
      x: offset.x,
      y: offset.y,
      maxX: metrics.maxX,
      maxY: metrics.maxY,
      contentWidth: group.scroll.contentWidth,
      contentHeight: group.scroll.contentHeight,
      viewportWidth: group.rect.width,
      viewportHeight: group.rect.height,
    }];
  });
}

function buildFocusState(layout: RuntimeLayout, state: EngineState): FocusState | null {
  if (state.focusItemId === null) return null;
  const item = itemById(layout, state.focusItemId);
  const group = item ? groupById(layout, item.groupId) : null;
  if (!item || !group) return null;
  const offset = state.scrolls[group.id] ?? { x: 0, y: 0 };
  const pageRect = pageRectOf(layout, item, offset);
  const viewport: Rect = group.rect;
  const fullyVisible = pageRect.x >= viewport.x
    && pageRect.y >= viewport.y
    && pageRect.x + pageRect.width <= viewport.x + viewport.width
    && pageRect.y + pageRect.height <= viewport.y + viewport.height;
  return {
    itemId: item.id,
    groupId: item.groupId,
    label: item.label,
    pageRect,
    visibleInViewport: fullyVisible,
    localRect: { ...item.rect },
  };
}

export class FocusEngine {
  readonly inspection: LayoutInspection;

  constructor(layoutJson: unknown) {
    this.inspection = parseLayout(layoutJson);
    if (!this.inspection.layout) {
      throw new TypeError(`invalid layout: ${this.inspection.errors.join('; ')}`);
    }
  }

  get layout(): RuntimeLayout {
    return this.inspection.layout as RuntimeLayout;
  }

  get warnings(): readonly string[] {
    return this.inspection.warnings;
  }

  initialState(): { state: EngineState; reason: StepReason } {
    const initial = initialFocus(this.layout);
    const base: EngineState = {
      layout: this.layout,
      layoutRevision: 0,
      focusItemId: initial.itemId,
      overlayOpen: false,
      savedFocus: null,
      focusMemory: null,
      scrolls: {},
    };
    return { state: withFocus(base, this.layout, initial.itemId), reason: initial.reason };
  }

  advance(state: EngineState, event: InputEvent): AdvanceResult {
    return event.type === 'key' ? applyKey(state, event) : applyLayoutEvent(state, event);
  }

  snapshot(
    state: EngineState,
    step: number,
    event: InputEvent | null,
    reason: StepReason,
    error: string | null,
  ): StepResult {
    return {
      step,
      at: event?.at ?? 0,
      event,
      layoutRevision: state.layoutRevision,
      focus: buildFocusState(state.layout, state),
      overlay: state.layout.overlay
        ? {
            id: state.layout.overlay.id,
            open: state.overlayOpen,
            focusItemId: state.overlayOpen ? state.focusItemId : null,
          }
        : null,
      scroll: buildScrollState(state.layout, state.scrolls),
      reason,
      error,
    };
  }
}

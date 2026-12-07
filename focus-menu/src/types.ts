// Public types for the focus checker. Coordinates are in CSS-independent pixels.
// Screen coordinates use y-down: "up" decreases y, "down" increases y.

export type Direction = 'up' | 'down' | 'left' | 'right';
export type KeyName = Direction | 'accept' | 'back';
export type ScrollAxis = 'x' | 'y' | 'both';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An item rectangle is stored in its group's content space. */
export interface RectJson {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GroupJson {
  id: string;
  role?: string;
  rect: RectJson;
  visible?: boolean;
  disabled?: boolean;
  /**
   * When present the group is a scrolling viewport whose size is `rect`.
   * `contentWidth` / `contentHeight` are the full content sizes.
   */
  scroll?: {
    axis: ScrollAxis;
    contentWidth?: number;
    contentHeight?: number;
    /** Space kept between the focused item and the viewport edge. */
    margin?: number;
  };
  /** Group-level defaults; an item's own override wins. `null` blocks the direction. */
  overrides?: Partial<Record<Direction, string | null>>;
}

export interface FocusableJson {
  id: string;
  groupId: string;
  label?: string;
  /** Item rectangle in the group's content space, not page space. */
  rect: RectJson;
  visible?: boolean;
  disabled?: boolean;
  /** Author-chosen target for a direction. `null` means "blocked, stay here". */
  overrides?: Partial<Record<Direction, string | null>>;
}

export interface OverlayJson {
  id: string;
  groupId: string;
  /** Preferred first focus when the layer opens. */
  initialFocusId?: string;
}

export type RestoreFallbackJson =
  | { kind: 'none' }
  | { kind: 'item'; id: string }
  | { kind: 'firstAvailable'; groupId: string };

export interface LayoutJson {
  id: string;
  /** Used by the preview only; simulation geometry comes from groups. */
  viewport?: { width: number; height: number };
  initialFocusId?: string;
  groups: GroupJson[];
  focusables: FocusableJson[];
  overlay?: OverlayJson;
  /** Where to go when a restore target was deleted and its group has no candidate. */
  restoreFallback?: RestoreFallbackJson;
}

export interface NormalizedGroup {
  readonly id: string;
  readonly role: string;
  readonly rect: Rect;
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly scroll: NormalizedScroll | null;
  readonly overrides: Partial<Record<Direction, string | null>>;
}

export interface NormalizedScroll {
  readonly axis: ScrollAxis;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly margin: number;
}

export interface NormalizedFocusable {
  readonly id: string;
  readonly groupId: string;
  readonly label: string;
  readonly rect: Rect;
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly overrides: Partial<Record<Direction, string | null>>;
}

export interface NormalizedOverlay {
  readonly id: string;
  readonly groupId: string;
  readonly initialFocusId: string | null;
}

export type RestoreFallback =
  | { readonly kind: 'none' }
  | { readonly kind: 'item'; readonly id: string }
  | { readonly kind: 'firstAvailable'; readonly groupId: string };

export interface RuntimeLayout {
  readonly id: string;
  /** Registration order is the final tie-breaker and first-available order. */
  readonly groups: readonly NormalizedGroup[];
  readonly focusables: readonly NormalizedFocusable[];
  readonly overlay: NormalizedOverlay | null;
  readonly restoreFallback: RestoreFallback;
  readonly initialFocusId: string | null;
}

// ---------------------------------------------------------------------------
// Input timeline

export type LayoutOp =
  | { op: 'addItem'; item: FocusableJson }
  | { op: 'removeItem'; itemId: string }
  | { op: 'setItemDisabled'; itemId: string; disabled: boolean }
  | { op: 'setItemVisible'; itemId: string; visible: boolean }
  | { op: 'setItemRect'; itemId: string; rect: RectJson }
  | { op: 'setItemOverrides'; itemId: string; overrides: Partial<Record<Direction, string | null>> }
  | { op: 'setGroupDisabled'; groupId: string; disabled: boolean }
  | { op: 'setGroupVisible'; groupId: string; visible: boolean }
  | { op: 'setGroupRect'; groupId: string; rect: RectJson }
  | { op: 'setGroupOverrides'; groupId: string; overrides: Partial<Record<Direction, string | null>> };

export interface KeyEvent {
  readonly at: number;
  readonly type: 'key';
  readonly key: KeyName;
  readonly note?: string;
}

export interface LayoutEvent {
  readonly at: number;
  readonly type: 'layout';
  readonly ops: readonly LayoutOp[];
  readonly note?: string;
}

export type InputEvent = KeyEvent | LayoutEvent;

// ---------------------------------------------------------------------------
// Output

export type IneligibleReason =
  | 'missing'
  | 'outside-layer'
  | 'layer-closed'
  | 'hidden'
  | 'disabled'
  | 'group-hidden'
  | 'group-disabled';

export interface CandidateScore {
  readonly itemId: string;
  /** True when the candidate overlaps the current item on the perpendicular axis. */
  readonly aligned: boolean;
  readonly primary: number;
  readonly perpendicular: number;
  readonly distanceSquared: number;
  readonly rank: readonly number[];
}

export interface RestoreCandidateScore {
  readonly itemId: string;
  readonly distanceSquared: number;
  readonly rank: number;
}

export interface RestoreOutcome {
  readonly previousItemId: string | null;
  readonly previousAvailable: boolean;
  readonly strategy: 'kept' | 'previous' | 'same-group-nearest' | 'page-fallback' | 'none';
  readonly chosenItemId: string | null;
  readonly candidates: readonly RestoreCandidateScore[];
  readonly fallbackDetail: string | null;
  readonly message: string;
}

export type StepReason =
  | {
      readonly kind: 'initial';
      readonly itemId: string | null;
      readonly strategy: 'configured' | 'configured-unavailable' | 'first-available' | 'none';
      readonly message: string;
    }
  | {
      readonly kind: 'direction';
      readonly direction: Direction;
      readonly strategy: 'override' | 'override-fallback' | 'override-blocked' | 'geometry' | 'at-edge' | 'layer-empty';
      readonly itemId: string | null;
      readonly override: {
        readonly source: 'item' | 'group';
        readonly targetId: string | null;
        readonly outcome: 'used' | 'blocked' | 'ineligible';
        readonly ineligibleReason: IneligibleReason | null;
      } | null;
      readonly candidates: readonly CandidateScore[];
      readonly message: string;
    }
  | {
      readonly kind: 'overlay-open';
      readonly overlayId: string;
      readonly requestedItemId: string | null;
      readonly itemId: string | null;
      readonly strategy: 'requested' | 'first-available' | 'none';
      readonly message: string;
    }
  | {
      readonly kind: 'overlay-close';
      readonly overlayId: string;
      readonly restore: RestoreOutcome;
    }
  | {
      readonly kind: 'layout-update';
      readonly ops: readonly string[];
      readonly focus: RestoreOutcome;
    }
  | {
      readonly kind: 'ignored-key';
      readonly key: KeyName;
      readonly code: 'no-overlay' | 'overlay-empty' | 'no-focus' | 'already-open';
      readonly message: string;
    };

export interface FocusState {
  readonly itemId: string;
  readonly groupId: string;
  readonly label: string;
  /** Resolved page position after the group's scroll offset. */
  readonly pageRect: Rect;
  /** Item rectangle in group content space; navigation uses this, not pageRect. */
  readonly localRect: Rect;
  readonly visibleInViewport: boolean;
}

export interface ScrollState {
  readonly groupId: string;
  readonly axis: ScrollAxis;
  readonly x: number;
  readonly y: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface StepResult {
  /** 0 is the state before any event; step n has applied the first n events. */
  readonly step: number;
  readonly at: number;
  readonly event: InputEvent | null;
  readonly layoutRevision: number;
  readonly focus: FocusState | null;
  readonly overlay: {
    readonly id: string;
    readonly open: boolean;
    readonly focusItemId: string | null;
  } | null;
  readonly scroll: readonly ScrollState[];
  readonly reason: StepReason;
  /** Non-null only when a layout op was rejected as invalid. */
  readonly error: string | null;
}

export interface LayoutInspection {
  readonly layout: RuntimeLayout | null;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** A recorded run: a layout plus timestamped keys and layout deltas. */
export interface RecordingJson {
  name?: string;
  description?: string;
  layout: LayoutJson;
  events: readonly InputEvent[];
}

import type {
  Direction,
  FocusableJson,
  LayoutJson,
  LayoutInspection,
  LayoutOp,
  NormalizedFocusable,
  NormalizedGroup,
  NormalizedOverlay,
  NormalizedScroll,
  Rect,
  RestoreFallback,
  RuntimeLayout,
  ScrollAxis,
} from './types.ts';

export const DIRECTIONS: readonly Direction[] = ['up', 'down', 'left', 'right'];

const DIRECTION_SET: ReadonlySet<string> = new Set(DIRECTIONS);

export function isDirection(value: unknown): value is Direction {
  return typeof value === 'string' && DIRECTION_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFinite(value: unknown, path: string, errors: string[]): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${path} must be a finite number`);
    return null;
  }
  return value;
}

function requireRect(value: unknown, path: string, errors: string[]): Rect | null {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object with x, y, width, height`);
    return null;
  }
  const x = requireFinite(value.x, `${path}.x`, errors);
  const y = requireFinite(value.y, `${path}.y`, errors);
  const width = requireFinite(value.width, `${path}.width`, errors);
  const height = requireFinite(value.height, `${path}.height`, errors);
  if (width !== null && width < 0) errors.push(`${path}.width must be non-negative`);
  if (height !== null && height < 0) errors.push(`${path}.height must be non-negative`);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

function parseAxis(value: unknown, path: string, errors: string[]): ScrollAxis | null {
  if (value === 'x' || value === 'y' || value === 'both') return value;
  errors.push(`${path} must be "x", "y" or "both"`);
  return null;
}

function parseOverrides(
  value: unknown,
  path: string,
  errors: string[],
): Partial<Record<Direction, string | null>> {
  const result: Partial<Record<Direction, string | null>> = {};
  if (value === undefined || value === null) return result;
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return result;
  }
  for (const [key, target] of Object.entries(value)) {
    if (!isDirection(key)) {
      errors.push(`${path}.${key} is not a direction`);
      continue;
    }
    if (target !== null && typeof target !== 'string') {
      errors.push(`${path}.${key} must be an item id or null`);
      continue;
    }
    if (target === '') {
      errors.push(`${path}.${key} must not be an empty item id`);
      continue;
    }
    result[key] = target;
  }
  return result;
}

function parseBoolean(value: unknown, path: string, errors: string[]): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    errors.push(`${path} must be a boolean`);
    return undefined;
  }
  return value;
}

function requireId(value: unknown, path: string, errors: string[]): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    errors.push(`${path} must be a non-empty string`);
    return null;
  }
  return value;
}

function parseGroup(raw: unknown, index: number, errors: string[]): NormalizedGroup | null {
  const path = `groups[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const id = requireId(raw.id, `${path}.id`, errors);
  const rect = requireRect(raw.rect, `${path}.rect`, errors);
  if (id === null || rect === null) return null;

  const visible = parseBoolean(raw.visible, `${path}.visible`, errors) ?? true;
  const disabled = parseBoolean(raw.disabled, `${path}.disabled`, errors) ?? false;
  const overrides = parseOverrides(raw.overrides, `${path}.overrides`, errors);

  let scroll: NormalizedScroll | null = null;
  if (raw.scroll !== undefined && raw.scroll !== null) {
    if (!isRecord(raw.scroll)) {
      errors.push(`${path}.scroll must be an object`);
    } else {
      const axis = parseAxis(raw.scroll.axis ?? 'both', `${path}.scroll.axis`, errors);
      const contentWidth = raw.scroll.contentWidth === undefined
        ? rect.width
        : requireFinite(raw.scroll.contentWidth, `${path}.scroll.contentWidth`, errors);
      const contentHeight = raw.scroll.contentHeight === undefined
        ? rect.height
        : requireFinite(raw.scroll.contentHeight, `${path}.scroll.contentHeight`, errors);
      const margin = raw.scroll.margin === undefined
        ? 0
        : requireFinite(raw.scroll.margin, `${path}.scroll.margin`, errors);
      if (contentWidth !== null && contentWidth < 0) errors.push(`${path}.scroll.contentWidth must be non-negative`);
      if (contentHeight !== null && contentHeight < 0) errors.push(`${path}.scroll.contentHeight must be non-negative`);
      if (margin !== null && margin < 0) errors.push(`${path}.scroll.margin must be non-negative`);
      if (axis !== null && contentWidth !== null && contentHeight !== null && margin !== null) {
        scroll = { axis, contentWidth, contentHeight, margin };
      }
    }
  }

  return {
    id,
    role: typeof raw.role === 'string' ? raw.role : 'group',
    rect,
    visible,
    disabled,
    scroll,
    overrides,
  };
}

function parseFocusable(
  raw: unknown,
  index: number,
  groupIds: ReadonlySet<string>,
  errors: string[],
  warnings: string[],
): NormalizedFocusable | null {
  const path = `focusables[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const id = requireId(raw.id, `${path}.id`, errors);
  const groupId = requireId(raw.groupId, `${path}.groupId`, errors);
  const rect = requireRect(raw.rect, `${path}.rect`, errors);
  if (id === null || groupId === null || rect === null) return null;
  if (!groupIds.has(groupId)) {
    errors.push(`${path}.groupId "${groupId}" does not match any group`);
    return null;
  }

  const visible = parseBoolean(raw.visible, `${path}.visible`, errors) ?? true;
  const disabled = parseBoolean(raw.disabled, `${path}.disabled`, errors) ?? false;
  if (visible === false && disabled === true) {
    warnings.push(`${path} is both hidden and disabled; hidden wins for focus eligibility`);
  }
  const overrides = parseOverrides(raw.overrides, `${path}.overrides`, errors);

  return {
    id,
    groupId,
    label: typeof raw.label === 'string' ? raw.label : id,
    rect,
    visible,
    disabled,
    overrides,
  };
}

function parseOverlay(
  raw: unknown,
  groupIds: ReadonlySet<string>,
  errors: string[],
): NormalizedOverlay | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) {
    errors.push('overlay must be an object');
    return null;
  }
  const id = requireId(raw.id, 'overlay.id', errors);
  const groupId = requireId(raw.groupId, 'overlay.groupId', errors);
  if (id === null || groupId === null) return null;
  if (!groupIds.has(groupId)) {
    errors.push(`overlay.groupId "${groupId}" does not match any group`);
    return null;
  }
  const initialFocusId = raw.initialFocusId === undefined
    ? null
    : requireId(raw.initialFocusId, 'overlay.initialFocusId', errors);
  if (raw.initialFocusId !== undefined && initialFocusId === null) return null;
  return { id, groupId, initialFocusId };
}

function parseFallback(
  raw: unknown,
  errors: string[],
  warnings: string[],
): RestoreFallback {
  if (raw === undefined || raw === null) {
    warnings.push('restoreFallback is missing; a deleted restore target with no same-group candidate leaves focus empty');
    return { kind: 'none' };
  }
  if (!isRecord(raw)) {
    errors.push('restoreFallback must be an object');
    return { kind: 'none' };
  }
  switch (raw.kind) {
    case 'none':
      return { kind: 'none' };
    case 'item': {
      const id = requireId(raw.id, 'restoreFallback.id', errors);
      return id === null ? { kind: 'none' } : { kind: 'item', id };
    }
    case 'firstAvailable': {
      const groupId = requireId(raw.groupId, 'restoreFallback.groupId', errors);
      return groupId === null ? { kind: 'none' } : { kind: 'firstAvailable', groupId };
    }
    default:
      errors.push('restoreFallback.kind must be "none", "item" or "firstAvailable"');
      return { kind: 'none' };
  }
}

/**
 * Normalizes a JSON layout and reports structural problems instead of throwing,
 * so a malformed layout can be surfaced in the preview without crashing it.
 */
export function parseLayout(value: unknown): LayoutInspection {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(value)) {
    return { layout: null, errors: ['layout must be a JSON object'], warnings };
  }

  const rawGroups = value.groups;
  if (!Array.isArray(rawGroups)) {
    return { layout: null, errors: ['layout.groups must be an array'], warnings };
  }

  const groups: NormalizedGroup[] = [];
  const groupIds = new Set<string>();
  rawGroups.forEach((raw, index) => {
    const group = parseGroup(raw, index, errors);
    if (!group) return;
    if (groupIds.has(group.id)) {
      errors.push(`groups[${index}].id "${group.id}" is duplicated`);
      return;
    }
    groupIds.add(group.id);
    groups.push(group);
  });

  const rawFocusables = value.focusables;
  if (!Array.isArray(rawFocusables)) {
    return { layout: null, errors: [...errors, 'layout.focusables must be an array'], warnings };
  }

  const focusables: NormalizedFocusable[] = [];
  const focusableIds = new Set<string>();
  rawFocusables.forEach((raw, index) => {
    const item = parseFocusable(raw, index, groupIds, errors, warnings);
    if (!item) return;
    if (focusableIds.has(item.id)) {
      errors.push(`focusables[${index}].id "${item.id}" is duplicated`);
      return;
    }
    focusableIds.add(item.id);
    focusables.push(item);
  });

  // Override targets are validated against the complete item registry so that an
  // override may point at an item declared later; unknown targets stay in place and
  // are reported per navigation step instead of silently disappearing.
  const dangling: string[] = [];
  for (const group of groups) {
    for (const direction of DIRECTIONS) {
      const target = group.overrides[direction];
      if (target !== undefined && target !== null && !focusableIds.has(target)) {
        dangling.push(`groups.${group.id}.overrides.${direction} -> "${target}"`);
      }
    }
  }
  for (const item of focusables) {
    for (const direction of DIRECTIONS) {
      const target = item.overrides[direction];
      if (target !== undefined && target !== null && !focusableIds.has(target)) {
        dangling.push(`focusables.${item.id}.overrides.${direction} -> "${target}"`);
      }
    }
  }
  if (dangling.length > 0) {
    warnings.push(`override target(s) not in this layout: ${dangling.join(', ')}`);
  }

  const overlay = parseOverlay(value.overlay, groupIds, errors);
  if (overlay && overlay.initialFocusId !== null && !focusableIds.has(overlay.initialFocusId)) {
    warnings.push(`overlay.initialFocusId "${overlay.initialFocusId}" is not in this layout`);
  }
  if (overlay) {
    const group = groups.find((candidate) => candidate.id === overlay.groupId);
    if (group && (group.visible === false || group.disabled === true)) {
      errors.push(`overlay.groupId "${overlay.groupId}" is hidden or disabled`);
    }
  }

  const restoreFallback = parseFallback(value.restoreFallback, errors, warnings);
  if (restoreFallback.kind === 'item' && !focusableIds.has(restoreFallback.id)) {
    warnings.push(`restoreFallback.item "${restoreFallback.id}" is not in this layout`);
  }
  if (restoreFallback.kind === 'firstAvailable' && !groupIds.has(restoreFallback.groupId)) {
    errors.push(`restoreFallback.groupId "${restoreFallback.groupId}" does not match any group`);
  }

  const layoutId = requireId(value.id, 'layout.id', errors);
  const initialFocusId = value.initialFocusId === undefined
    ? null
    : requireId(value.initialFocusId, 'layout.initialFocusId', errors);
  if (value.initialFocusId !== undefined && initialFocusId === null) return { layout: null, errors, warnings };
  if (initialFocusId !== null && !focusableIds.has(initialFocusId)) {
    warnings.push(`initialFocusId "${initialFocusId}" is not in this layout`);
  }

  const rawViewport = value.viewport;
  if (rawViewport !== undefined) {
    if (!isRecord(rawViewport)) {
      errors.push('viewport must be an object with width and height');
    } else {
      const width = requireFinite(rawViewport.width, 'viewport.width', errors);
      const height = requireFinite(rawViewport.height, 'viewport.height', errors);
      if (width !== null && width < 0) errors.push('viewport.width must be non-negative');
      if (height !== null && height < 0) errors.push('viewport.height must be non-negative');
    }
  }

  if (errors.length > 0) return { layout: null, errors, warnings };
  if (layoutId === null) return { layout: null, errors: ['layout.id is required'], warnings };

  return {
    layout: {
      id: layoutId,
      groups,
      focusables,
      overlay,
      restoreFallback,
      initialFocusId,
    },
    errors,
    warnings,
  };
}

export function groupById(layout: RuntimeLayout, groupId: string): NormalizedGroup | null {
  return layout.groups.find((group) => group.id === groupId) ?? null;
}

export function itemById(layout: RuntimeLayout, itemId: string): NormalizedFocusable | null {
  return layout.focusables.find((item) => item.id === itemId) ?? null;
}

function replaceItem(
  layout: RuntimeLayout,
  itemId: string,
  update: (item: NormalizedFocusable) => NormalizedFocusable | null,
): RuntimeLayout {
  const index = layout.focusables.findIndex((item) => item.id === itemId);
  if (index < 0) throw new TypeError(`layout op references unknown item "${itemId}"`);
  const current = layout.focusables[index] as NormalizedFocusable;
  const next = update(current);
  if (next === null) {
    return { ...layout, focusables: layout.focusables.filter((_, position) => position !== index) };
  }
  const focusables = [...layout.focusables];
  focusables[index] = next;
  return { ...layout, focusables };
}

function toNormalizedItem(raw: FocusableJson, layout: RuntimeLayout): NormalizedFocusable | null {
  if (!isRecord(raw)) return null;
  const rect = requireRect(raw.rect, `ops.addItem "${String(raw.id)}".rect`, []);
  if (rect === null) return null;
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
  if (typeof raw.groupId !== 'string' || groupById(layout, raw.groupId) === null) return null;
  return {
    id: raw.id,
    groupId: raw.groupId,
    label: typeof raw.label === 'string' ? raw.label : raw.id,
    rect,
    visible: raw.visible ?? true,
    disabled: raw.disabled ?? false,
    overrides: { ...(raw.overrides ?? {}) },
  };
}

function replaceGroup(
  layout: RuntimeLayout,
  groupId: string,
  update: (group: NormalizedGroup) => NormalizedGroup,
): RuntimeLayout {
  const index = layout.groups.findIndex((group) => group.id === groupId);
  if (index < 0) throw new TypeError(`layout op references unknown group "${groupId}"`);
  const groups = [...layout.groups];
  groups[index] = update(layout.groups[index] as NormalizedGroup);
  return { ...layout, groups };
}

function rectFromOp(value: unknown, path: string): Rect {
  const errors: string[] = [];
  const rect = requireRect(value, path, errors);
  if (rect === null) throw new TypeError(errors.join('; '));
  return rect;
}

function overridesFromOp(value: unknown, path: string): Partial<Record<Direction, string | null>> {
  const errors: string[] = [];
  const result = parseOverrides(value, path, errors);
  if (errors.length > 0) throw new TypeError(errors.join('; '));
  return result;
}

/**
 * Applies one layout delta. Ops run in `at` order and each op is exactly one
 * atomic state change, so replaying the same timeline always produces the same
 * layout. A duplicate addItem or an unknown reference is a recording error and
 * throws; the caller reports it as an invalid step rather than skipping it.
 */
export function applyLayoutOps(layout: RuntimeLayout, ops: readonly LayoutOp[]): RuntimeLayout {
  let next = layout;
  for (const op of ops) {
    switch (op.op) {
      case 'addItem': {
        const item = toNormalizedItem(op.item, next);
        if (item === null) throw new TypeError(`addItem "${String(op.item?.id)}" is not a valid item`);
        if (itemById(next, item.id) !== null) throw new TypeError(`addItem "${item.id}" already exists`);
        next = { ...next, focusables: [...next.focusables, item] };
        break;
      }
      case 'removeItem': {
        if (itemById(next, op.itemId) === null) throw new TypeError(`removeItem "${op.itemId}" does not exist`);
        next = replaceItem(next, op.itemId, () => null);
        break;
      }
      case 'setItemDisabled': {
        if (typeof op.disabled !== 'boolean') throw new TypeError('setItemDisabled.disabled must be a boolean');
        next = replaceItem(next, op.itemId, (item) => ({ ...item, disabled: op.disabled }));
        break;
      }
      case 'setItemVisible': {
        if (typeof op.visible !== 'boolean') throw new TypeError('setItemVisible.visible must be a boolean');
        next = replaceItem(next, op.itemId, (item) => ({ ...item, visible: op.visible }));
        break;
      }
      case 'setItemRect': {
        next = replaceItem(next, op.itemId, (item) => ({
          ...item,
          rect: rectFromOp(op.rect, 'setItemRect.rect'),
        }));
        break;
      }
      case 'setItemOverrides': {
        next = replaceItem(next, op.itemId, (item) => ({
          ...item,
          overrides: overridesFromOp(op.overrides, 'setItemOverrides.overrides'),
        }));
        break;
      }
      case 'setGroupDisabled': {
        if (typeof op.disabled !== 'boolean') throw new TypeError('setGroupDisabled.disabled must be a boolean');
        next = replaceGroup(next, op.groupId, (group) => ({ ...group, disabled: op.disabled }));
        break;
      }
      case 'setGroupVisible': {
        if (typeof op.visible !== 'boolean') throw new TypeError('setGroupVisible.visible must be a boolean');
        next = replaceGroup(next, op.groupId, (group) => ({ ...group, visible: op.visible }));
        break;
      }
      case 'setGroupRect': {
        next = replaceGroup(next, op.groupId, (group) => ({
          ...group,
          rect: rectFromOp(op.rect, 'setGroupRect.rect'),
        }));
        break;
      }
      case 'setGroupOverrides': {
        next = replaceGroup(next, op.groupId, (group) => ({
          ...group,
          overrides: overridesFromOp(op.overrides, 'setGroupOverrides.overrides'),
        }));
        break;
      }
      default: {
        const unknown = op as { op?: unknown };
        throw new TypeError(`unsupported layout op "${String(unknown.op)}"`);
      }
    }
  }
  return next;
}

export function describeOp(op: LayoutOp): string {
  switch (op.op) {
    case 'addItem':
      return `addItem ${op.item.id} -> ${op.item.groupId}`;
    case 'removeItem':
      return `removeItem ${op.itemId}`;
    case 'setItemDisabled':
      return `setItemDisabled ${op.itemId}=${String(op.disabled)}`;
    case 'setItemVisible':
      return `setItemVisible ${op.itemId}=${String(op.visible)}`;
    case 'setItemRect':
      return `setItemRect ${op.itemId}`;
    case 'setItemOverrides':
      return `setItemOverrides ${op.itemId}`;
    case 'setGroupDisabled':
      return `setGroupDisabled ${op.groupId}=${String(op.disabled)}`;
    case 'setGroupVisible':
      return `setGroupVisible ${op.groupId}=${String(op.visible)}`;
    case 'setGroupRect':
      return `setGroupRect ${op.groupId}`;
    case 'setGroupOverrides':
      return `setGroupOverrides ${op.groupId}`;
    default: {
      const unknown = op as { op?: unknown };
      return `unknown op ${String(unknown.op)}`;
    }
  }
}

/** Stable text form used to compare a step to a replay of the same step. */
export function fingerprintLayout(layout: RuntimeLayout): string {
  const groups = layout.groups.map((group) => [
    group.id,
    group.role,
    group.rect.x,
    group.rect.y,
    group.rect.width,
    group.rect.height,
    group.visible,
    group.disabled,
    group.scroll ? [group.scroll.axis, group.scroll.contentWidth, group.scroll.contentHeight, group.scroll.margin] : null,
    DIRECTIONS.map((direction) => group.overrides[direction] ?? '-'),
  ]);
  const items = layout.focusables.map((item) => [
    item.id,
    item.groupId,
    item.rect.x,
    item.rect.y,
    item.rect.width,
    item.rect.height,
    item.visible,
    item.disabled,
    DIRECTIONS.map((direction) => item.overrides[direction] ?? '-'),
  ]);
  return JSON.stringify({ groups, items });
}

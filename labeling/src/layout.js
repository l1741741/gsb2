// 标签布局：把可见锚点排布到左右两列有限槽位中，保证标签互不重叠。
//
// 设计要点：
// - 槽位是固定的：左右边距各一列，按纵向均匀分布。槽位数量有限，排不下的
//   锚点记为 no_space，进入侧边“位置不足”清单。
// - 锚点带 priority（数字越小越优先）与 preferredSide（left/right）。
// - 稳定性：若上一帧该锚点已在某侧某槽且槽仍空闲，则尽量保留（迟滞），
//   轻微转动 / 缩放时标签不会来回跳。被遮挡或出界后重新出现时按规则重排，
//   同一机位的输入始终得到同一结果（纯函数，无内部状态）。
// - 连线起点始终使用锚点的实时投影坐标，与标签槽位解耦。

export const LAYOUT_STATUS = Object.freeze({
  PLACED: 'placed',
  NO_SPACE: 'no_space',
});

// 计算左右两列的槽位矩形（像素坐标）。
export function buildSlots(width, height, options = {}) {
  const labelWidth = options.labelWidth ?? 132;
  const labelHeight = options.labelHeight ?? 34;
  const sideGap = options.sideGap ?? 12;
  const columnInset = options.columnInset ?? 8;
  const slotCount = options.slotCount ?? 6;
  const verticalMargin = options.verticalMargin ?? 48;

  const usable = height - verticalMargin * 2;
  const step = slotCount > 1 ? usable / (slotCount - 1) : 0;
  const makeColumn = (side) => {
    const x = side === 'left'
      ? sideGap
      : width - sideGap - labelWidth - columnInset;
    const slots = [];
    for (let i = 0; i < slotCount; i += 1) {
      const y = verticalMargin + step * i - labelHeight / 2;
      slots.push({
        id: `${side}-${i}`,
        side,
        index: i,
        rect: { x, y, width: labelWidth, height: labelHeight },
      });
    }
    return slots;
  };
  return {
    left: makeColumn('left'),
    right: makeColumn('right'),
    labelWidth,
    labelHeight,
  };
}

function rectsOverlap(a, b) {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

// 依据投影点在画面中的纵向位置选择最近槽位，减少引线长度。
function nearestSlot(slots, screenY) {
  let best = slots[0];
  let bestDistance = Infinity;
  for (const slot of slots) {
    const centerY = slot.rect.y + slot.rect.height / 2;
    const d = Math.abs(centerY - screenY);
    if (d < bestDistance) {
      best = slot;
      bestDistance = d;
    }
  }
  return best;
}

function chooseSide(anchor, screen, width) {
  if (anchor.preferredSide === 'left' || anchor.preferredSide === 'right') {
    return anchor.preferredSide;
  }
  return screen.x < width / 2 ? 'left' : 'right';
}

// 为一个锚点在指定侧找槽：先尝试迟滞槽，再取最近空闲槽。
function findSlot(columns, side, anchor, screen, occupied, previous) {
  const slots = columns[side];
  const prior = previous?.get(anchor.id);
  if (prior && prior.side === side) {
    const old = slots.find((s) => s.id === prior.slotId);
    if (old && !occupied.has(old.id)) return old;
  }
  const candidates = slots
    .filter((s) => !occupied.has(s.id))
    .sort((a, b) => {
      const da = Math.abs(a.rect.y + a.rect.height / 2 - screen.y);
      const db = Math.abs(b.rect.y + b.rect.height / 2 - screen.y);
      return da - db;
    });
  return candidates[0] ?? null;
}

// 主布局函数。
// visibleAnchors: [{ anchor, screen }]
// previous: 上一帧的 Map<anchorId, { side, slotId }>，可为空
export function layoutLabels(visibleAnchors, width, height, options = {}, previous = new Map()) {
  const columns = buildSlots(width, height, options);
  const occupied = new Map(); // slotId -> anchorId
  const placements = new Map();
  const overflow = [];

  // 高优先级（priority 数字小）先选；同优先级按 id 字典序，保证结果可复现。
  const ordered = [...visibleAnchors].sort((a, b) => {
    const pa = a.anchor.priority ?? 100;
    const pb = b.anchor.priority ?? 100;
    if (pa !== pb) return pa - pb;
    return a.anchor.id.localeCompare(b.anchor.id);
  });

  for (const item of ordered) {
    const { anchor, screen } = item;
    const preferred = chooseSide(anchor, screen, width);
    const opposite = preferred === 'left' ? 'right' : 'left';

    let slot = findSlot(columns, preferred, anchor, screen, occupied, previous);
    let side = preferred;
    if (!slot) {
      slot = findSlot(columns, opposite, anchor, screen, occupied, previous);
      side = opposite;
    }

    if (!slot) {
      overflow.push({ anchorId: anchor.id, reason: '左右槽位均已占满，位置不足' });
      continue;
    }
    occupied.set(slot.id, anchor.id);
    placements.set(anchor.id, {
      anchorId: anchor.id,
      side,
      slotId: slot.id,
      slotIndex: slot.index,
      rect: { ...slot.rect },
      anchorScreen: { ...screen },
      // 引线在标签侧的连接点（标签朝向画面的一条边的中点）。
      labelPoint: side === 'left'
        ? { x: slot.rect.x + slot.rect.width, y: slot.rect.y + slot.rect.height / 2 }
        : { x: slot.rect.x, y: slot.rect.y + slot.rect.height / 2 },
    });
  }

  // 安全校验：任意两个已放置标签的矩形不得相交。
  const placed = [...placements.values()];
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      if (rectsOverlap(placed[i].rect, placed[j].rect)) {
        throw new Error('label layout produced overlapping rectangles');
      }
    }
  }

  return {
    placements,
    overflow,
    slots: { left: columns.left, right: columns.right },
  };
}

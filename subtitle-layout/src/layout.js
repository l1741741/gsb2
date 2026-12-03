// 排版引擎：在安全区内为每条字幕寻找不压禁放区、不互相遮挡的稳定位置。
//
// 稳定性策略（需求 3）：
// 1. 先收集字幕有效区间内所有禁放区变更时刻，切成若干 segment；
// 2. 优先找一个在全部 segment 都合法的候选位置，全段保持不动（stable）；
// 3. 找不到全段位置时退化为逐 segment 放置，并在结果中标注 moved 及受影响时段；
// 4. 某 segment 完全放不下时返回 conflicts（含冲突对象），绝不缩字号硬塞。
//
// 同屏两条（需求 4）：按字幕序号贪心放置，后放者既要避开禁放区，
// 也要避开同一 segment 已放置字幕的矩形（外加 cueGap 间距）。

import { containsRect, inflate, intersects, validateRect } from './geometry.js';
import { isActive } from './time.js';
import { textWidth, wrapCue } from './text.js';

function requireInt(value, name) {
  if (!Number.isInteger(value)) throw new TypeError(`${name} 必须是整数`);
  return value;
}

function requirePositiveInt(value, name) {
  requireInt(value, name);
  if (value <= 0) throw new RangeError(`${name} 必须是正整数`);
  return value;
}

export function validateAspectConfig(aspect) {
  requirePositiveInt(aspect.width, 'aspect.width');
  requirePositiveInt(aspect.height, 'aspect.height');
  validateRect(aspect.safe, 'aspect.safe');
  if (!containsRect({ x: 0, y: 0, width: aspect.width, height: aspect.height }, aspect.safe)) {
    throw new RangeError('安全区必须完全落在画幅内');
  }
  if (!Number.isFinite(aspect.font.fontPx) || aspect.font.fontPx <= 0) {
    throw new RangeError('font.fontPx 必须是正数');
  }
  for (const key of ['boxPaddingX', 'boxPaddingY', 'lineGap', 'cueGap']) {
    if (!Number.isInteger(aspect[key]) || aspect[key] < 0) {
      throw new RangeError(`${key} 必须是非负整数`);
    }
  }
  if (!Array.isArray(aspect.zones)) throw new TypeError('zones 必须是数组');
  aspect.zones.forEach((zone, i) => {
    validateRect(zone.rect, `zones[${i}].rect`);
    if (!Number.isInteger(zone.start) || zone.start < 0) {
      throw new RangeError(`zones[${i}].start 必须是非负整数毫秒`);
    }
    if (zone.end !== null && (!Number.isInteger(zone.end) || zone.end <= zone.start)) {
      throw new RangeError(`zones[${i}].end 必须为 null 或晚于 start 的整数毫秒`);
    }
    if (typeof zone.label !== 'string' || zone.label.length === 0) {
      throw new TypeError(`zones[${i}].label 不能为空`);
    }
  });
}

// 字幕外框尺寸：按目标框宽软折行后，由行数与字高决定。
export function computeBox(cue, aspect, measure) {
  const maxTextWidth = aspect.safe.width - aspect.boxPaddingX * 2;
  if (maxTextWidth <= 0) {
    throw new RangeError('安全区宽度不足以容纳左右内边距，请调整 boxPaddingX 或安全区');
  }
  const { displayLines, overflow } = wrapCue(cue.hardLines, maxTextWidth, measure);
  const lineHeight = Math.round(aspect.font.fontPx * (aspect.font.lineHeight ?? 1.3));
  const widths = displayLines.map((line) => textWidth(line, measure));
  const textBlockWidth = Math.max(...widths);
  const width = Math.ceil(textBlockWidth) + aspect.boxPaddingX * 2;
  const height = displayLines.length * lineHeight
    + (displayLines.length - 1) * aspect.lineGap
    + aspect.boxPaddingY * 2;
  return {
    width,
    height,
    displayLines,
    lineHeight,
    overflow,
    maxTextWidth,
  };
}

// 方向/锚点候选：优先底部居中，其次顶部居中，再次四角与两侧，
// 最后贴着禁放区上下沿。全部相对于安全区，且先保证放得进安全区。
function anchorPositions(box, aspect, zones) {
  const safe = aspect.safe;
  const positions = [];
  const seen = new Set();
  const add = (x, y, tag) => {
    const key = `${x},${y}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (x < safe.x || y < safe.y) return;
    if (x + box.width > safe.x + safe.width || y + box.height > safe.y + safe.height) return;
    positions.push({ x, y, tag });
  };

  const cx = safe.x + Math.round((safe.width - box.width) / 2);
  const right = safe.x + safe.width - box.width;
  const bottom = safe.y + safe.height - box.height;
  add(cx, bottom, 'bottom-center');
  add(cx, safe.y, 'top-center');
  add(safe.x, bottom, 'bottom-left');
  add(right, bottom, 'bottom-right');
  add(safe.x, safe.y, 'top-left');
  add(right, safe.y, 'top-right');
  add(safe.x, safe.y + Math.round((safe.height - box.height) / 2), 'middle-left');
  add(right, safe.y + Math.round((safe.height - box.height) / 2), 'middle-right');
  add(cx, safe.y + Math.round((safe.height - box.height) / 2), 'middle-center');

  // 禁放区相邻位置：在每个区内边/外边对齐处尝试。
  for (const zone of zones) {
    add(cx, zone.rect.y - box.height, `above-zone:${zone.id}`);
    add(cx, zone.rect.y + zone.rect.height, `below-zone:${zone.id}`);
    add(safe.x, zone.rect.y - box.height, `above-zone-left:${zone.id}`);
    add(right, zone.rect.y - box.height, `above-zone-right:${zone.id}`);
    add(safe.x, zone.rect.y + zone.rect.height, `below-zone-left:${zone.id}`);
    add(right, zone.rect.y + zone.rect.height, `below-zone-right:${zone.id}`);
  }
  return positions;
}

function conflictsWithZones(rect, activeZones, gap) {
  const inflated = inflate(rect, gap);
  return activeZones.filter((zone) => intersects(inflated, zone.rect));
}

function conflictsWithOccupants(rect, occupied, gap) {
  const inflated = inflate(rect, gap);
  return occupied.filter((entry) => intersects(inflated, entry.rect));
}

function evaluate(pos, box, activeZones, occupied, aspect) {
  const rect = { x: pos.x, y: pos.y, width: box.width, height: box.height };
  // 禁放区与同屏字幕统一外扩 cueGap：既不重叠，也不留过近的间距。
  const zoneHits = conflictsWithZones(rect, activeZones, aspect.cueGap);
  const occupantHits = conflictsWithOccupants(rect, occupied, aspect.cueGap);
  return { rect, zoneHits, occupantHits, ok: zoneHits.length === 0 && occupantHits.length === 0 };
}

// 构造全时间轴的 segment 边界（0、各字幕端点、各禁放区端点）。
function buildSegments(cues, zones, duration) {
  const boundaries = new Set([0]);
  if (Number.isInteger(duration) && duration > 0) boundaries.add(duration);
  for (const cue of cues) {
    boundaries.add(cue.start);
    boundaries.add(cue.end);
  }
  for (const zone of zones) {
    boundaries.add(zone.start);
    if (zone.end !== null) boundaries.add(zone.end);
  }
  const sorted = [...boundaries].filter((t) => !Number.isInteger(duration) || t <= duration)
    .sort((a, b) => a - b);
  const segments = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (sorted[i + 1] > sorted[i]) {
      segments.push({ start: sorted[i], end: sorted[i + 1] });
    }
  }
  return segments;
}

function describeConflict(hit, kind) {
  if (kind === 'zone') {
    return { kind: 'zone', id: hit.id, label: hit.label, rect: hit.rect };
  }
  return { kind: 'cue', index: hit.cueIndex, rect: hit.rect };
}

function pickLegalPosition(candidates, box, activeZones, occupied, aspect) {
  for (const pos of candidates) {
    const result = evaluate(pos, box, activeZones, occupied, aspect);
    if (result.ok) return result;
  }
  return null;
}

function bestConflictDiagnostic(candidates, box, activeZones, occupied, aspect) {
  // 取候选中冲突对象最少的一个作为建议矩形，
  // 同时聚合所有候选上的冲突对象并去重，保证排查信息完整。
  let best = null;
  const zoneIds = new Set();
  const occupantIndexes = new Set();
  const conflicts = [];
  for (const pos of candidates) {
    const result = evaluate(pos, box, activeZones, occupied, aspect);
    const score = result.zoneHits.length + result.occupantHits.length;
    if (best === null || score < best.score) best = { ...result, score };
    for (const zone of result.zoneHits) {
      if (!zoneIds.has(zone.id)) {
        zoneIds.add(zone.id);
        conflicts.push(describeConflict(zone, 'zone'));
      }
    }
    for (const entry of result.occupantHits) {
      if (!occupantIndexes.has(entry.cueIndex)) {
        occupantIndexes.add(entry.cueIndex);
        conflicts.push(describeConflict(entry, 'occupant'));
      }
    }
  }
  return { rect: best.rect, conflicts };
}

// 主入口：返回每条字幕的排版结果。
export function layoutCues(cues, aspect, measure, options = {}) {
  validateAspectConfig(aspect);
  const duration = Number.isInteger(options.duration) ? options.duration : null;
  const zones = aspect.zones.map((zone, i) => ({ ...zone, id: zone.id ?? `zone-${i + 1}` }));
  const segments = buildSegments(cues, zones, duration);

  // 每个 segment 内已占用矩形（按放置顺序登记）。
  const occupiedBySegment = segments.map(() => []);

  const results = [];
  for (const cue of cues) {
    const box = computeBox(cue, aspect, measure);
    const cueSegments = segments
      .map((segment, segmentIndex) => ({ ...segment, segmentIndex }))
      .filter((segment) => cue.start < segment.end && cue.end > segment.start);

    const candidates = anchorPositions(box, aspect, zones);
    const perSegment = [];

    for (const segment of cueSegments) {
      const activeZones = zones.filter((zone) => isActive(zone, segment.start));
      const occupied = occupiedBySegment[segment.segmentIndex];
      const choice = pickLegalPosition(candidates, box, activeZones, occupied, aspect);
      if (choice) {
        perSegment.push({ ...segment, status: 'placed', rect: choice.rect, activeZones, occupied });
      } else {
        const diagnostic = bestConflictDiagnostic(candidates, box, activeZones, occupied, aspect);
        perSegment.push({ ...segment, status: 'conflict', ...diagnostic, activeZones, occupied });
      }
    }

    // 先尝试全段稳定：所有已放置 segment 用同一矩形。
    const placed = perSegment.filter((item) => item.status === 'placed');
    const conflictItems = perSegment.filter((item) => item.status === 'conflict');
    let stableRect = null;
    if (conflictItems.length === 0 && placed.length > 0) {
      const keys = new Set(placed.map((item) => `${item.rect.x},${item.rect.y}`));
      if (keys.size === 1) {
        stableRect = placed[0].rect;
      } else {
        // 找一个对每个 segment 都合法的候选。
        for (const pos of candidates) {
          const rect = { x: pos.x, y: pos.y, width: box.width, height: box.height };
          const legalEverywhere = perSegment.every((item) => {
            const zoneHits = conflictsWithZones(rect, item.activeZones, aspect.cueGap);
            const occupantHits = conflictsWithOccupants(rect, item.occupied, aspect.cueGap);
            return zoneHits.length === 0 && occupantHits.length === 0;
          });
          if (legalEverywhere) {
            stableRect = rect;
            break;
          }
        }
      }
    }

    let placements;
    let stable = false;
    if (stableRect !== null) {
      stable = true;
      placements = [{ start: cue.start, end: cue.end, rect: stableRect }];
      // 以稳定矩形登记占用。
      for (const item of perSegment) {
        item.occupied.push({ cueIndex: cue.index, rect: stableRect });
      }
    } else {
      // 退化：逐 segment 放置，合并相邻同矩形段。
      placements = [];
      for (const item of perSegment) {
        if (item.status === 'placed') {
          item.occupied.push({ cueIndex: cue.index, rect: item.rect });
          const last = placements[placements.length - 1];
          if (last && last.end === item.start
            && last.rect.x === item.rect.x && last.rect.y === item.rect.y) {
            last.end = item.end;
          } else {
            placements.push({ start: item.start, end: item.end, rect: item.rect });
          }
        } else {
          const last = placements[placements.length - 1];
          if (last && last.end === item.start && last.conflicts) {
            last.end = item.end;
            last.conflicts = last.conflicts.concat(
              item.conflicts.filter((c) => !last.conflicts.some((d) => d.kind === c.kind
                && ((c.kind === 'zone' && d.id === c.id)
                  || (c.kind === 'cue' && d.index === c.index)))),
            );
          } else {
            placements.push({
              start: item.start,
              end: item.end,
              rect: null,
              conflicts: item.conflicts,
            });
          }
        }
      }
    }

    // 裁剪到字幕自身有效区间。
    for (const placement of placements) {
      placement.start = Math.max(placement.start, cue.start);
      placement.end = Math.min(placement.end, cue.end);
    }

    results.push({
      index: cue.index,
      start: cue.start,
      end: cue.end,
      stable,
      overflow: box.overflow,
      displayLines: box.displayLines,
      lineHeight: box.lineHeight,
      box: { width: box.width, height: box.height },
      placements,
    });
  }

  return { segments, results };
}

// 任一时间点查询：当前应显示的字幕、禁放区与所用矩形（供预览与回读重画）。
export function frameAt(layout, zones, t) {
  const activeZones = zones.filter((zone) => isActive(zone, t));
  const visible = [];
  for (const result of layout.results) {
    if (t < result.start || t >= result.end) continue;
    const placement = result.placements.find((item) => t >= item.start && t < item.end) ?? null;
    visible.push({
      index: result.index,
      displayLines: result.displayLines,
      lineHeight: result.lineHeight,
      rect: placement ? placement.rect : null,
      conflicts: placement ? placement.conflicts ?? [] : [],
    });
  }
  return { t, activeZones, visible };
}

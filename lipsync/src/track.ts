import type {
  BuildOptions,
  ClosureWindow,
  LipSegmentInput,
  LipTrack,
  PoseTable,
  ResolvedSegment,
} from './types.js';
import { finiteNumber, nonNegativeNumber } from './time.js';

export interface BuildReport {
  characterId: string;
  segmentCount: number;
  /** 缺标签（回退中性）的片段。 */
  missingLabel: { segmentId: string; startMs: number; endMs: number }[];
  /** 标签在对应表中查不到（回退中性）的片段。 */
  unknownLabel: { segmentId: string; viseme: string; startMs: number; endMs: number }[];
  /** 实际生成的强制合唇窗。 */
  closureWindows: ClosureWindow[];
  /** 参与交叠的相邻片段对（短片段过渡时重叠）。 */
  overlaps: { a: string; b: string; fromMs: number; toMs: number }[];
  options: BuildOptions;
  durationMs: number;
}

function validatePoseTable(table: PoseTable): void {
  if (!table || typeof table !== 'object') throw new TypeError('poseTable 缺失或格式错误');
  if (!table.neutral || !(table.neutral in table.poses)) {
    throw new Error(`中性表情 "${table.neutral}" 不在姿势对应表中`);
  }
  for (const [key, pose] of Object.entries(table.poses)) {
    if (pose.viseme !== key) {
      throw new Error(`姿势表条目 "${key}" 的 viseme 字段与键名不一致`);
    }
    for (const field of ['openness', 'rounded', 'width'] as const) {
      const v = pose[field];
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        throw new RangeError(`姿势 "${key}" 的 ${field} 必须在 0..1 之间`);
      }
    }
  }
  const neutral = table.poses[table.neutral];
  if (neutral && (neutral.closed || neutral.openness > 0.5)) {
    throw new Error('中性表情不能标记为闭唇，且开口度应较低（<=0.5）');
  }
}

function validateInputs(
  characterId: string,
  segments: LipSegmentInput[],
  options: BuildOptions,
): void {
  if (!characterId || typeof characterId !== 'string') {
    throw new TypeError('characterId 必须是非空字符串（当前轨道限定单角色）');
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new TypeError('segments 必须是非空数组');
  }
  nonNegativeNumber(options.transitionMs, 'transitionMs');
  nonNegativeNumber(options.minClosureMs, 'minClosureMs');
  const seen = new Set<string>();
  for (const seg of segments) {
    if (!seg.id || seen.has(seg.id)) throw new Error(`片段 id 为空或重复: ${seg.id}`);
    seen.add(seg.id);
    finiteNumber(seg.startMs, `segment ${seg.id}.startMs`);
    finiteNumber(seg.endMs, `segment ${seg.id}.endMs`);
    if (seg.endMs <= seg.startMs) {
      throw new RangeError(`片段 ${seg.id} 的 endMs 必须大于 startMs`);
    }
  }
  for (let i = 1; i < segments.length; i++) {
    const prev = segments[i - 1]!;
    const cur = segments[i]!;
    if (cur.startMs < prev.startMs || (cur.startMs === prev.startMs && cur.endMs < prev.endMs)) {
      throw new Error(`片段顺序错误：${cur.id} 没有按起始时间排在 ${prev.id} 之后`);
    }
  }
}

/**
 * 构造单角色口型轨道：解析标签、固定权重列、计算闭唇强制合唇窗。
 * 该函数不做权重计算，只产出可被任意时刻查询的不可变轨道描述。
 */
export function buildTrack(
  characterId: string,
  rawSegments: LipSegmentInput[],
  poseTable: PoseTable,
  options: BuildOptions,
): { track: LipTrack; report: BuildReport } {
  validatePoseTable(poseTable);
  validateInputs(characterId, rawSegments, options);

  const missingLabel: BuildReport['missingLabel'] = [];
  const unknownLabel: BuildReport['unknownLabel'] = [];
  const missingLabelIds: string[] = [];
  const unknownLabelIds: string[] = [];

  const segments: ResolvedSegment[] = rawSegments.map((raw) => {
    const rawViseme = raw.viseme === null || raw.viseme === undefined || raw.viseme === ''
      ? null
      : raw.viseme;
    let viseme: string;
    let neutralFallback = false;
    let unknownLabelFlag = false;
    if (rawViseme === null) {
      viseme = poseTable.neutral;
      neutralFallback = true;
      missingLabel.push({ segmentId: raw.id, startMs: raw.startMs, endMs: raw.endMs });
      missingLabelIds.push(raw.id);
    } else if (!(rawViseme in poseTable.poses)) {
      viseme = poseTable.neutral;
      neutralFallback = true;
      unknownLabelFlag = true;
      unknownLabel.push({
        segmentId: raw.id,
        viseme: rawViseme,
        startMs: raw.startMs,
        endMs: raw.endMs,
      });
      unknownLabelIds.push(raw.id);
    } else {
      viseme = rawViseme;
    }
    return {
      id: raw.id,
      viseme,
      rawViseme,
      startMs: raw.startMs,
      endMs: raw.endMs,
      accent: raw.accent === true,
      neutralFallback,
      unknownLabel: unknownLabelFlag,
    };
  });

  const closureWindows: ClosureWindow[] = [];
  for (const seg of segments) {
    const pose = poseTable.poses[seg.viseme];
    if (!pose?.closed) continue;
    const center = (seg.startMs + seg.endMs) / 2;
    const span = seg.endMs - seg.startMs;
    let start = seg.startMs;
    let end = seg.endMs;
    let extended = false;
    if (span < options.minClosureMs) {
      const grow = (options.minClosureMs - span) / 2;
      start = seg.startMs - grow;
      end = seg.endMs + grow;
      extended = true;
    }
    closureWindows.push({
      segmentId: seg.id,
      viseme: seg.viseme,
      startMs: start,
      endMs: end,
      centerMs: center,
      extended,
    });
  }

  const visemeKeys = Object.keys(poseTable.poses).sort();
  const durationMs = segments.reduce((max, s) => Math.max(max, s.endMs), 0);

  const overlaps: BuildReport['overlaps'] = [];
  if (options.transitionMs > 0) {
    for (let i = 1; i < segments.length; i++) {
      const a = segments[i - 1]!;
      const b = segments[i]!;
      const from = Math.max(a.startMs, b.startMs - options.transitionMs);
      const to = Math.min(a.endMs + options.transitionMs, b.endMs);
      if (to > from) overlaps.push({ a: a.id, b: b.id, fromMs: from, toMs: to });
    }
  }

  const track: LipTrack = {
    characterId,
    segments,
    poseTable,
    options,
    closureWindows,
    missingLabelIds,
    unknownLabelIds,
    visemeKeys,
    durationMs,
  };
  const report: BuildReport = {
    characterId,
    segmentCount: segments.length,
    missingLabel,
    unknownLabel,
    closureWindows,
    overlaps,
    options,
    durationMs,
  };
  return { track, report };
}

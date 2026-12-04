import type { NormalizedChart, ChartNote } from './types.ts';
import type { Timeline } from './timeline.ts';
import { formatMs } from './timeline.ts';

export type IssueKind = 'hold-overlap' | 'tap-in-hold' | 'judge-gap';
export type IssueSeverity = 'error' | 'warning';

export interface IssueEvidence {
  /** 规则依据的核心实际时间差（毫秒）；间隔规则为相邻判定 Δ。 */
  actualDeltaMs?: number;
  /** 本次检查使用的阈值（毫秒）。 */
  thresholdMs?: number;
  /** 判定式的人类可读说明，如 "60 < 80 → 违规；Δ === 80 时边界通过"。 */
  basis: string;
  /** 关键数值，供 UI / 报告直接展示。 */
  values: Record<string, string | number>;
}

export interface Issue {
  /** 稳定 id：规则:轨道:涉及音符。 */
  id: string;
  kind: IssueKind;
  severity: IssueSeverity;
  /** 中文规则名。 */
  kindLabel: string;
  trackId: string;
  trackName: string;
  title: string;
  detail: string;
  /** 实际涉及的音符编号（报告必须可见）。 */
  noteIds: string[];
  /** 定位锚点：谱面格。 */
  anchorTick: number;
  /** 定位锚点：播放器时间（毫秒），UI 据此定位。 */
  anchorTimeMs: number;
  /** 证据区间（可选）：用于画布高亮 / 定位窗口。 */
  region?: { startTick: number; endTick: number; startMs: number; endMs: number };
  evidence: IssueEvidence;
}

export interface UnisonGroup {
  id: string;
  tick: number;
  timeMs: number;
  noteIds: string[];
  tracks: Array<{ trackId: string; trackName: string; color?: string }>;
}

export type ObservationKind = 'hold-crosses-stop' | 'marker-tempo-stop-coincidence';

export interface Observation {
  id: string;
  kind: ObservationKind;
  kindLabel: string;
  trackId?: string;
  trackName?: string;
  noteIds: string[];
  tick: number;
  timeMs: number;
  message: string;
  values: Record<string, string | number>;
}

export interface CheckResult {
  thresholdMs: number;
  issues: Issue[];
  unisons: UnisonGroup[];
  observations: Observation[];
  summary: {
    issueCount: number;
    byKind: Record<IssueKind, number>;
    unisonCount: number;
    observationCount: number;
    noteCount: number;
    trackCount: number;
  };
}

export const ISSUE_KIND_LABELS: Record<IssueKind, string> = {
  'hold-overlap': '同轨长按重叠',
  'tap-in-hold': '长按中夹同轨点按',
  'judge-gap': '相邻判定间隔过近',
};

interface JudgeEvent {
  note: ChartNote;
  trackId: string;
  tick: number;
  timeMs: number;
}

function trackNameOf(chart: NormalizedChart, trackId: string): string {
  return chart.tracks.find((track) => track.id === trackId)?.name ?? trackId;
}

/**
 * 执行全部检查。时间一律取自同一份 Timeline（与定位 / 走带一致）。
 *
 * 边界规则（全工具统一，报告中也会声明）：
 * - 长按重叠：区间按半开 `[headTick, endTick)` 比较，
 *   `a.start < b.end && b.start < a.end`；端点恰好相接（a.end === b.start）不判重叠。
 * - 长按夹点：点按 tick 严格位于 `(headTick, endTick)` 内才判；落在任一端点不判夹点。
 * - 相邻判定间隔：同轨音符触发时刻排序后，相邻 Δ 严格小于阈值才判；
 *   `Δ === 阈值` 按边界通过。Δ === 0（同轨同一刻两个判定）必然违规。
 * - 跨轨道同一时刻的多个音符是合法齐奏，只收录进 unisons，不产生问题。
 */
export function checkChart(chart: NormalizedChart, timeline: Timeline, thresholdMs: number): CheckResult {
  const threshold = Number.isFinite(thresholdMs) && thresholdMs >= 0 ? thresholdMs : chart.settings.minJudgeGapMs;
  const issues: Issue[] = [];
  const observations: Observation[] = [];

  const notesByTrack = new Map<string, ChartNote[]>();
  for (const note of chart.notes) {
    const list = notesByTrack.get(note.trackId) ?? [];
    list.push(note);
    notesByTrack.set(note.trackId, list);
  }

  // ---------- 规则 1：同轨长按相互重叠 ----------
  for (const [trackId, notes] of notesByTrack) {
    const holds = notes
      .filter((note): note is ChartNote & { endTick: number } => note.type === 'hold' && note.endTick !== undefined)
      .sort((a, b) => a.tick - b.tick || a.id.localeCompare(b.id));

    for (let i = 0; i < holds.length; i += 1) {
      const a = holds[i] as ChartNote & { endTick: number };
      for (let j = i + 1; j < holds.length; j += 1) {
        const b = holds[j] as ChartNote & { endTick: number };
        // 已按头部 tick 排序：b 的头部不小于 a 的头部；若 b 头部已到 / 越过 a 尾，
        // 则对后续更长的 b' 也不可能与 a 重叠（严格不等式，接触不算）。
        if (b.tick >= a.endTick) break;
        const overlaps = a.tick < b.endTick && b.tick < a.endTick;
        if (!overlaps) continue;

        const overlapStartTick = Math.max(a.tick, b.tick);
        const overlapEndTick = Math.min(a.endTick, b.endTick);
        const overlapTicks = overlapEndTick - overlapStartTick;
        const headDeltaMs = Math.abs(timeline.timeAtTick(b.tick) - timeline.timeAtTick(a.tick));
        const overlapMs = timeline.progressionSpanMs(overlapStartTick, overlapEndTick);
        const trackName = trackNameOf(chart, trackId);
        const id = `hold-overlap:${trackId}:${a.id}|${b.id}`;
        issues.push({
          id,
          kind: 'hold-overlap',
          severity: 'error',
          kindLabel: ISSUE_KIND_LABELS['hold-overlap'],
          trackId,
          trackName,
          title: `${trackName}：长按 ${a.id} 与 ${b.id} 重叠`,
          detail:
            `两根同轨长按在格 ${overlapStartTick}–${overlapEndTick} 区间重叠 ${overlapTicks} 格` +
            `（约 ${formatMs(overlapMs)} 推进时间）；头部触发相差 ${formatMs(headDeltaMs)}。` +
            `端点恰好相接不计重叠，这里是严格内部重叠。`,
          noteIds: [a.id, b.id],
          anchorTick: overlapStartTick,
          anchorTimeMs: timeline.timeAtTick(overlapStartTick),
          region: {
            startTick: overlapStartTick,
            endTick: overlapEndTick,
            startMs: timeline.timeAtTick(overlapStartTick),
            endMs: timeline.timeAtTick(overlapEndTick),
          },
          evidence: {
            actualDeltaMs: headDeltaMs,
            basis: `重叠判定用严格区间：${a.id}=[${a.tick},${a.endTick})，${b.id}=[${b.tick},${b.endTick})；` +
              `max(头部)=${overlapStartTick} < min(尾部)=${overlapEndTick}，重叠 ${overlapTicks} 格`,
            values: {
              重叠格数: overlapTicks,
              重叠推进毫秒: Math.round(overlapMs * 1000) / 1000,
              头部时间差毫秒: Math.round(headDeltaMs * 1000) / 1000,
              [`${a.id}头_ms`]: Math.round(timeline.timeAtTick(a.tick) * 1000) / 1000,
              [`${a.id}尾_ms`]: Math.round(timeline.timeAtTick(a.endTick) * 1000) / 1000,
              [`${b.id}头_ms`]: Math.round(timeline.timeAtTick(b.tick) * 1000) / 1000,
              [`${b.id}尾_ms`]: Math.round(timeline.timeAtTick(b.endTick) * 1000) / 1000,
            },
          },
        });
      }
    }
  }

  // ---------- 规则 2：长按中夹同轨点按 ----------
  for (const [trackId, notes] of notesByTrack) {
    const taps = notes.filter((note) => note.type === 'tap');
    const holds = notes.filter(
      (note): note is ChartNote & { endTick: number } => note.type === 'hold' && note.endTick !== undefined,
    );
    const trackName = trackNameOf(chart, trackId);
    for (const hold of holds) {
      const holdHeadMs = timeline.timeAtTick(hold.tick);
      const holdTailMs = timeline.timeAtTick(hold.endTick);
      for (const tap of taps) {
        // 严格内部：端点（与头 / 尾同格）不判为「夹在中」，端点同刻由间隔规则覆盖。
        if (!(hold.tick < tap.tick && tap.tick < hold.endTick)) continue;
        const tapMs = timeline.timeAtTick(tap.tick);
        const offsetFromHeadMs = tapMs - holdHeadMs;
        const id = `tap-in-hold:${trackId}:${hold.id}|${tap.id}`;
        issues.push({
          id,
          kind: 'tap-in-hold',
          severity: 'error',
          kindLabel: ISSUE_KIND_LABELS['tap-in-hold'],
          trackId,
          trackName,
          title: `${trackName}：点按 ${tap.id} 夹在长按 ${hold.id} 中`,
          detail:
            `点按 ${tap.id} 位于长按 ${hold.id} 的格 ${hold.tick}–${hold.endTick} 内部` +
            `（tap 在格 ${tap.tick}）；距长按头部 ${formatMs(offsetFromHeadMs)}，` +
            `长按区间 ${formatMs(holdHeadMs)}–${formatMs(holdTailMs)}。`,
          noteIds: [hold.id, tap.id],
          anchorTick: tap.tick,
          anchorTimeMs: tapMs,
          region: { startTick: hold.tick, endTick: hold.endTick, startMs: holdHeadMs, endMs: holdTailMs },
          evidence: {
            actualDeltaMs: offsetFromHeadMs,
            basis: `夹点判定为严格包含：${hold.tick} < ${tap.tick} < ${hold.endTick}；` +
              `实际时间差 tap 时刻 − hold 头时刻 = ${offsetFromHeadMs.toFixed(3)} ms`,
            values: {
              tap格: tap.tick,
              hold头格: hold.tick,
              hold尾格: hold.endTick,
              hold头_ms: Math.round(holdHeadMs * 1000) / 1000,
              tap_ms: Math.round(tapMs * 1000) / 1000,
              hold尾_ms: Math.round(holdTailMs * 1000) / 1000,
              距头毫秒: Math.round(offsetFromHeadMs * 1000) / 1000,
            },
          },
        });
      }
    }
  }

  // ---------- 规则 3：同轨相邻判定小于阈值 ----------
  const allEvents: JudgeEvent[] = [];
  for (const [trackId, notes] of notesByTrack) {
    for (const note of notes) {
      allEvents.push({ note, trackId, tick: note.tick, timeMs: timeline.timeAtTick(note.tick) });
    }
  }
  const eventsByTrack = new Map<string, JudgeEvent[]>();
  for (const event of allEvents) {
    const list = eventsByTrack.get(event.trackId) ?? [];
    list.push(event);
    eventsByTrack.set(event.trackId, list);
  }

  for (const [trackId, events] of eventsByTrack) {
    const sorted = [...events].sort((a, b) => a.timeMs - b.timeMs || a.tick - b.tick || a.note.id.localeCompare(b.note.id));
    const trackName = trackNameOf(chart, trackId);
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      const a = sorted[i] as JudgeEvent;
      const b = sorted[i + 1] as JudgeEvent;
      const deltaMs = b.timeMs - a.timeMs;
      if (deltaMs >= threshold) continue; // 严格小于；Δ === 阈值 为边界通过
      const id = `judge-gap:${trackId}:${a.note.id}|${b.note.id}`;
      issues.push({
        id,
        kind: 'judge-gap',
        severity: 'warning',
        kindLabel: ISSUE_KIND_LABELS['judge-gap'],
        trackId,
        trackName,
        title: `${trackName}：${a.note.id} 与 ${b.note.id} 判定间隔过近`,
        detail:
          `同轨相邻判定 ${a.note.id}（${formatMs(a.timeMs)}）→ ${b.note.id}（${formatMs(b.timeMs)}）` +
          `实际相差 ${formatMs(deltaMs)}，小于当前阈值 ${formatMs(threshold)}。`,
        noteIds: [a.note.id, b.note.id],
        anchorTick: a.tick,
        anchorTimeMs: a.timeMs,
        region: {
          startTick: Math.min(a.tick, b.tick),
          endTick: Math.max(a.tick, b.tick),
          startMs: Math.min(a.timeMs, b.timeMs),
          endMs: Math.max(a.timeMs, b.timeMs),
        },
        evidence: {
          actualDeltaMs: deltaMs,
          thresholdMs: threshold,
          basis: `相邻判定 Δ = ${deltaMs.toFixed(3)} ms；规则为 Δ < ${threshold} ms 判违规` +
            `（Δ === ${threshold} 时按边界通过）`,
          values: {
            '前音符_ms': Math.round(a.timeMs * 1000) / 1000,
            '后音符_ms': Math.round(b.timeMs * 1000) / 1000,
            '实际间隔_ms': Math.round(deltaMs * 1000) / 1000,
            '阈值_ms': threshold,
            '前音符格': a.tick,
            '后音符格': b.tick,
          },
        },
      });
    }
  }

  // ---------- 合法齐奏：跨轨道同刻（同 tick）的音符 ----------
  const byTick = new Map<number, JudgeEvent[]>();
  for (const event of allEvents) {
    const list = byTick.get(event.tick) ?? [];
    list.push(event);
    byTick.set(event.tick, list);
  }
  const unisons: UnisonGroup[] = [];
  for (const [tick, events] of [...byTick.entries()].sort((a, b) => a[0] - b[0])) {
    const distinctTracks = new Set(events.map((event) => event.trackId));
    if (distinctTracks.size < 2) continue;
    const timeMs = timeline.timeAtTick(tick);
    const ordered = [...events].sort(
      (a, b) => chart.tracks.findIndex((t) => t.id === a.trackId) - chart.tracks.findIndex((t) => t.id === b.trackId)
        || a.note.id.localeCompare(b.note.id),
    );
    unisons.push({
      id: `unison:tick-${tick}`,
      tick,
      timeMs,
      noteIds: ordered.map((event) => event.note.id),
      tracks: ordered.map((event) => {
        const track = chart.tracks.find((t) => t.id === event.trackId);
        return { trackId: event.trackId, trackName: track?.name ?? event.trackId, ...(track?.color ? { color: track.color } : {}) };
      }),
    });
  }

  // ---------- 观察项：停拍相关（不判为问题，供作者检查） ----------
  for (const band of timeline.stopBands) {
    const coincidentTempo = chart.tempoChanges.find((change) => change.tick === band.tick);
    if (coincidentTempo) {
      observations.push({
        id: `marker-coincidence:tick-${band.tick}`,
        kind: 'marker-tempo-stop-coincidence',
        kindLabel: '同拍点变速 + 停拍',
        noteIds: chart.notes.filter((note) => note.tick === band.tick).map((note) => note.id),
        tick: band.tick,
        timeMs: band.entryTimeMs,
        message:
          `tick=${band.tick}（第 ${timeline.beatAtTick(band.tick).beatNumber} 拍，拍坐标 ${timeline.beatAtTick(band.tick).beatText}）` +
          `同时存在速度变化（→ ${coincidentTempo.bpm} BPM）与 ${band.durationMs} ms 停拍。` +
          `按约定：该拍点音符在停拍入口侧触发（t=${formatMs(band.entryTimeMs)}），` +
          `停拍平台 [${formatMs(band.entryTimeMs)}, ${formatMs(band.exitTimeMs)}] 内播放时间继续走、` +
          `谱面锁定 tick=${band.tick}，出口后按 ${coincidentTempo.bpm} BPM 推进。`,
        values: {
          tick: band.tick,
          '新BPM': coincidentTempo.bpm,
          '停拍_ms': band.durationMs,
          '入口_ms': Math.round(band.entryTimeMs * 1000) / 1000,
          '出口_ms': Math.round(band.exitTimeMs * 1000) / 1000,
        },
      });
    }

    for (const [trackId, notes] of notesByTrack) {
      for (const note of notes) {
        if (note.type !== 'hold' || note.endTick === undefined) continue;
        if (note.tick < band.tick && band.tick < note.endTick) {
          const headMs = timeline.timeAtTick(note.tick);
          const tailMs = timeline.timeAtTick(note.endTick);
          observations.push({
            id: `hold-crosses-stop:${note.id}:tick-${band.tick}`,
            kind: 'hold-crosses-stop',
            kindLabel: '长按跨过停拍',
            trackId,
            trackName: trackNameOf(chart, trackId),
            noteIds: [note.id],
            tick: band.tick,
            timeMs: band.entryTimeMs,
            message:
              `${trackNameOf(chart, trackId)} 的长按 ${note.id}（格 ${note.tick}→${note.endTick}）` +
              `跨过 tick=${band.tick} 的 ${band.durationMs} ms 停拍：长按时间跨度 ` +
              `${formatMs(headMs)}–${formatMs(tailMs)} 共 ${formatMs(tailMs - headMs)}，` +
              `其中包含整段停拍；走带与绘制都按同一换算把停拍时间计入长按长度。`,
            values: {
              hold头_ms: Math.round(headMs * 1000) / 1000,
              hold尾_ms: Math.round(tailMs * 1000) / 1000,
              长按总毫秒: Math.round((tailMs - headMs) * 1000) / 1000,
              停拍_ms: band.durationMs,
              停拍入口_ms: Math.round(band.entryTimeMs * 1000) / 1000,
              停拍出口_ms: Math.round(band.exitTimeMs * 1000) / 1000,
            },
          });
        }
      }
    }
  }

  // 稳定排序：按时间、轨道、id
  issues.sort((a, b) => a.anchorTimeMs - b.anchorTimeMs || a.trackId.localeCompare(b.trackId) || a.id.localeCompare(b.id));
  observations.sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));

  const byKind = (kind: IssueKind): number => issues.filter((issue) => issue.kind === kind).length;

  return {
    thresholdMs: threshold,
    issues,
    unisons,
    observations,
    summary: {
      issueCount: issues.length,
      byKind: {
        'hold-overlap': byKind('hold-overlap'),
        'tap-in-hold': byKind('tap-in-hold'),
        'judge-gap': byKind('judge-gap'),
      },
      unisonCount: unisons.length,
      observationCount: observations.length,
      noteCount: chart.notes.length,
      trackCount: chart.tracks.length,
    },
  };
}

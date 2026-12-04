/**
 * 谱面 JSON 的数据契约（编辑器导出 → 本工具载入）。
 *
 * 时间坐标约定（全工具唯一的谱面坐标）：
 * - 一拍被切成 `divisions` 个整数格，所有拍点 / 音符位置都用整数 `tick` 表示，
 *   即 `tick = 拍数 × divisions + 拍内格`。例如 divisions=8 时，tick=48 表示第 7 拍
 *   （0-based 拍坐标 6.0）的第 0 格。
 * - 速度变化 `tempoChanges` 锚定在整数格 tick；该 tick 是新旧速度段的边界，
 *   新速度从该 tick 之后的格子开始生效（半开区间 [tick, nextTick)）。
 * - 停拍 `stops` 锚定在某个拍点 tick，`durationMs` 是播放器时间里的停顿时长。
 *   本工具固定采用「停拍入口侧」约定：锚点 tick 上的音符在停拍开始的瞬间判定
 *   （`timeAtTick(tick)` 即停拍入口时刻）；随后播放器时间继续走 durationMs，
 *   谱面位置锁定在该 tick；停拍结束后谱面从同一 tick 继续。
 * - 同一拍点同时存在速度变化与停拍时：先在入口侧触发该拍点音符，再进入停拍，
 *   停拍结束后按新速度推进。UI 与报告都会展示这一侧别。
 */

export const CHART_FORMAT = 'gsb-chart-inspector';
export const CHART_VERSION = 1;

/** 停拍触发侧约定。当前工具只实现 entry（入口侧 / 停拍之前）。 */
export type StopTriggerSide = 'entry';

export interface ChartTrack {
  /** 轨道唯一 id，音符通过 trackId 引用。 */
  id: string;
  /** 轨道显示名，如「轨道 A」。 */
  name: string;
  /** 可选的轨道主题色（#rrggbb）。 */
  color?: string;
}

export interface BeatPoint {
  /** 拍点位置，整数格；常规拍点满足 tick % divisions === 0。 */
  tick: number;
  /** 可选标注。 */
  label?: string;
}

export interface TempoChange {
  /** 变速锚点，整数格（不能为 0；起始速度用 initialBpm）。 */
  tick: number;
  /** 新速度，拍/分钟，必须为有限正数。 */
  bpm: number;
}

export interface StopMark {
  /** 停拍锚点拍点，整数格。 */
  tick: number;
  /** 停拍持续的播放器毫秒数，必须为有限正数。 */
  durationMs: number;
  /** 触发侧约定，缺省按 'entry' 处理。 */
  triggerSide?: StopTriggerSide;
}

export type NoteType = 'tap' | 'hold';

export interface ChartNote {
  /** 谱面内唯一编号；报告会原样展示，例如 "n14"。 */
  id: string;
  trackId: string;
  type: NoteType;
  /** 触发（判定）拍点，整数格。 */
  tick: number;
  /** 长按结束拍点，整数格且必须大于 tick；仅 type === 'hold' 时存在。 */
  endTick?: number;
}

export interface ChartSettings {
  /** 相邻判定最小间隔阈值（毫秒）；实际 Δ < 该值时判为间隔过近，Δ === 阈值为边界通过。 */
  minJudgeGapMs?: number;
}

export interface ChartFile {
  format?: string;
  version?: number;
  title?: string;
  /** 每拍的整数格数，正整数。 */
  divisions: number;
  /** 起始速度（拍/分钟），有限正数。 */
  initialBpm: number;
  /** 拍点列表（可选；缺省时按 divisions 自动生成整拍网格）。 */
  beatPoints?: BeatPoint[];
  /** 速度变化列表（可选）。 */
  tempoChanges?: TempoChange[];
  /** 停拍列表（可选）。 */
  stops?: StopMark[];
  tracks: ChartTrack[];
  notes: ChartNote[];
  settings?: ChartSettings;
}

/** 校验并归一化后的谱面（数组均已排序、beatPoints 已补全）。 */
export interface NormalizedChart extends ChartFile {
  format: typeof CHART_FORMAT;
  version: typeof CHART_VERSION;
  title: string;
  beatPoints: BeatPoint[];
  tempoChanges: TempoChange[];
  stops: StopMark[];
  tracks: ChartTrack[];
  notes: ChartNote[];
  settings: Required<ChartSettings>;
  /** 谱面最末格（所有音符 / 拍点的最大 tick）。 */
  endTick: number;
}

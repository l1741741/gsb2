import { CHART_FORMAT, CHART_VERSION } from './types.ts';
import type { ChartFile } from './types.ts';

/**
 * 内置可自行生成的小谱面（确定性，无随机 / 时间依赖）。
 *
 * divisions = 8（一拍 8 个整数格），速度设计让每格毫秒数都是整数，
 * 测试表的预期值可以精确核对：
 * - 初始 125 BPM → 每格 60 ms（一拍 480 ms）
 * - tick 32（第 5 拍）变速到 150 BPM → 每格 50 ms
 * - tick 48（第 7 拍）同时变速到 100 BPM（每格 75 ms）并插入 500 ms 停拍，
 *   约定音符触发在停拍入口侧（t = 2720 ms），停拍出口 t = 3220 ms
 *
 * 覆盖场景：
 * - 速度突变：tick 32 的 125→150、tick 48 的 150→100
 * - 长按跨过停拍：n08（tick 40→56），其播放器时长包含 500 ms 停拍
 * - 同轨冲突：A 轨 n05/n06 长按重叠；n07 点按夹在 n06 中；
 *   C 轨 n10/n11 间隔 60 ms；D 轨 n13/n14 间隔 75 ms
 * - 恰好接触边界：D 轨 n15（72→80）与 n16（80→88）端点相接，不算重叠；
 *   C 轨 n10/n11 的 60 ms 在阈值 60 时恰好等于边界（不判违规）
 * - 合法齐奏（跨轨道，保留并在报告列出编号）：
 *   U0 = n05(A 长按头)+n10(C) @480 ms；U1 = n01(A)+n02(B) @0 ms；
 *   U2 = n09(B)+n03(C)+n04(D) @4420 ms；U3 = n12(C 点按)+n16(D 长按头) @5620 ms
 *   （n05 同时卷入 A 轨自身的长按重叠，体现「跨轨齐奏合法、同轨冲突另算」）。
 */
export const SAMPLE_ID = 'sample-47578';
export const SAMPLE_DIVISIONS = 8;
export const SAMPLE_DEFAULT_THRESHOLD_MS = 80;
export const SAMPLE_STOP_DURATION_MS = 500;

export const SAMPLE_TRACKS = [
  { id: 'lane-A', name: '轨道 A', color: '#ff6b81' },
  { id: 'lane-B', name: '轨道 B', color: '#4dd0e1' },
  { id: 'lane-C', name: '轨道 C', color: '#81c784' },
  { id: 'lane-D', name: '轨道 D', color: '#ffd54f' },
] as const;

export function buildSampleChart(): ChartFile {
  const beatPoints = Array.from({ length: 13 }, (_, beat) => ({ tick: beat * SAMPLE_DIVISIONS }));
  return {
    format: CHART_FORMAT,
    version: CHART_VERSION,
    title: '示例谱面 · 变速 / 停拍 / 同轨冲突 / 齐奏',
    divisions: SAMPLE_DIVISIONS,
    initialBpm: 125,
    beatPoints,
    tempoChanges: [
      { tick: 32, bpm: 150 },
      { tick: 48, bpm: 100 },
    ],
    stops: [{ tick: 48, durationMs: SAMPLE_STOP_DURATION_MS, triggerSide: 'entry' }],
    tracks: SAMPLE_TRACKS.map((track) => ({ ...track })),
    notes: [
      // U1 合法齐奏 @0ms：A/B 各一个点按
      { id: 'n01', trackId: 'lane-A', type: 'tap', tick: 0 },
      { id: 'n02', trackId: 'lane-B', type: 'tap', tick: 0 },

      // A 轨：n05(8→16) 与 n06(12→20) 长按重叠 4 格；n07@18 夹在 n06 内
      { id: 'n05', trackId: 'lane-A', type: 'hold', tick: 8, endTick: 16 },
      { id: 'n06', trackId: 'lane-A', type: 'hold', tick: 12, endTick: 20 },
      { id: 'n07', trackId: 'lane-A', type: 'tap', tick: 18 },

      // B 轨：n08(40→56) 跨过 tick48 的停拍；n09@64 参与 U2 三轨齐奏
      { id: 'n08', trackId: 'lane-B', type: 'hold', tick: 40, endTick: 56 },
      { id: 'n09', trackId: 'lane-B', type: 'tap', tick: 64 },

      // C 轨：n10@8 与 n11@9 相邻 60ms（阈值 80 判、阈值 60 边界通过）；
      // n03@64 参与 U2；n12@80 与 D 轨 n16 长按头构成 U3
      { id: 'n10', trackId: 'lane-C', type: 'tap', tick: 8 },
      { id: 'n11', trackId: 'lane-C', type: 'tap', tick: 9 },
      { id: 'n03', trackId: 'lane-C', type: 'tap', tick: 64 },
      { id: 'n12', trackId: 'lane-C', type: 'tap', tick: 80 },

      // D 轨：n04@64 参与 U2；n13@68/n14@69 相邻 75ms；
      // n15(72→80) 与 n16(80→88) 恰好端点接触；n16 头部参与 U3；n17@96 收尾
      { id: 'n04', trackId: 'lane-D', type: 'tap', tick: 64 },
      { id: 'n13', trackId: 'lane-D', type: 'tap', tick: 68 },
      { id: 'n14', trackId: 'lane-D', type: 'tap', tick: 69 },
      { id: 'n15', trackId: 'lane-D', type: 'hold', tick: 72, endTick: 80 },
      { id: 'n16', trackId: 'lane-D', type: 'hold', tick: 80, endTick: 88 },
      { id: 'n17', trackId: 'lane-D', type: 'tap', tick: 96 },
    ],
    settings: { minJudgeGapMs: SAMPLE_DEFAULT_THRESHOLD_MS },
  };
}

/** 测试表中的一行：某拍 / 格位置的预期播放器毫秒值。 */
export interface ExpectedTimeRow {
  tick: number;
  /** 拍坐标文本，如 "6.00"。 */
  beatText: string;
  /** 预期播放器时间（毫秒，entry 侧约定）。 */
  expectedMs: number;
  /** 该位置上的谱面事件说明。 */
  context: string;
  /** 该行关联的音符编号（用于核对选中音符）。 */
  noteIds?: string[];
  /**
   * true 表示 expectedMs 是「播放器时间坐标」（停拍出口这类同一 tick 对应两个时间的点），
   * 核对时用 tickAtTime 反查谱面位置应等于 tick；缺省用 timeAtTick(tick) 正查。
   */
  viaTimeInverse?: boolean;
}

/**
 * 给测试 / 界面核对表用的预期毫秒值。
 * 计算依据见文件头：125BPM×8格=60ms/格；tick32 后 150BPM=50ms/格；
 * tick48 入口 2720，停拍 +500 → 出口 3220；之后 100BPM=75ms/格。
 */
export const EXPECTED_TIME_TABLE: ExpectedTimeRow[] = [
  { tick: 0, beatText: '0.00', expectedMs: 0, context: '第 1 拍起始；U1 齐奏 n01+n02', noteIds: ['n01', 'n02'] },
  { tick: 8, beatText: '1.00', expectedMs: 480, context: '125 BPM：8 格 × 60 ms；n05 长按头、n10', noteIds: ['n05', 'n10'] },
  { tick: 9, beatText: '1.125', expectedMs: 540, context: 'n11；与 n10 实际相差 60 ms（边界用例）', noteIds: ['n11'] },
  { tick: 16, beatText: '2.00', expectedMs: 960, context: 'n05 长按尾（endTick=16，与 n06 头部 tick12 已重叠）', noteIds: ['n05'] },
  { tick: 18, beatText: '2.25', expectedMs: 1080, context: 'n07 点按，夹在 n06(12→20) 内', noteIds: ['n07'] },
  { tick: 20, beatText: '2.50', expectedMs: 1200, context: 'n06 长按尾' },
  { tick: 32, beatText: '4.00', expectedMs: 1920, context: '速度突变 125→150 边界（新速度自此后生效）' },
  { tick: 40, beatText: '5.00', expectedMs: 2320, context: '150 BPM：1920 + 8×50；n08 跨停拍长按住头', noteIds: ['n08'] },
  { tick: 48, beatText: '6.00', expectedMs: 2720, context: '同拍点变速 150→100 + 停拍 500ms；音符触发于停拍入口侧' },
  { tick: 48 + 0, beatText: '6.00（停拍出口）', expectedMs: 3220, context: '停拍结束：播放器走过 500ms，谱面仍在 tick48；此后 100 BPM', noteIds: [], viaTimeInverse: true },
  { tick: 56, beatText: '7.00', expectedMs: 3820, context: '3220 + 8×75；n08 长按尾（跨过停拍）', noteIds: ['n08'] },
  { tick: 64, beatText: '8.00', expectedMs: 4420, context: 'U2 三轨齐奏 n03(C)+n04(D)+n09(B)', noteIds: ['n03', 'n04', 'n09'] },
  { tick: 68, beatText: '8.50', expectedMs: 4720, context: 'n13' },
  { tick: 69, beatText: '8.625', expectedMs: 4795, context: 'n14；与 n13 实际相差 75 ms', noteIds: ['n14'] },
  { tick: 72, beatText: '9.00', expectedMs: 5020, context: 'n15 长按头' },
  { tick: 80, beatText: '10.00', expectedMs: 5620, context: 'n15 尾 = n16 头（恰好接触，不重叠）；U3 n12+n16', noteIds: ['n12', 'n16'] },
  { tick: 88, beatText: '11.00', expectedMs: 6220, context: 'n16 长按尾' },
  { tick: 96, beatText: '12.00', expectedMs: 6820, context: '谱面结束；n17', noteIds: ['n17'] },
];

/** 阈值核对用例：不同阈值下示例谱面应得到的问题编号集合（与 rules 输出 id 对应）。 */
export interface ExpectedThresholdCase {
  thresholdMs: number;
  label: string;
  expectedIssueIds: string[];
  expectedCount: number;
}

export const EXPECTED_THRESHOLD_CASES: ExpectedThresholdCase[] = [
  {
    thresholdMs: 80,
    label: '默认阈值 80ms：两条间隔 + 一处重叠 + 一处夹点',
    expectedIssueIds: [
      'hold-overlap:lane-A:n05|n06',
      'tap-in-hold:lane-A:n06|n07',
      'judge-gap:lane-C:n10|n11',
      'judge-gap:lane-D:n13|n14',
    ],
    expectedCount: 4,
  },
  {
    thresholdMs: 75,
    label: '阈值 75ms：n13/n14 的 Δ=75 恰好等于边界，不判',
    expectedIssueIds: [
      'hold-overlap:lane-A:n05|n06',
      'tap-in-hold:lane-A:n06|n07',
      'judge-gap:lane-C:n10|n11',
    ],
    expectedCount: 3,
  },
  {
    thresholdMs: 60,
    label: '阈值 60ms：n10/n11 的 Δ=60 恰好等于边界，不判；只剩结构问题',
    expectedIssueIds: [
      'hold-overlap:lane-A:n05|n06',
      'tap-in-hold:lane-A:n06|n07',
    ],
    expectedCount: 2,
  },
];

/** 示例谱面中应出现的合法齐奏组（按时间排序；编号按轨道顺序排列）。 */
export const EXPECTED_UNISONS: Array<{ tick: number; timeMs: number; noteIds: string[] }> = [
  { tick: 0, timeMs: 0, noteIds: ['n01', 'n02'] },
  { tick: 8, timeMs: 480, noteIds: ['n05', 'n10'] },
  { tick: 64, timeMs: 4420, noteIds: ['n09', 'n03', 'n04'] },
  { tick: 80, timeMs: 5620, noteIds: ['n12', 'n16'] },
];

/**
 * 共享类型定义。
 *
 * 时间单位统一为毫秒（与外包交付的标注一致），帧率只在帧采样阶段引入。
 */

/** 外包交付的单条口型区间（毫秒）。viseme 允许为 null/空字符串，表示缺标签。 */
export interface LipSegmentInput {
  id: string;
  viseme: string | null;
  startMs: number;
  endMs: number;
  accent?: boolean;
}

/** 口型到面部姿势的对应表条目。 */
export interface FacePose {
  viseme: string;
  label: string;
  /** 开口度 0（完全闭口）~ 1（最大开口）。 */
  openness: number;
  /** 圆唇度 0~1。 */
  rounded: number;
  /** 嘴部横向展开 0~1。 */
  width: number;
  /** 是否为闭唇类口型（M/B/P 等），闭唇类参与强制合唇窗。 */
  closed?: boolean;
}

export interface PoseTable {
  /** 中性表情键名，缺标签与停顿时回退到它。 */
  neutral: string;
  poses: Record<string, FacePose>;
}

export interface BuildOptions {
  /** 相邻音节过渡宽度（毫秒），短片段的包络允许交叠。 */
  transitionMs: number;
  /** 闭唇口型必须完全合上的最短区间（毫秒）。 */
  minClosureMs: number;
}

/** 归一化后的音节段。 */
export interface ResolvedSegment {
  id: string;
  /** 解析后实际使用的 viseme 键，永不为空。 */
  viseme: string;
  /** 原始标注值，缺失时为 null。 */
  rawViseme: string | null;
  startMs: number;
  endMs: number;
  accent: boolean;
  /** 是否因缺标签回退到中性表情。 */
  neutralFallback: boolean;
  /** 是否因标签在对应表中查不到而回退。 */
  unknownLabel: boolean;
}

/** 闭唇强制合唇窗。 */
export interface ClosureWindow {
  segmentId: string;
  viseme: string;
  startMs: number;
  endMs: number;
  centerMs: number;
  /** 窗口是否因短于 minClosureMs 而向两侧扩展过。 */
  extended: boolean;
}

export interface LipTrack {
  characterId: string;
  segments: ResolvedSegment[];
  poseTable: PoseTable;
  options: BuildOptions;
  closureWindows: ClosureWindow[];
  missingLabelIds: string[];
  unknownLabelIds: string[];
  /** 对应表中全部 viseme 的稳定排序列，作为权重表的固定列。 */
  visemeKeys: string[];
  durationMs: number;
}

/** 某一时刻的面部姿势混合结果。 */
export interface PoseBlend {
  dominantViseme: string;
  openness: number;
  rounded: number;
  width: number;
  /** 当前是否落在强制合唇窗内。 */
  closureLocked: boolean;
  /** 各 viseme 的归一化权重，合计恒为 1。 */
  weights: Record<string, number>;
}

export interface ShotInput {
  id: string;
  /** 源轨道切点（毫秒）。 */
  sourceStartMs: number;
  sourceEndMs: number;
  /** 重设后的片段起点（本地时间原点），默认 0。 */
  newStartMs?: number;
}

export interface Shot {
  id: string;
  track: LipTrack;
  sourceStartMs: number;
  sourceEndMs: number;
  newStartMs: number;
  durationMs: number;
  /** 切点起点处源轨道姿势（半句开头也有确定姿势）。 */
  head: PoseBlend;
  /** 切点末尾处源轨道姿势。 */
  tail: PoseBlend;
}

/** 统一帧采样结构，预览逐帧与文件导出共用。 */
export interface FrameSample {
  frame: number;
  fps: number;
  /** 片段（或完整源轨）本地时间。 */
  localMs: number;
  /** 对应的源轨道时间；完整源轨时与 localMs 相等。 */
  sourceMs: number;
  dominantViseme: string;
  closureLocked: boolean;
  weights: Record<string, number>;
}

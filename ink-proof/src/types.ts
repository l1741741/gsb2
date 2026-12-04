/**
 * Ink Proof —— 笔迹文件与笔触模拟的核心类型。
 *
 * 坐标约定：
 * - InkPoint.x / y 永远是「归一化文档坐标」，取值 0..1，相对 InkFile.canvas。
 * - InkFile.canvas.width / height 是文档原始像素尺寸（样例为 800x600，
 *   即「上百像素宽的原尺寸」）。所有笔宽、速度都以「文档像素 / 毫秒」计，
 *   显示缩放与导出倍率只在最外层做等比变换，不改变数据本身。
 * - InkPoint.t 是毫秒时间戳。规范文件中为相对整个文档起点的全局时间轴，
 *   同一笔内单调不减；笔与笔之间的空隙是抬笔时间，渲染时绝不跨笔连接。
 * - InkPoint.p 是压力，0..1；0 表示无压力（允许出现，宽度模型必须稳定）。
 */

export const INK_FORMAT = 'ink-proof/1' as const;

export interface CanvasSpec {
  /** 文档原始宽度（文档像素） */
  width: number;
  /** 文档原始高度（文档像素） */
  height: number;
}

export interface InkPoint {
  /** 归一化 x（0..1） */
  x: number;
  /** 归一化 y（0..1，屏幕坐标系，向下为正） */
  y: number;
  /** 毫秒时间戳（全局时间轴） */
  t: number;
  /** 压力 0..1 */
  p: number;
}

export interface InkStroke {
  /** 可选笔画 id */
  id?: string;
  /** 可选笔画颜色（CSS 颜色）；缺省用 BrushSettings.inkColor */
  color?: string;
  /** 该笔的采样点，按采集顺序排列 */
  points: InkPoint[];
}

/**
 * 用户可调的笔触模拟参数。长度单位均为文档像素；速度单位为文档像素/秒。
 * 这些参数同时驱动屏幕回放与 PNG 导出，保证「所见即所导出」。
 */
export interface BrushSettings {
  /** 满压力时的笔宽上限（文档像素） */
  maxWidth: number;
  /** 零压力时的笔宽下限（文档像素，可为 0） */
  minWidth: number;
  /** 压力响应指数：<1 低压力更粗，>1 低压力更细 */
  pressureGamma: number;
  /** 速度响应强度 0..1：越快越细的程度 */
  speedResponse: number;
  /** 速度参考值（文档像素/秒），达到该速度时速度衰减接近满幅 */
  speedRef: number;
  /** 笔宽时间平滑强度 0..1，抑制压力抖动 */
  widthSmoothing: number;
  /** 墨迹不透明度 0..1（整笔作为一个图层一次性合成） */
  inkAlpha: number;
  /** 墨迹颜色 */
  inkColor: string;
  /**
   * ribbon：连续平滑 Ribbon + 每笔独立图层（推荐，交叉不重复加深）。
   * segments：逐段 Butt 四边形直接叠加（对照模式，复现尖角/交叉加深）。
   */
  pipeline: 'ribbon' | 'segments';
}

export interface InkFile {
  format: typeof INK_FORMAT;
  canvas: CanvasSpec;
  strokes: InkStroke[];
  /** 导出/样例携带的推荐笔触设置，导入时可恢复 */
  brush?: BrushSettings;
  /** 来源文件名或说明 */
  source?: string;
}

/** 渲染叠加层开关（仅屏幕校样，不进入导出 PNG） */
export interface OverlayOptions {
  /** 原始采样点 */
  points: boolean;
  /** 原始采样折线 */
  polyline: boolean;
  /** 问题标记（转弯/稀疏/自交/相接） */
  issues: boolean;
  /** 文档网格与边框 */
  grid: boolean;
}

export const DEFAULT_BRUSH: BrushSettings = {
  maxWidth: 6.5,
  minWidth: 0.8,
  pressureGamma: 0.9,
  speedResponse: 0.55,
  speedRef: 1000,
  widthSmoothing: 0.35,
  inkAlpha: 0.9,
  inkColor: '#16233b',
  pipeline: 'ribbon',
};

export const DEFAULT_OVERLAYS: OverlayOptions = {
  points: true,
  polyline: false,
  issues: true,
  grid: true,
};

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, u: number): number {
  return a + (b - a) * u;
}

/** 平滑阶跃 */
export function smoothstep(u: number): number {
  const x = clamp01(u);
  return x * x * (3 - 2 * x);
}

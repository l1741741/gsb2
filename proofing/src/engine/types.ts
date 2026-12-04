// 校样页核心类型定义。引擎不依赖 DOM，可同时在浏览器与 Node 测试/批处理脚本中运行。

export type Vec3 = [number, number, number];
/** sRGB 0..255 整数分量（管线内部用浮点，输出时四舍五入）。 */
export type RGB = [number, number, number];

export type CameraMode = 'perspective' | 'ortho';
export type MaterialSide = 'double' | 'front' | 'back';
export type OverlayMode = 'none' | 'overcap' | 'heat';
export type BackgroundOverride = 'scene' | 'white' | 'light' | 'checker';

/** 相机状态。yaw/pitch 为角度；轨道球约定见 math.ts 的 cameraBasis。 */
export interface CameraState {
  mode: CameraMode;
  target: Vec3;
  yawDeg: number;
  pitchDeg: number;
  /** 透视相机到 target 的距离。 */
  distance: number;
  /** 透视：垂直视场角（度）。 */
  fovDeg: number;
  /** 正交：target 平面处的可视高度（世界单位）。 */
  orthoHeight: number;
  near: number;
  far: number;
}

export interface MaterialDef {
  id?: string;
  name?: string;
  rgb: RGB;
  /** 不透明度 0..1；1 为不透明。 */
  alpha: number;
  side: MaterialSide;
}

/** 场景文件中的网格：局部三角网格。positions 为扁平 xyz（长度 3N）。 */
export interface MeshDef {
  id: string;
  name?: string;
  positions: number[];
  /** 可选；扁平三角形索引，长度为 3 的倍数。缺省时每 3 个 position 顶点构成一个三角形。 */
  indices?: number[];
  /** 材质 id（指向顶层 materials）或内联材质。 */
  material?: string | MaterialDef;
}

/** 实例变换：TRS（角度为度，欧拉顺序 Y→X→Z）或 16 元素列主序矩阵（WebGL 约定）。 */
export interface InstanceDef {
  id: string;
  name?: string;
  mesh: string;
  position?: Vec3;
  rotationDeg?: Vec3;
  scale?: number | Vec3;
  matrix?: number[];
  /** 覆盖网格材质：材质 id 或内联材质。 */
  material?: string | MaterialDef;
}

export interface BackgroundDef {
  kind: 'solid' | 'checker';
  rgb?: RGB;
  rgbA?: RGB;
  rgbB?: RGB;
  /** 屏幕棋盘格边长（缓冲像素）。 */
  cellPx?: number;
}

/** 本地场景文件格式（proof-acrylic-scene v1）。 */
export interface SceneFile {
  format?: string;
  version?: number;
  name?: string;
  sourceName?: string;
  background?: BackgroundDef | RGB | string;
  camera?: Partial<CameraState>;
  materials?: MaterialDef[] | Record<string, MaterialDef>;
  meshes: MeshDef[];
  instances: InstanceDef[];
}

/** 已解析到世界空间的三角形（渲染与拾取的最小单位）。 */
export interface WorldTriangle {
  /** 构建序号，仅用于调试展示，不参与任何排序键。 */
  buildId: number;
  instanceId: string;
  instanceName: string;
  meshId: string;
  meshName: string;
  /** 网格内三角形序号。 */
  triIndex: number;
  a: Vec3;
  b: Vec3;
  c: Vec3;
  /** 几何法线（单位化，由绕序决定）。 */
  normal: Vec3;
  /** 材质稳定键：同一材质的所有三角形共享。 */
  materialKey: string;
  material: MaterialDef;
}

export interface LoadedScene {
  name: string;
  sourceName: string;
  background: BackgroundDef;
  fixedCamera: CameraState;
  materialMap: Map<string, MaterialDef>;
  meshMap: Map<string, MeshDef>;
  /** 当前实例顺序；“重排实例顺序”只改这个数组的次序。 */
  instances: InstanceDef[];
  triangles: WorldTriangle[];
  boundsMin: Vec3;
  boundsMax: Vec3;
  /** 包围球半径（用于容差自适应等）。 */
  boundsRadius: number;
}

export interface Ray {
  origin: Vec3;
  dir: Vec3;
}

export interface RawHit {
  t: number;
  point: Vec3;
  tri: WorldTriangle;
  /** 射线方向与几何法线的点积符号决定朝向。 */
  facing: 'front' | 'back';
  /** 重心坐标（调试用）。 */
  u: number;
  v: number;
}

/** 合并后的一个合成层（近→远编号在 LayerInfo.index 中给出）。 */
export interface LayerInfo {
  index: number;
  /** 代表深度（簇内最近命中的 t）。 */
  t: number;
  point: Vec3;
  rgb: RGB;
  alpha: number;
  side: MaterialSide;
  facing: 'front' | 'back';
  transparent: boolean;
  materialKey: string;
  materialName: string;
  instanceId: string;
  instanceName: string;
  meshId: string;
  meshName: string;
  triIndex: number;
  /** 该层由多少个原始三角形命中合并而来（相接边重复命中时 >1）。 */
  rawHitCount: number;
  mergedHits: Array<{ instanceName: string; meshName: string; triIndex: number; t: number; facing: string }>;
  /** 同深度簇内存在不同材质（真正的相交线/重合面）。 */
  tie: boolean;
  /** 若本层不透明：其后方（更远）被截断的层数。 */
  truncatesFarLayers: number;
  /** 被本层截断的远处层描述（供检查面板说明）。 */
  truncatedNames: string[];
}

export interface BlendStep {
  /** 对应 LayerInfo.index（近→远编号）；合成按远→近执行。 */
  layerIndex: number;
  label: string;
  sourceRgb: RGB;
  sourceAlpha: number;
  /** 叠加前目标色（已包含更远层与背景）。 */
  before: RGB;
  /** source-over 叠加后的颜色（字节舍入）。 */
  after: RGB;
  /** 浮点结果（0..255），便于对照。 */
  afterFloat: RGB;
  truncated: boolean;
}

export interface PixelResult {
  x: number;
  y: number;
  ray: Ray;
  background: RGB;
  /** 原始三角形命中（按深度排序后）。 */
  rawHits: RawHit[];
  /** 合并后的合成层，近→远。 */
  layers: LayerInfo[];
  /** 混色步骤，远→近执行顺序。 */
  steps: BlendStep[];
  /** 最终像素 RGBA（字节）。 */
  finalRGBA: [number, number, number, number];
  /** 最终 RGB 浮点。 */
  finalFloat: RGB;
  transparentLayerCount: number;
  overCap: boolean;
  cap: number;
  flags: string[];
}

export interface RenderOptions {
  width: number;
  height: number;
  camera: CameraState;
  /** 重合深度容差（世界单位）。 */
  mergeEps: number;
  /** 是否把同材质、同深度簇的重复命中合并为一层。 */
  mergeSameMaterial: boolean;
  /** 透明层工作上限（预算告警线，渲染永不丢层）。 */
  cap: number;
  overlay: OverlayMode;
  backgroundOverride: BackgroundOverride;
  onProgress?: (progress: number) => void;
  isCancelled?: () => boolean;
}

export interface RenderStats {
  width: number;
  height: number;
  pixelCount: number;
  triangleCount: number;
  rawHitCount: number;
  maxTransparentLayers: number;
  /** histogram[k] = 透明层数恰好为 k 的像素数。 */
  layerHistogram: number[];
  overCapPixels: number;
  overCapMaxLayers: number;
  renderMs: number;
  cancelled: boolean;
}

export interface RenderResult {
  width: number;
  height: number;
  /** RGBA 字节缓冲，长度 width*height*4。 */
  data: Uint8ClampedArray;
  stats: RenderStats;
}

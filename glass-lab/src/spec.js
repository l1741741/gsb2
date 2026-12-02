// 玻璃材质比较台 —— 唯一的参数事实来源。
// 浏览器渲染、对比度测量、Node 参考模型与生成工具都从这里取数，
// 保证「同一块测试图案 / 同一组材质档位 / 同一批设备分辨率」可复现。

export const APP_TITLE = '展柜磨砂玻璃材质比较台';

// ---------------------------------------------------------------------------
// 标准测试图案（与 src/pattern-data.js 的像素生成器严格对应）
// 画布坐标系：原点在左上角，单位为图案像素；纹理上传时 flipY，
// 因此图案顶部对应测试板平面的 v=1（世界坐标上方）。
// ---------------------------------------------------------------------------
export const PATTERN = {
  width: 1600,
  height: 1200,
  background: [22, 28, 40], // 图表留白区底色（深靛蓝）
  border: [236, 240, 248], // 外框线颜色
  // 彩色格：12 列 × 6 行，列为 12 个色相，行为 6 档明度
  colorGrid: {
    x: 96, y: 72,
    cols: 12, rows: 6,
    cellW: 1408 / 12,
    cellH: 110,
    hueStep: 30, // 第 c 列 hue = c * 30
    sat: 0.8,
    lightStart: 0.24,
    lightStep: 0.115,
  },
  // 16 级灰阶 ramp
  grayRamp: { x: 96, y: 772, steps: 16, w: 1408, h: 96 },
  // 高对比黑白棋盘（对比度主指标取样区）
  checker: {
    x: 96, y: 908,
    cols: 12, rows: 2,
    cellW: 1408 / 12,
    cellH: 120,
  },
};

// 遮挡示例小卡片图案（右侧遮挡 rig 上的迷你棋盘 + 色块）
export const OCCLUSION_CARD = {
  width: 512,
  height: 512,
  checker: { x: 24, y: 24, cols: 8, rows: 6, cell: 56 },
  colorStrip: { y: 384, h: 104, colors: [
    [229, 72, 77], [63, 157, 91], [59, 130, 246], [245, 179, 1], [176, 97, 224],
  ] },
};

// ---------------------------------------------------------------------------
// 三维场景布局（世界单位 ≈ 米）。测量正交机位以测试板中心为目标。
// ---------------------------------------------------------------------------
export const BOARD = { cx: 0, cy: 1.48, cz: -0.62, w: 2.5, h: 1.875 }; // 4:3，与图案同比例
export const GLASS = { cx: 0, cy: 1.62, cz: 0.35, w: 3.7, h: 2.34 };   // 玻璃覆盖范围
export const PLINTH_TOP = 0.54;

// 独立测光 rig（分辨率扫描用）：图案板与玻璃都以原点为中心，正交正拍、无展台物体遮挡
export const MEASURE_BOARD = { w: 2.5, h: 1.875, z: 0 };
export const MEASURE_GLASS = { w: GLASS.w, h: GLASS.h, z: 0.5 };

// 固定灯光（切换材质/相机时绝不改变）
export const LIGHTS = {
  key: { pos: [4.5, 6.5, 5.5], color: [1.0, 0.92, 0.8], intensity: 1.05 },
  fill: { pos: [-5.0, 3.5, 3.5], color: [0.68, 0.8, 1.0], intensity: 0.5 },
  ambient: [0.3, 0.34, 0.42],
};

// ---------------------------------------------------------------------------
// 材质档位。radiusCss 是「CSS 像素」尺度的模糊支撑半径（物理上对应
// 磨砂散射角在屏幕上的投影）；渲染时乘以设备 dpr 得到设备像素半径。
// scatter 是乳白散射混合量；refr 是平面折射屏幕偏移强度；
// rough 控制高光展宽；taps 为金色螺旋采样点数（着色器上限 32）。
// ---------------------------------------------------------------------------
export const MATERIALS = [
  {
    id: 'none', name: '关闭玻璃', short: '关玻璃', kind: 'none',
    desc: '不绘制玻璃 pass，直接呈现场景，作为对比度基线。',
    radiusCss: 0, sigmaFactor: 0.5, taps: 0, scatter: 0,
    tint: [1, 1, 1], milk: [1, 1, 1], refr: 0, rough: 1, reflect: 0, edge: 0,
  },
  {
    id: 'clear', name: '透明玻璃', short: '透明', kind: 'glass',
    desc: '近乎无散射：极轻的折射偏移、Fresnel 反射与边缘高光。',
    radiusCss: 1.2, sigmaFactor: 0.5, taps: 16, scatter: 0.02,
    tint: [0.965, 0.99, 1.0], milk: [0.92, 0.96, 1.0],
    refr: 0.010, rough: 0.05, reflect: 0.9, edge: 0.35,
  },
  {
    id: 'frost1', name: '磨砂 Ⅰ · 细砂', short: '细砂', kind: 'glass',
    desc: '细颗粒磨砂：轻度卷积模糊 + 极轻乳白散射，色块与刻度仍清晰。',
    radiusCss: 4.5, sigmaFactor: 0.55, taps: 20, scatter: 0.03,
    tint: [0.95, 0.985, 1.0], milk: [0.93, 0.965, 1.0],
    refr: 0.016, rough: 0.25, reflect: 0.7, edge: 0.7,
  },
  {
    id: 'frost2', name: '磨砂 Ⅱ · 中砂', short: '中砂', kind: 'glass',
    desc: '中等磨砂：棋盘边缘明显软化，彩色格可辨但边界发虚。',
    radiusCss: 11.0, sigmaFactor: 0.55, taps: 24, scatter: 0.06,
    tint: [0.94, 0.98, 1.0], milk: [0.94, 0.97, 1.0],
    refr: 0.02, rough: 0.45, reflect: 0.55, edge: 1.0,
  },
  {
    id: 'frost3', name: '磨砂 Ⅲ · 粗砂', short: '粗砂', kind: 'glass',
    desc: '粗颗粒磨砂：高对比棋盘接近灰阶，彩色格只剩大色块关系。',
    radiusCss: 22.0, sigmaFactor: 0.6, taps: 28, scatter: 0.1,
    tint: [0.93, 0.975, 1.0], milk: [0.95, 0.975, 1.0],
    refr: 0.024, rough: 0.7, reflect: 0.4, edge: 1.2,
  },
  {
    id: 'frost4', name: '磨砂 Ⅳ · 浓雾', short: '浓雾', kind: 'glass',
    desc: '重度磨砂：细节被散射抹平，仅保留明暗与大色块倾向。',
    radiusCss: 40.0, sigmaFactor: 0.62, taps: 32, scatter: 0.16,
    tint: [0.92, 0.97, 1.0], milk: [0.96, 0.98, 1.0],
    refr: 0.028, rough: 0.92, reflect: 0.3, edge: 1.4,
  },
];

export const materialById = (id) => MATERIALS.find((m) => m.id === id) ?? MATERIALS[1];

// ---------------------------------------------------------------------------
// 设备分辨率档位：CSS 视口 × DPR = 实际渲染缓冲。
// 测量机位用正交投影把 4:3 测试板 contain 进缓冲，因此不同档位下
// 测试图案在设备像素中的大小不同；磨砂半径按 CSS 像素 × DPR 缩放。
// ---------------------------------------------------------------------------
export const DEVICE_PROFILES = [
  { id: 'phone-se', label: '手机 SE · 375×667 @2x', cssW: 375, cssH: 667, dpr: 2 },
  { id: 'phone-pro', label: '手机 · 390×844 @3x', cssW: 390, cssH: 844, dpr: 3 },
  { id: 'tablet', label: '平板 · 820×1180 @2x', cssW: 820, cssH: 1180, dpr: 2 },
  { id: 'desktop', label: '桌面 · 1440×900 @1x', cssW: 1440, cssH: 900, dpr: 1 },
  { id: 'retina', label: '桌面 Retina · 1440×900 @2x', cssW: 1440, cssH: 900, dpr: 2 },
];

export const profileBuffer = (p) => ({ w: Math.round(p.cssW * p.dpr), h: Math.round(p.cssH * p.dpr) });

// 测光补丁：以单元中心为中心、半边长 = 单元短边 × 该比例的方形区域平均。
// 棋盘主指标用 0.30（覆盖单元中央 60%），兼顾抗噪与对磨砂模糊的敏感度。
export const MEASURE_PATCH = { checker: 0.3, color: 0.1, gray: 0.12 };

// 正交测量机位的视锥与测试板在缓冲中的像素矩形（原点左下）。
// 测光 rig 中图案板以原点为中心、宽高比与图案一致（4:3）。
export function measureLayout(width, height) {
  const aspect = width / height;
  const boardAspect = MEASURE_BOARD.w / MEASURE_BOARD.h;
  let halfH;
  let halfW;
  if (aspect >= boardAspect) {
    halfH = BOARD.h / 2;
    halfW = halfH * aspect;
  } else {
    halfW = BOARD.w / 2;
    halfH = halfW / aspect;
  }
  const pxPerWorld = height / (2 * halfH);
  const bw = BOARD.w * pxPerWorld;
  const bh = BOARD.h * pxPerWorld;
  return {
    halfW, halfH,
    rect: { x: (width - bw) / 2, y: (height - bh) / 2, w: bw, h: bh },
    pxPerPatternPixel: bw / PATTERN.width, // 图案像素 → 设备像素
  };
}

// 导出对照图的分辨率（均为 16:9，与舞台 CSS 比例一致）
export const EXPORT_SIZES = [
  { id: '1280x720', label: '1280 × 720（HD）', w: 1280, h: 720 },
  { id: '1920x1080', label: '1920 × 1080（FHD，推荐）', w: 1920, h: 1080 },
  { id: '2560x1440', label: '2560 × 1440（QHD）', w: 2560, h: 1440 },
];

// 镜头预设（同一组灯光；切换材质不会改动相机状态）
export const SHOTS = [
  {
    id: 'main', name: '主视角 · 展柜全景', fov: 42,
    orbit: { target: [0, 1.45, 0.0], radius: 5.0, theta: 0.0, phi: 1.28 },
  },
  {
    id: 'measure-view', name: '测量正拍 · 测试板', fov: 40,
    orbit: { target: [0, BOARD.cy, BOARD.cz], radius: 3.3, theta: 0.0, phi: Math.PI / 2 },
  },
  {
    id: 'edge', name: '边缘特写 · 玻璃右缘', fov: 38,
    orbit: { target: [1.7, 1.6, GLASS.cz], radius: 1.7, theta: 0.55, phi: 1.36 },
  },
  {
    id: 'occlusion', name: '遮挡示例 · 右侧 rig', fov: 40,
    orbit: { target: [1.5, 0.85, -0.15], radius: 1.85, theta: 0.42, phi: 1.45 },
  },
  {
    id: 'ruler', name: '高度标记 · 标尺近景', fov: 38,
    orbit: { target: [-1.46, 1.5, -0.4], radius: 1.55, theta: -0.18, phi: 1.42 },
  },
];

export const shotById = (id) => SHOTS.find((s) => s.id === id) ?? SHOTS[0];

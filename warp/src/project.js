// 校正工程文件 schema 与默认参数（同构，浏览器与 CLI 共用）。
// 一个 .warp.json / project.json 即可复现整次校正：
//   source.path 相对工程文件所在目录；source.embedded 可为 dataURL（单文件自包含）。
//   guides[].points 是用户在源 PNG 上标注的原始像素坐标，求解只读取、不修改。
//   求解后写入 mesh（网格顶点的源图像坐标）与 diagnostics，CLI 可直接复用 mesh 精确复现。

export const SCHEMA_VERSION = 'warp-corrector-project/1';

export const DEFAULT_SETTINGS = Object.freeze({
  meshCols: 40,        // 无竖线约束时 u 方向兜底网格段数
  meshRows: 30,        // 无横线约束时 v 方向兜底网格段数
  guideSubdiv: 5,      // 相邻辅助线目标坐标之间的网格细分段数
  guideSamples: 96,    // 曲线误差统计/重采样点数
  smoothness: 0.06,    // 网格曲率正则权重（二阶差分）
  identityWeight: 0.02,// 单位映射先验权重（无约束区域退化为恒等）
  guideWeight: 1,      // 保留字段
  anchorWeight: 2,     // 辅助线对齐节点锚点权重
  crossWeight: 8,      // 横纵交点共享强锚点权重
  trustRadius: 0.035,  // 距约束目标线 <= 该规范距离：可信(255)
  trustBand: 0.12,     // <= 该规范距离：插值推测(128)，更远为无支撑(0)
  foldGuard: true,     // 解出现折叠单元时启用面积屏障 GN 精修
  cropMargin: 0,       // frame 裁切相对外框的外扩比例
  cgTolerance: 1e-10,
  cgMaxIterations: 3000,
  barrierWeight: 3,
  guardIterations: 6,
});

export const CROP_MODES = Object.freeze({
  none: 'none',     // 完整规范画布，无效区域在掩膜中标出
  frame: 'frame',   // 裁到最外横/纵辅助线围成的框架
  valid: 'valid',   // 裁到掩膜中最大的“全部有真实来源”矩形
});

let idCounter = 0;
export function nextId(prefix) {
  idCounter += 1;
  return `${prefix}${Date.now?.toString(36) ?? ''}${idCounter}${Math.random().toString(36).slice(2, 6)}`;
}

export function createProject(options = {}) {
  return {
    schema: SCHEMA_VERSION,
    name: options.name ?? 'poster-warp-project',
    source: {
      path: options.sourcePath ?? 'input.png',
      width: options.width ?? 0,
      height: options.height ?? 0,
      embedded: options.embedded ?? null,
    },
    output: {
      width: options.outputWidth ?? options.width ?? 0,
      height: options.outputHeight ?? options.height ?? 0,
    },
    guides: options.guides ?? [],
    crop: options.crop ?? CROP_MODES.none,
    settings: { ...DEFAULT_SETTINGS, ...(options.settings ?? {}) },
    mesh: options.mesh ?? null,
    diagnostics: options.diagnostics ?? null,
  };
}

/** 宽松地解析/补全工程对象，拒绝明显损坏的输入。 */
export function parseProject(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('工程文件不是 JSON 对象');
  if (raw.schema && raw.schema !== SCHEMA_VERSION) {
    throw new TypeError(`不支持的工程 schema: ${raw.schema}`);
  }
  const project = createProject({
    name: raw.name,
    sourcePath: raw.source?.path,
    width: raw.source?.width,
    height: raw.source?.height,
    embedded: raw.source?.embedded ?? null,
    outputWidth: raw.output?.width,
    outputHeight: raw.output?.height,
    guides: Array.isArray(raw.guides) ? raw.guides : [],
    crop: raw.crop ?? CROP_MODES.none,
    settings: raw.settings ?? {},
    mesh: raw.mesh ?? null,
    diagnostics: raw.diagnostics ?? null,
  });
  if (!project.output.width || !project.output.height) {
    project.output.width = project.source.width;
    project.output.height = project.source.height;
  }
  if (!project.output.width || !project.output.height) {
    throw new TypeError('工程缺少输出尺寸（source.width/height 或 output.width/height）');
  }
  return project;
}

export function serializeProject(project) {
  return JSON.stringify(project, null, 2);
}

/** 把求解后的网格序列化为可 JSON 化的结构（保留全精度与非均匀坐标）。 */
export function serializeMesh(mesh) {
  return {
    cols: mesh.cols,
    rows: mesh.rows,
    uCoords: mesh.uCoords ? Array.from(mesh.uCoords) : null,
    vCoords: mesh.vCoords ? Array.from(mesh.vCoords) : null,
    nodes: Array.from({ length: mesh.mx.length }, (_, id) => [
      mesh.mx[id],
      mesh.my[id],
    ]),
  };
}

export function meshFromJSON(raw) {
  if (!raw || !Array.isArray(raw.nodes)) throw new TypeError('mesh 数据损坏');
  let cols = raw.cols;
  let rows = raw.rows;
  let uCoords = null;
  let vCoords = null;
  if (Array.isArray(raw.uCoords) && raw.uCoords.length > 1) {
    uCoords = Float64Array.from(raw.uCoords);
    cols = uCoords.length - 1;
  }
  if (Array.isArray(raw.vCoords) && raw.vCoords.length > 1) {
    vCoords = Float64Array.from(raw.vCoords);
    rows = vCoords.length - 1;
  }
  const expected = (cols + 1) * (rows + 1);
  if (raw.nodes.length !== expected) {
    throw new TypeError(`mesh 节点数 ${raw.nodes.length} 与网格 ${cols}x${rows} 不符（期望 ${expected}）`);
  }
  const mx = new Float64Array(expected);
  const my = new Float64Array(expected);
  raw.nodes.forEach((node, id) => {
    mx[id] = node[0];
    my[id] = node[1];
  });
  return { cols, rows, mx, my, uCoords, vCoords };
}

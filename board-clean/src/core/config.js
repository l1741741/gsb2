// 配置 schema、校验与保护区重叠规则。
//
// 坐标约定：所有形状坐标都是「输入 PNG 的原始像素坐标」，原点在左上角，
// 与处理后三张输出图的像素严格一一对应；配置不做任何缩放换算。
//
// 保护区 kind 与默认处理方式 / 叠绘优先级（数值越大越在上层）：
//   stamp  图章   → stamp-ink     只保留彩色印泥，纸底仍清成白色   priority 30
//   photo  照片   → photo-full    整区保留亮度修正后的彩色连续调   priority 20
//   region 通用保护 → keep-color  整区保留修正后彩色（其它例外）   priority 15
//   pencil 淡铅笔线 → line-enhance 区内用更强的局部线增强保细线    priority 10
// 用户可用 priority 与 treatment 覆盖；同优先级按 id 字典序，规则完全确定。

export const KIND_DEFAULTS = Object.freeze({
  stamp: { treatment: 'stamp-ink', priority: 30, label: '图章' },
  photo: { treatment: 'photo-full', priority: 20, label: '照片' },
  region: { treatment: 'keep-color', priority: 15, label: '保护区域' },
  pencil: { treatment: 'line-enhance', priority: 10, label: '淡铅笔线' },
  line: { treatment: 'line-enhance', priority: 10, label: '淡铅笔线' },
});

export const TREATMENTS = new Set([
  'auto',
  'stamp-ink',
  'photo-full',
  'keep-color',
  'line-enhance',
  'keep-clean',
]);

export const DEFAULT_PROCESSING = Object.freeze({
  // 明暗场：空白采样测得的纸色最终对齐到的目标白（0..255）
  paperTarget: 246,
  // 增益钳制，避免暗部被过度放大产生噪点/色带
  minGain: 0.6,
  maxGain: 2.2,
  // 估计局部纸色低于该值视为「过暗」（正常空白纸经修正前通常在 185 以上，
  // 明显阴影/污渍核心多在 120~155）。
  darkPaperLevel: 160,
  // 像素到最近空白采样中心的距离小于该值（原图像素）才算「有空白依据」
  basisRadius: 260,
  // 局部分位背景网格边长（像素）
  gridCell: 48,
  // 样本场 IDW 残差插值的距离尺度（像素）
  sampleScale: 240,
  // 全局默认边缘羽化宽度（像素，原值坐标）；0 表示硬边
  feather: 5,
  line: {
    whitePoint: 242,   // 高于此亮度的修正后像素清成纯白
    blackPoint: 118,   // 低于此亮度按浓墨处理
    knee0: 0.30,       // 全局墨量软膝：t 低于 knee0 时不压暗（平滑暗渍被洗白）
    knee1: 0.72,       // t 高于 knee1 时按浓墨
    signalStrength: 24, // 局部暗差达到该值视为满强度细线信号
    localSigma: 1.8,   // 局部背景估计半径
  },
  stamp: {
    chromaLow: 16,     // 色度显著性下限（0..255 通道差）
    chromaHigh: 64,    // 色度显著性上限
  },
});

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function fail(message) {
  const err = new Error(`配置无效：${message}`);
  err.code = 'CONFIG_INVALID';
  throw err;
}

/** 把任意形状描述归一化为 { shape: 'rect'|'ellipse'|'polygon', ... }。 */
export function normalizeShape(raw, where) {
  if (!raw || typeof raw !== 'object') fail(`${where} 必须是形状对象`);
  const kind = raw.shape ?? raw.type ?? 'rect';
  if (kind === 'rect') {
    let { x, y, width, height } = raw;
    if ([x, y, width, height].some((v) => !isFiniteNumber(v))) {
      // 兼容 x1/y1/x2/y2 写法
      if ([raw.x1, raw.y1, raw.x2, raw.y2].every(isFiniteNumber)) {
        x = Math.min(raw.x1, raw.x2);
        y = Math.min(raw.y1, raw.y2);
        width = Math.abs(raw.x2 - raw.x1);
        height = Math.abs(raw.y2 - raw.y1);
      } else {
        fail(`${where} 的 rect 需要有限的 x/y/width/height（原图坐标）`);
      }
    }
    if (width <= 0 || height <= 0) fail(`${where} 的 rect width/height 必须为正数`);
    return { shape: 'rect', x, y, width, height };
  }
  if (kind === 'ellipse') {
    const { cx, cy, rx, ry } = raw;
    if (![cx, cy, rx, ry].every(isFiniteNumber)) {
      fail(`${where} 的 ellipse 需要有限的 cx/cy/rx/ry`);
    }
    if (rx <= 0 || ry <= 0) fail(`${where} 的 ellipse rx/ry 必须为正数`);
    return { shape: 'ellipse', cx, cy, rx, ry };
  }
  if (kind === 'polygon') {
    if (!Array.isArray(raw.points) || raw.points.length < 3) {
      fail(`${where} 的 polygon 需要至少 3 个点的 points 数组`);
    }
    const points = raw.points.map((p, i) => {
      if (!Array.isArray(p) || p.length < 2 || !isFiniteNumber(p[0]) || !isFiniteNumber(p[1])) {
        fail(`${where} 第 ${i + 1} 个点必须是 [x, y] 有限数`);
      }
      return [p[0], p[1]];
    });
    return { shape: 'polygon', points };
  }
  fail(`${where} 的未知形状类型 "${kind}"（支持 rect/ellipse/polygon）`);
}

function normalizeEntry(raw, index, role) {
  if (!raw || typeof raw !== 'object') fail(`${role}[${index}] 必须是对象`);
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `${role === 'region' ? 'R' : 'B'}${index + 1}`;
  const shape = normalizeShape(raw, `${role}[${id}]`);
  const entry = {
    id,
    shape,
    label: typeof raw.label === 'string' ? raw.label : '',
    note: typeof raw.note === 'string' ? raw.note : '',
  };
  if (role === 'region') {
    const kind = typeof raw.kind === 'string' ? raw.kind.toLowerCase() : 'region';
    if (!KIND_DEFAULTS[kind]) {
      fail(`region[${id}] 的 kind "${raw.kind}" 不支持（stamp/photo/pencil/region）`);
    }
    const kd = KIND_DEFAULTS[kind];
    entry.kind = kind;
    entry.kindLabel = kd.label;
    entry.treatment = raw.treatment && raw.treatment !== 'auto' ? raw.treatment : kd.treatment;
    if (!TREATMENTS.has(entry.treatment)) {
      fail(`region[${id}] 的 treatment "${entry.treatment}" 不支持`);
    }
    entry.priority = isFiniteNumber(raw.priority) ? raw.priority : kd.priority;
    entry.feather = isFiniteNumber(raw.feather) ? Math.max(0, raw.feather) : null; // null → 全局默认
    entry.featherOverride = entry.feather;
  } else {
    entry.feather = isFiniteNumber(raw.feather) ? Math.max(0, raw.feather) : 0;
  }
  return entry;
}

/**
 * 归一化用户配置。raw 为解析后的 JSON 对象。
 * 返回带默认值、确定性排序的完整配置；不读取文件、不触碰图像。
 */
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') fail('配置根必须是 JSON 对象');
  if (raw.image !== undefined && typeof raw.image !== 'string') fail('image 必须是图片路径字符串');

  const procInput = raw.processing && typeof raw.processing === 'object' ? raw.processing : {};
  const proc = {
    ...DEFAULT_PROCESSING,
    ...procInput,
    line: { ...DEFAULT_PROCESSING.line, ...(procInput.line ?? {}) },
    stamp: { ...DEFAULT_PROCESSING.stamp, ...(procInput.stamp ?? {}) },
  };
  for (const key of ['paperTarget', 'minGain', 'maxGain', 'darkPaperLevel', 'basisRadius', 'gridCell', 'sampleScale', 'feather']) {
    if (!isFiniteNumber(proc[key])) fail(`processing.${key} 必须是有限数`);
  }
  if (proc.minGain >= proc.maxGain) fail('processing.minGain 必须小于 maxGain');
  if (proc.paperTarget <= 0 || proc.paperTarget > 255) fail('processing.paperTarget 必须在 (0,255]');
  for (const key of ['whitePoint', 'blackPoint', 'knee0', 'knee1', 'signalStrength', 'localSigma']) {
    if (!isFiniteNumber(proc.line[key])) fail(`processing.line.${key} 必须是有限数`);
  }
  if (proc.line.whitePoint <= proc.line.blackPoint) {
    fail('processing.line.whitePoint 必须大于 blackPoint');
  }

  const regions = Array.isArray(raw.regions) ? raw.regions.map((r, i) => normalizeEntry(r, i, 'region')) : [];
  const samples = Array.isArray(raw.blankSamples) ? raw.blankSamples.map((s, i) => normalizeEntry(s, i, 'sample')) : [];

  const ids = new Set();
  for (const e of [...regions, ...samples]) {
    if (ids.has(e.id)) fail(`id "${e.id}" 重复（保护区与采样区共用同一 id 空间）`);
    ids.add(e.id);
  }

  // 叠绘顺序：优先级升序（先画底层），同优先级按 id 字典序，保证可复现。
  const paintOrder = [...regions].sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    imageRef: typeof raw.image === 'string' ? raw.image : '',
    outputDir: typeof raw.outputDir === 'string' ? raw.outputDir : '',
    outputNames: {
      corrected: raw.outputs?.corrected ?? 'brightness-corrected.png',
      clean: raw.outputs?.clean ?? 'clean-master.png',
      uncertainty: raw.outputs?.uncertainty ?? 'uncertainty-map.png',
      compare: raw.outputs?.compare ?? 'compare-side-by-side.png',
      report: raw.outputs?.report ?? 'report.json',
      warnings: raw.outputs?.warnings ?? 'warnings.txt',
    },
    globalFeather: proc.feather,
    processing: proc,
    regions,
    samples,
    paintOrder,
    overlapPolicy: raw.overlapPolicy === 'top-wins' ? 'top-wins' : 'priority-layer',
  };
}

/**
 * 计算保护区两两重叠（基于已光栅化的二值掩码）。
 * entries: [{ region, mask }]
 * 返回确定性的重叠报告：面积、谁在上层（top）、叠绘顺序中的先后。
 */
export function computeOverlaps(entries) {
  const overlaps = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      let area = 0;
      const ma = a.mask;
      const mb = b.mask;
      for (let p = 0; p < ma.length; p += 1) {
        if (ma[p] > 0.5 && mb[p] > 0.5) area += 1;
      }
      if (area > 0) {
        const top = topOf(a.region, b.region);
        const bottom = top === a.region ? b.region : a.region;
        overlaps.push({
          a: a.region.id,
          b: b.region.id,
          areaPx: area,
          rule: 'priority-layer',
          topId: top.id,
          bottomId: bottom.id,
          note: `${top.kindLabel ?? top.kind}(${top.id}) 按优先级 ${top.priority} 叠在 ${bottom.id} 之上；同优先级按 id 排序`,
        });
      }
    }
  }
  overlaps.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  return overlaps;
}

export function topOf(a, b) {
  if (a.priority !== b.priority) return a.priority > b.priority ? a : b;
  return a.id < b.id ? a : b;
}

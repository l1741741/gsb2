// 标注区域模型：三种区域类型、显式优先级、可保存的 JSON 格式、羽化覆盖权重。
// 坐标一律为原图像素坐标；转换输出与原图同尺寸，因此输出像素与原坐标一一对应。
import { clamp, smoothstep, intersectRect } from './geometry.js';

export const REGION_SCHEMA = 'library-darkify/regions@1';

export const REGION_TYPES = Object.freeze({
  text: {
    key: 'text',
    label: '文字区',
    short: 'TXT',
    // 默认优先级：数字越大越优先（交叉时后合成、最终生效）
    priority: 1,
    color: '#4f8cff',
    description: '黑字白纸/浅底文字与表格：深色化并做对比度拉伸，保证淡色小字可读',
  },
  photo: {
    key: 'photo',
    label: '照片保护',
    short: 'PHO',
    priority: 2,
    color: '#2fbf8f',
    description: '照片/图片色块：像素保持原样，不做深色转换',
  },
  keep: {
    key: 'keep',
    label: '不转换区',
    short: 'KEEP',
    priority: 3,
    color: '#f0a93a',
    description: '白字色块、标识、印章等：完全保留原像素',
  },
});

export const REGION_TYPE_KEYS = Object.keys(REGION_TYPES);

/** 交叉时的显式优先规则（可被单个区域的 priority 数字覆盖）。 */
export const PRIORITY_RULE_TEXT = '优先级：不转换区(3) > 照片保护(2) > 文字区(1)；同优先级按标注顺序后者覆盖前者';

let regionSeq = 0;
export function nextRegionId(type) {
  regionSeq += 1;
  const prefix = type === 'text' ? 't' : type === 'photo' ? 'p' : 'k';
  return `${prefix}${Date.now().toString(36)}${regionSeq}`;
}

function finiteNumber(value, name) {
  if (typeof value === 'boolean' || !Number.isFinite(value)) {
    throw new TypeError(`区域字段 ${name} 必须是有限数字`);
  }
  return value;
}

/**
 * 把外部传入的区域对象规范化为内部形状（不修改原对象）。
 * 缺省 id/feather/priority/label 会补齐；非法输入抛带中文说明的错误。
 */
export function normalizeRegion(input, { index = 0, imageWidth, imageHeight } = {}) {
  if (!input || typeof input !== 'object') throw new TypeError(`第 ${index + 1} 个区域不是对象`);
  const type = input.type;
  if (!REGION_TYPES[type]) {
    throw new TypeError(`第 ${index + 1} 个区域类型非法：${String(type)}（只支持 text/photo/keep）`);
  }
  const x = finiteNumber(input.x ?? 0, 'x');
  const y = finiteNumber(input.y ?? 0, 'y');
  const width = finiteNumber(input.width, 'width');
  const height = finiteNumber(input.height, 'height');
  if (width <= 0 || height <= 0) throw new RangeError(`区域 ${input.id ?? index + 1} 的 width/height 必须为正数`);
  if (x < 0 || y < 0) throw new RangeError(`区域 ${input.id ?? index + 1} 的 x/y 不能为负`);

  const feather = input.feather === undefined || input.feather === null
    ? defaultFeather(imageWidth ?? 1000, imageHeight ?? 1000)
    : clamp(finiteNumber(input.feather, 'feather'), 0, 200);

  let priority;
  if (input.priority === undefined || input.priority === null || input.priority === '') {
    priority = REGION_TYPES[type].priority;
  } else {
    priority = Math.round(clamp(finiteNumber(input.priority, 'priority'), 0, 99));
  }

  if (imageWidth && imageHeight) {
    if (x + width > imageWidth + 0.5 || y + height > imageHeight + 0.5) {
      throw new RangeError(
        `区域 ${input.id ?? index + 1} 超出图像范围（图像 ${imageWidth}×${imageHeight}，区域 x=${x} y=${y} w=${width} h=${height}）`,
      );
    }
  }

  return {
    id: typeof input.id === 'string' && input.id.trim() ? input.id : nextRegionId(type),
    type,
    x, y, width, height,
    feather,
    priority,
    label: typeof input.label === 'string' ? input.label : '',
  };
}

/** 默认羽化：约为短边的 0.6%，限制在 3..16 原图像素（内羽化，柔边但不产生框外光晕）。 */
export function defaultFeather(width, height) {
  return Math.round(clamp(Math.min(width, height) * 0.006, 3, 16));
}

export function normalizeRegions(regions, options = {}) {
  if (!Array.isArray(regions)) throw new TypeError('regions 必须是数组');
  const seenIds = new Set();
  return regions.map((raw, index) => {
    const region = normalizeRegion(raw, { ...options, index });
    if (seenIds.has(region.id)) {
      // 重复 id 自动去重，保证地图/报告里可区分
      region.id = `${region.id}-${index + 1}`;
    }
    seenIds.add(region.id);
    return region;
  });
}

/** 区域的有效合成次序：priority 升序，同优先级按数组顺序（后处理覆盖）。 */
export function compositeOrder(regions) {
  return regions
    .map((region, index) => ({ region, index }))
    .sort((a, b) => a.region.priority - b.region.priority || a.index - b.index)
    .map((entry) => entry.index);
}

/**
 * 连续坐标下的区域覆盖权重 0..1。
 * 采用「内羽化」：矩形之外权重恒为 0（处理不泄漏到标注框外），
 * 矩形内部距边 feather 像素内用 smoothstep 平滑过渡到 1，
 * 因此边界不会出现硬切的矩形色块，也不会在框外产生光晕。
 */
export function coverageContinuous(region, x, y) {
  const d = Math.min(
    x - region.x,
    region.x + region.width - x,
    y - region.y,
    region.y + region.height - y,
  );
  if (region.feather <= 0) return d >= 0 ? 1 : 0;
  return smoothstep(0, region.feather, d);
}

/**
 * 像素 (px,py)（整数像素，中心在 +0.5）落在区域内的覆盖权重 0..1。
 */
export function coverageAt(region, px, py) {
  return coverageContinuous(region, px + 0.5, py + 0.5);
}

/**
 * 查询某坐标点被哪些区域覆盖（含羽化权重），按生效优先级降序。
 * 用于状态栏坐标回溯与点击命中。
 */
export function resolvePoint(regions, x, y) {
  const hits = [];
  regions.forEach((region, index) => {
    const mask = coverageContinuous(region, x, y);
    if (mask > 0.001) hits.push({ region, index, mask });
  });
  hits.sort((a, b) => b.region.priority - a.region.priority || b.index - a.index);
  return hits;
}

/** 计算所有两两交叉，附带交集矩形与生效胜者。 */
export function findOverlaps(regions) {
  const overlaps = [];
  for (let i = 0; i < regions.length; i += 1) {
    for (let j = i + 1; j < regions.length; j += 1) {
      const a = regions[i];
      const b = regions[j];
      const rect = intersectRect(a, b);
      if (!rect) continue;
      const winner = (b.priority > a.priority || (b.priority === a.priority && j > i)) ? b : a;
      const loser = winner === a ? b : a;
      overlaps.push({
        aId: a.id,
        bId: b.id,
        rect,
        winnerId: winner.id,
        loserId: loser.id,
        rule: `${REGION_TYPES[winner.type].label} 优先于 ${REGION_TYPES[loser.type].label}`,
      });
    }
  }
  return overlaps;
}

/** 序列化为可保存的区域格式（带 schema 与图像尺寸，便于回读校验）。 */
export function serializeRegions({ imageName = '', width, height, regions, settings = {} }) {
  const doc = {
    schema: REGION_SCHEMA,
    version: 1,
    image: { name: imageName, width, height },
    settings: {
      featherDefault: settings.featherDefault ?? 10,
      localRadius: settings.localRadius ?? 3,
      boost: settings.boost ?? 0.55,
      gamma: settings.gamma ?? 0.85,
    },
    regions: regions.map((r) => ({
      id: r.id,
      type: r.type,
      label: r.label ?? '',
      x: round2(r.x), y: round2(r.y),
      width: round2(r.width), height: round2(r.height),
      feather: r.feather,
      priority: r.priority,
    })),
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/**
 * 解析并校验保存的区域 JSON。返回 { image, settings, regions }。
 * 错误均为 Error，message 为中文，可直接展示给用户。
 */
export function parseRegionsJSON(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`区域文件不是合法 JSON：${error.message}`);
  }
  if (!doc || typeof doc !== 'object') throw new Error('区域文件内容为空');
  if (doc.schema !== REGION_SCHEMA) {
    throw new Error(`区域文件 schema 不匹配：期望 ${REGION_SCHEMA}，实际 ${String(doc.schema)}`);
  }
  if (!Array.isArray(doc.regions)) throw new Error('区域文件缺少 regions 数组');

  const image = doc.image && typeof doc.image === 'object' ? doc.image : {};
  const width = Number.isFinite(image.width) ? image.width : undefined;
  const height = Number.isFinite(image.height) ? image.height : undefined;

  const regions = normalizeRegions(doc.regions, { imageWidth: width, imageHeight: height });
  const settings = {};
  if (doc.settings && typeof doc.settings === 'object') {
    for (const key of ['featherDefault', 'localRadius', 'boost', 'gamma']) {
      if (Number.isFinite(doc.settings[key])) settings[key] = doc.settings[key];
    }
  }
  return { image: { name: image.name ?? '', width, height }, settings, regions };
}

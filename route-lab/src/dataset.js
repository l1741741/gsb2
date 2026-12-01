// 样例索引、数据集校验与归一化。浏览器 fetch 与 CLI 读文件共用数据契约。

export const SAMPLE_INDEX = [
  { file: 'four-seasons.json', id: 'four-seasons', label: '四季街区 · 综合样例' },
  { file: 'shared-split.json', id: 'shared-split', label: '共享后分流 · 聚焦样例' },
  { file: 'close-pair.json', id: 'close-pair', label: '两条极相近线 · 聚焦样例' },
];

export const DEFAULT_BACKGROUNDS = {
  day: {
    id: 'day', name: '白天',
    base: '#eef2ee',
    block: '#d9e1da',
    blockEdge: '#c2cdc4',
    park: '#cfe7c8',
    water: '#b9d8e8',
    road: '#fbfcf9',
    ink: '#2c3a33',
    muted: '#5c6b62',
    halo: '#ffffff',
    emphasis: '#b45309',
  },
  night: {
    id: 'night', name: '夜里',
    base: '#0d1a25',
    block: '#16283a',
    blockEdge: '#27405a',
    park: '#12302a',
    water: '#0f2f45',
    road: '#1a2c3d',
    ink: '#d7e3ec',
    muted: '#8fa6b8',
    halo: '#0a141d',
    emphasis: '#fbbf24',
  },
};

function isFinitePoint(p) {
  return Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

// 轻量但实在的结构校验；导入任意本地 JSON 时使用。
export function validateDataset(data) {
  const errors = [];
  if (!data || typeof data !== 'object') {
    return { ok: false, errors: ['文件不是有效的 JSON 对象'] };
  }
  if (!data.meta || typeof data.meta !== 'object') errors.push('缺少 meta 元信息');
  if (data.meta && !Array.isArray(data.meta.viewBox) && !(Number.isFinite(data.meta.width) && Number.isFinite(data.meta.height))) {
    errors.push('meta.viewBox 或 meta.width/height 必须提供画布尺寸');
  }
  if (!Array.isArray(data.routes) || data.routes.length === 0) {
    errors.push('routes 必须是非空数组');
    return { ok: false, errors };
  }
  const ids = new Set();
  data.routes.forEach((route, i) => {
    const tag = `routes[${i}]`;
    if (!route.id) errors.push(`${tag} 缺少 id`);
    else if (ids.has(route.id)) errors.push(`${tag} id 重复: ${route.id}`);
    else ids.add(route.id);
    if (!route.name) errors.push(`${tag}(${route.id ?? '?'}) 缺少 name`);
    if (!route.color || !/^#?[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(String(route.color))) {
      errors.push(`${tag}(${route.id ?? '?'}) 颜色非法: ${route.color}`);
    }
    if (!Array.isArray(route.geometry) || route.geometry.length < 2) {
      errors.push(`${tag}(${route.id ?? '?'}) geometry 至少需要 2 个点`);
    } else if (!route.geometry.every(isFinitePoint)) {
      errors.push(`${tag}(${route.id ?? '?'}) geometry 含非有限坐标点`);
    }
    if (route.allowedCombos !== undefined && !Array.isArray(route.allowedCombos)) {
      errors.push(`${tag}(${route.id ?? '?'}) allowedCombos 必须是数组`);
    }
  });
  if (data.backgrounds && typeof data.backgrounds !== 'object') {
    errors.push('backgrounds 必须是对象');
  }
  return { ok: errors.length === 0, errors };
}

// 补默认值，返回新对象（不修改输入）。
export function normalizeDataset(data) {
  const vb = data.meta?.viewBox ?? [0, 0, data.meta?.width ?? 1200, data.meta?.height ?? 800];
  const backgrounds = {
    day: { ...DEFAULT_BACKGROUNDS.day, ...(data.backgrounds?.day ?? {}) },
    night: { ...DEFAULT_BACKGROUNDS.night, ...(data.backgrounds?.night ?? {}) },
  };
  const routes = data.routes.map((r) => ({
    allowedCombos: null, // null 表示目录内全部允许
    protectedColor: false,
    labels: [],
    ...r,
    // geometry 统一为 [x,y] 数字数组
    points: (r.geometry ?? []).map((p) => [Number(p[0]), Number(p[1])]),
  }));
  return {
    ...data,
    meta: {
      ...(data.meta ?? {}),
      title: data.meta?.title ?? '未命名路线样张',
      subtitle: data.meta?.subtitle ?? '',
      unit: data.meta?.unit ?? '设计单位',
      viewBox: vb,
      cssReferenceWidth: data.meta?.cssReferenceWidth ?? 1000,
    },
    backgrounds,
    map: data.map ?? {},
    scenarios: Array.isArray(data.scenarios) ? data.scenarios : [],
    routes,
  };
}

export async function fetchSample(indexEntry) {
  const url = `../data/${indexEntry.file}`;
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`样例加载失败: ${url} (${response.status})`);
  const raw = await response.json();
  const check = validateDataset(raw);
  if (!check.ok) throw new Error(`样例数据校验失败: ${check.errors.join('；')}`);
  return normalizeDataset(raw);
}

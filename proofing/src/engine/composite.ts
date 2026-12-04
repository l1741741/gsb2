// 逐像素管线：射线命中 -> 确定性深度排序 -> 重合/相接命中合并 -> 远→近 source-over 合成。
// 这是整个校样页的正确性核心：顺序只由几何深度决定，与场景文件中实例数组的排列无关。
import { Bvh } from './bvh.js';
import type {
  BackgroundDef,
  BackgroundOverride,
  BlendStep,
  LayerInfo,
  LoadedScene,
  PixelResult,
  RawHit,
  Ray,
  RGB,
} from './types.js';

export interface PixelPipelineOptions {
  mergeEps: number;
  mergeSameMaterial: boolean;
  cap: number;
}

const OPAQUE_EPS = 1e-9;

export function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/** 深度排序：主键为射线参数 t（实际深度）；t 完全相同时用与实例数组次序无关的稳定键。 */
export function sortRawHits(hits: RawHit[]): RawHit[] {
  return hits.slice().sort((a, b) => {
    if (a.t !== b.t) return a.t - b.t;
    const ka = tieKey(a);
    const kb = tieKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function tieKey(h: RawHit): string {
  const t = h.tri;
  return [
    t.materialKey,
    t.instanceId,
    t.meshId,
    t.triIndex,
    h.point[0].toFixed(9),
    h.point[1].toFixed(9),
    h.point[2].toFixed(9),
  ].join('|');
}

export function layerLabel(l: LayerInfo): string {
  return `${l.instanceName} · ${l.meshName} #${l.triIndex + 1}`;
}

interface DepthCluster {
  hits: RawHit[];
}

/**
 * 把排序后的原始命中组织成合成层。
 *
 * 处理三类“同一位置重复命中”：
 * 1. 一个双面三角面对一条射线只有一个交点（不求两次正反面），不会自叠色；
 * 2. 同一网格相邻三角面在共享边/对角线上被同一像素中心同时命中时，
 *    它们 t 差在数值噪声量级且材质相同 -> 同材质深度簇合并为一层，避免沿接缝叠色；
 * 3. 不同材质的表面在同一深度簇（真实相交线/重合面）不合并，各自成层并打 tie 标记，
 *    顺序由确定性键决定，且在检查面板中可见。
 * mergeSameMaterial=false 时关闭合并，每个原始命中独立成层（供对照观察接缝叠色）。
 */
export function buildLayers(rawSorted: RawHit[], opts: PixelPipelineOptions): LayerInfo[] {
  if (!opts.mergeSameMaterial) {
    return rawSorted.map((h, i) => hitToLayer(h, i, [h], false));
  }

  // 按深度容差聚成深度簇（以簇内最近 t 为参考）。
  const clusters: DepthCluster[] = [];
  for (const h of rawSorted) {
    const last = clusters[clusters.length - 1];
    if (last && h.t - last.hits[0].t <= opts.mergeEps) {
      last.hits.push(h);
    } else {
      clusters.push({ hits: [h] });
    }
  }

  const layers: LayerInfo[] = [];
  for (const cluster of clusters) {
    // 簇内按材质键分组（Map 保持首次出现顺序，即深度顺序）。
    const groups = new Map<string, RawHit[]>();
    for (const h of cluster.hits) {
      const key = h.tri.materialKey;
      const g = groups.get(key);
      if (g) g.push(h);
      else groups.set(key, [h]);
    }
    const clusterTie = groups.size > 1;
    for (const group of groups.values()) {
      const rep = group[0];
      layers.push(hitToLayer(rep, layers.length, group, clusterTie));
    }
  }
  return layers;
}

function hitToLayer(rep: RawHit, index: number, group: RawHit[], tie: boolean): LayerInfo {
  const m = rep.tri.material;
  return {
    index,
    t: rep.t,
    point: rep.point,
    rgb: [m.rgb[0], m.rgb[1], m.rgb[2]],
    alpha: m.alpha,
    side: m.side,
    facing: rep.facing,
    transparent: m.alpha < 1 - OPAQUE_EPS,
    materialKey: rep.tri.materialKey,
    materialName: m.name ?? m.id ?? '未命名材质',
    instanceId: rep.tri.instanceId,
    instanceName: rep.tri.instanceName,
    meshId: rep.tri.meshId,
    meshName: rep.tri.meshName,
    triIndex: rep.tri.triIndex,
    rawHitCount: group.length,
    mergedHits: group.map((h) => ({
      instanceName: h.tri.instanceName,
      meshName: h.tri.meshName,
      triIndex: h.tri.triIndex,
      t: h.t,
      facing: h.facing,
    })),
    tie,
    truncatesFarLayers: 0,
    truncatedNames: [],
  };
}

export function backgroundAt(
  scene: LoadedScene,
  override: BackgroundOverride,
  x: number,
  y: number,
): RGB {
  switch (override) {
    case 'white':
      return [255, 255, 255];
    case 'light':
      return [235, 238, 242];
    case 'checker': {
      const cell = 16;
      const even = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0;
      return even ? [255, 255, 255] : [202, 209, 219];
    }
    case 'scene':
    default:
      return backgroundFromDef(scene.background, x, y);
  }
}

function backgroundFromDef(bg: BackgroundDef, x: number, y: number): RGB {
  if (bg.kind === 'checker') {
    const cell = bg.cellPx ?? 16;
    const even = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0;
    return even ? bg.rgbA ?? [255, 255, 255] : bg.rgbB ?? [205, 211, 220];
  }
  return bg.rgb ?? [233, 236, 241];
}

/** 像素管线主体：调用方负责生成与渲染一致的射线（rayForPixel）。 */
export function computePixelRay(
  scene: LoadedScene,
  bvh: Bvh,
  ray: Ray,
  x: number,
  y: number,
  opts: PixelPipelineOptions & { backgroundOverride: BackgroundOverride },
): PixelResult {
  const raw: RawHit[] = [];
  bvh.collect(ray, raw);
  const rawSorted = sortRawHits(raw);
  const layers = buildLayers(rawSorted, opts);

  const bg = backgroundAt(scene, opts.backgroundOverride, x, y);
  const dst: RGB = [bg[0], bg[1], bg[2]];
  const steps: BlendStep[] = [];

  // 远→近：source-over。背景是不透明底色，因此每个透明层都正确地压在已合成的更远内容上。
  for (let i = layers.length - 1; i >= 0; i--) {
    const L = layers[i];
    const before: RGB = [clampByte(dst[0]), clampByte(dst[1]), clampByte(dst[2])];
    const a = L.alpha;
    const afterFloat: RGB = [
      L.rgb[0] * a + dst[0] * (1 - a),
      L.rgb[1] * a + dst[1] * (1 - a),
      L.rgb[2] * a + dst[2] * (1 - a),
    ];
    const after: RGB = [clampByte(afterFloat[0]), clampByte(afterFloat[1]), clampByte(afterFloat[2])];
    const isOpaque = L.alpha >= 1 - OPAQUE_EPS;
    const farCount = layers.length - 1 - i;
    const truncated = isOpaque && farCount > 0;
    if (isOpaque) {
      L.truncatesFarLayers = farCount;
      L.truncatedNames = layers.slice(i + 1).map((f) => layerLabel(f));
    }
    steps.push({
      layerIndex: L.index,
      label: layerLabel(L),
      sourceRgb: [L.rgb[0], L.rgb[1], L.rgb[2]],
      sourceAlpha: L.alpha,
      before,
      after,
      afterFloat,
      truncated,
    });
    dst[0] = afterFloat[0];
    dst[1] = afterFloat[1];
    dst[2] = afterFloat[2];
  }

  const finalFloat: RGB = [dst[0], dst[1], dst[2]];
  const finalRGBA: [number, number, number, number] = [
    clampByte(dst[0]),
    clampByte(dst[1]),
    clampByte(dst[2]),
    255,
  ];

  const transparentLayerCount = layers.filter((l) => l.transparent).length;
  const overCap = transparentLayerCount > opts.cap;
  const flags: string[] = [];
  if (rawSorted.length === 0) flags.push('射线未命中任何三角面，显示背景');
  if (rawSorted.length !== layers.length) {
    flags.push(`重复命中合并：${rawSorted.length} 个原始三角形命中 → ${layers.length} 个合成层`);
  }
  if (layers.some((l) => l.rawHitCount > 1)) {
    flags.push('相接三角面/重合面的同材质重复命中已按深度容差合并，未重复叠色');
  }
  if (layers.some((l) => l.tie)) {
    flags.push('存在同深度不同材质（相交线或重合面）：两侧深度顺序由实际求交决定，交点处使用确定性次序并在报告中标注');
  }
  if (layers.some((l) => l.truncatesFarLayers > 0)) {
    const total = layers.reduce((s, l) => s + l.truncatesFarLayers, 0);
    flags.push(`不透明表面截断其后方共 ${total} 个更远层（这些层的颜色被不透明底色覆盖）`);
  }
  if (overCap) {
    flags.push(`透明层数 ${transparentLayerCount} 超过工作上限 ${opts.cap}：已全部参与合成，未丢层，画面以标记标出`);
  }

  return {
    x,
    y,
    ray,
    background: bg,
    rawHits: rawSorted,
    layers,
    steps,
    finalRGBA,
    finalFloat,
    transparentLayerCount,
    overCap,
    cap: opts.cap,
    flags,
  };
}

// 视差校样核心：工程清单校验与坐标映射。
//
// 坐标约定（预览、CLI、导出共用，详见 docs/PROOF-TOOL.md）：
// - 设计坐标（design px）：美术主构图的像素坐标系，y 向下。
// - 取景框 frame 是设计坐标中的矩形；预览缓冲以框左上角为 (0,0)，
//   缓冲像素 (px, py) 对应设计坐标 (frame.x + px, frame.y + py)。
// - 图层 position 是该层「有效画布范围」(canvas) 左上角在设计坐标中的位置。
// - canvas 是 PNG 源像素中的有效矩形（默认整图），按 1:1 像素映射，不做缩放。
// - 视点 view = { x, y } 表示观察者视点位移（设计 px，右/下为正）。
//   视差系数 p：图层在框内的位移为 (-p.x * view.x, -p.y * view.y)，
//   即视点右移时图层相对框向左移；p 越大前景移动越多。
// 所有渲染/诊断/路径分析都经过本模块的同一套映射，保证预览与导出同坐标。

export const SCHEMA_VERSION = 1;

export class ProjectError extends Error {}

function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProjectError(`「${name}」必须是有限数字，收到 ${String(value)}`);
  }
  return value;
}

function nonNegative(value, name) {
  finite(value, name);
  if (value < 0) throw new ProjectError(`「${name}」不能为负数`);
  return value;
}

function point(value, name, { allowNegative = true } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProjectError(`「${name}」必须是 { x, y } 对象`);
  }
  const x = finite(value.x, `${name}.x`);
  const y = finite(value.y, `${name}.y`);
  if (!allowNegative && (x < 0 || y < 0)) {
    throw new ProjectError(`「${name}」坐标不能为负`);
  }
  return { x, y };
}

function rect(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProjectError(`「${name}」必须是 { x, y, width, height } 矩形`);
  }
  const x = finite(value.x ?? 0, `${name}.x`);
  const y = finite(value.y ?? 0, `${name}.y`);
  const width = nonNegative(value.width, `${name}.width`);
  const height = nonNegative(value.height, `${name}.height`);
  if (width === 0 || height === 0) throw new ProjectError(`「${name}」宽高必须大于 0`);
  return { x, y, width, height };
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function normalizeColor(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !HEX_COLOR.test(value.trim())) {
    throw new ProjectError(`颜色必须是 #rgb 或 #rrggbb 形式，收到 ${String(value)}`);
  }
  let hex = value.trim().slice(1);
  if (hex.length === 3) {
    hex = hex.split('').map((c) => c + c).join('');
  }
  return `#${hex.toLowerCase()}`;
}

export function hexToRgb(hex) {
  const normalized = normalizeColor(hex, '#000000').slice(1);
  return {
    r: parseInt(normalized.slice(0, 2), 16),
    g: parseInt(normalized.slice(2, 4), 16),
    b: parseInt(normalized.slice(4, 6), 16),
  };
}

// 校验并归一化工程清单。images 可选：Map<layerId, {width,height}>，
// 用于在 canvas 缺省时把有效画布范围补成整图尺寸。
export function validateProject(raw, images = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('工程清单必须是 JSON 对象');
  }
  if (raw.version !== undefined && raw.version !== SCHEMA_VERSION) {
    throw new ProjectError(`不支持的工程版本 ${String(raw.version)}（本工具支持 version ${SCHEMA_VERSION}）`);
  }
  if (!raw.frame) throw new ProjectError('缺少矩形取景框 frame');
  const frame = rect(raw.frame, 'frame');

  const backdrop = normalizeColor(raw.backdrop, '#071018');
  let coverageAlpha = raw.coverageAlpha ?? 1;
  finite(coverageAlpha, 'coverageAlpha');
  if (coverageAlpha < 0 || coverageAlpha > 255) {
    throw new ProjectError('coverageAlpha 必须在 0..255 之间');
  }
  coverageAlpha = Math.round(coverageAlpha);

  let viewRange = null;
  if (raw.viewRange !== undefined && raw.viewRange !== null) {
    const range = raw.viewRange;
    if (!range.x || !range.y || !Array.isArray(range.x) || !Array.isArray(range.y) ||
        range.x.length !== 2 || range.y.length !== 2) {
      throw new ProjectError('viewRange 必须是 { x: [min,max], y: [min,max] }');
    }
    const x0 = finite(range.x[0], 'viewRange.x[0]');
    const x1 = finite(range.x[1], 'viewRange.x[1]');
    const y0 = finite(range.y[0], 'viewRange.y[0]');
    const y1 = finite(range.y[1], 'viewRange.y[1]');
    if (x0 > x1 || y0 > y1) throw new ProjectError('viewRange 的最小值不能大于最大值');
    viewRange = { x: [x0, x1], y: [y0, y1] };
  }

  if (!Array.isArray(raw.layers) || raw.layers.length === 0) {
    throw new ProjectError('layers 必须是非空数组，且按从远景（底层）到前景（顶层）排序');
  }

  const ids = new Set();
  const layers = raw.layers.map((entry, index) => {
    const where = `layers[${index}]`;
    if (!entry || typeof entry !== 'object') throw new ProjectError(`${where} 必须是对象`);
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `layer-${index + 1}`;
    if (ids.has(id)) throw new ProjectError(`图层 id 重复：${id}`);
    ids.add(id);
    if (typeof entry.src !== 'string' || !entry.src.trim()) {
      throw new ProjectError(`图层 ${id} 缺少 src（本地 PNG 路径）`);
    }
    const position = point(entry.position ?? { x: 0, y: 0 }, `${where}.position`);
    const parallaxRaw = entry.parallax ?? { x: 1, y: 1 };
    const parallax = point(parallaxRaw, `${where}.parallax`);
    for (const key of ['x', 'y']) {
      if (parallax[key] < 0) {
        throw new ProjectError(`图层 ${id} 的 parallax.${key} 不能为负（反向视差请用路径/坐标方向表达）`);
      }
    }

    let canvas = null;
    if (entry.canvas !== undefined && entry.canvas !== null) {
      canvas = rect(entry.canvas, `${where}.canvas`);
    } else if (images && images.has(id)) {
      const img = images.get(id);
      if (img && Number.isFinite(img.width) && Number.isFinite(img.height)) {
        canvas = { x: 0, y: 0, width: img.width, height: img.height };
      }
    }
    if (canvas && images && images.has(id)) {
      const img = images.get(id);
      if (img) {
        if (canvas.x < 0 || canvas.y < 0 ||
            canvas.x + canvas.width > img.width || canvas.y + canvas.height > img.height) {
          throw new ProjectError(
            `图层 ${id} 的 canvas 矩形 ${canvas.width} 超出 PNG 尺寸 ${img.width}×${img.height}`,
          );
        }
      }
    }

    return {
      id,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id,
      src: entry.src.trim(),
      position,
      canvas, // 归一化后可能仍为 null（图片尚未载入时）
      parallax,
      visible: entry.visible !== false,
      guideColor: normalizeColor(entry.guideColor, GUIDE_COLORS[index % GUIDE_COLORS.length]),
    };
  });

  let path = null;
  if (raw.path !== undefined && raw.path !== null) {
    path = normalizePath(raw.path);
  }

  return {
    version: SCHEMA_VERSION,
    name: typeof raw.name === 'string' ? raw.name : '未命名校样工程',
    frame,
    backdrop,
    backdropRgb: (() => { const rgb = hexToRgb(backdrop); return [rgb.r, rgb.g, rgb.b]; })(),
    coverageAlpha,
    viewRange,
    layers,
    path,
    raw,
  };
}

export const GUIDE_COLORS = ['#ffd23f', '#54e08a', '#b48cff', '#38e1ff', '#ff8a3d'];

export function normalizePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'object') throw new ProjectError('path 必须是对象');
  const pointsRaw = rawPath.points;
  if (!Array.isArray(pointsRaw) || pointsRaw.length < 2) {
    throw new ProjectError('path.points 至少需要两个视点 waypoint');
  }
  const points = pointsRaw.map((p, i) => {
    if (!p || typeof p !== 'object') throw new ProjectError(`path.points[${i}] 必须是 {x,y}`);
    return point(p, `path.points[${i}]`);
  });
  let step = rawPath.step ?? 4;
  finite(step, 'path.step');
  if (step <= 0) throw new ProjectError('path.step 必须大于 0（单位：设计像素）');
  return {
    name: typeof rawPath.name === 'string' ? rawPath.name : '视点路径',
    step,
    points,
  };
}

// 图片载入后补全缺省 canvas（整图有效）。
export function attachImages(project, imageMap) {
  for (const layer of project.layers) {
    const img = imageMap.get(layer.id);
    if (!img) throw new ProjectError(`图层 ${layer.id} 的图片未载入：${layer.src}`);
    if (!layer.canvas) {
      layer.canvas = { x: 0, y: 0, width: img.width, height: img.height };
    }
  }
  return project;
}

export function cloneView(view) {
  return { x: view.x, y: view.y };
}

export function clampView(project, view) {
  let { x, y } = view;
  if (project.viewRange) {
    const [xmin, xmax] = project.viewRange.x;
    const [ymin, ymax] = project.viewRange.y;
    x = Math.min(xmax, Math.max(xmin, x));
    y = Math.min(ymax, Math.max(ymin, y));
  }
  return { x, y };
}

// 图层有效画布矩形在取景框局部坐标中的目标矩形（左上 + 尺寸）。
export function layerFrameRect(layer, frame, view) {
  const canvas = layer.canvas;
  if (!canvas) throw new ProjectError(`图层 ${layer.id} 的有效画布范围未知（图片尚未载入）`);
  return {
    x: layer.position.x - frame.x - layer.parallax.x * view.x,
    y: layer.position.y - frame.y - layer.parallax.y * view.y,
    width: canvas.width,
    height: canvas.height,
  };
}

// 框内像素 (px,py) 映射到图层 PNG 源像素坐标（浮点；调用方按需 floor）。
// 返回的 sx/sy 是「框像素左上角」对应的源坐标，与采样器一致。
export function framePixelToSource(layer, frame, view, px, py) {
  const rect = layerFrameRect(layer, frame, view);
  const canvas = layer.canvas;
  return {
    rect,
    sx: canvas.x + (px - rect.x),
    sy: canvas.y + (py - rect.y),
  };
}

// 判定框内整数像素格是否落在图层目标矩形内（连续坐标判定）。
export function pixelCellInRect(rect, px, py) {
  return px >= rect.x && px < rect.x + rect.width &&
         py >= rect.y && py < rect.y + rect.height;
}

// 路径几何：按弧长等步长采样，包含起点与终点。
export function buildPathSamples(points, step) {
  if (!Array.isArray(points) || points.length < 2) {
    throw new ProjectError('路径至少需要两个点');
  }
  if (!(step > 0)) throw new ProjectError('采样步长必须大于 0');
  const segments = [];
  const cumulative = [0];
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length === 0) {
      throw new ProjectError(`路径第 ${i + 1} 段长度为 0，存在重复 waypoint`);
    }
    segments.push({ a, b, length });
    total += length;
    cumulative.push(total);
  }
  const distances = [];
  for (let d = 0; d < total - 1e-9; d += step) distances.push(Number(d.toFixed(6)));
  distances.push(Number(total.toFixed(6))); // 终点必采

  const samples = distances.map((distance, index) => {
    let segIndex = 0;
    while (segIndex < segments.length - 1 && distance > cumulative[segIndex + 1] + 1e-9) {
      segIndex += 1;
    }
    const seg = segments[segIndex];
    const segStart = cumulative[segIndex];
    const t = Math.min(1, Math.max(0, (distance - segStart) / seg.length));
    return {
      index,
      distance: Number(distance.toFixed(6)),
      segmentIndex: segIndex,
      t: Number(t.toFixed(6)),
      x: Number((seg.a.x + (seg.b.x - seg.a.x) * t).toFixed(4)),
      y: Number((seg.a.y + (seg.b.y - seg.a.y) * t).toFixed(4)),
      endpoint: index === distances.length - 1,
    };
  });
  return { samples, totalLength: Number(total.toFixed(6)), segments };
}

export function formatView(view, digits = 2) {
  const f = (n) => {
    const rounded = Number(n.toFixed(digits));
    return Object.is(rounded, -0) ? '0' : String(rounded);
  };
  return `(${f(view.x)}, ${f(view.y)})`;
}

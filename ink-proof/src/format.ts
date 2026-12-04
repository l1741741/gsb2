/**
 * 笔迹文件读取 / 规范化 / 序列化。
 *
 * 支持：
 * 1. Ink Proof 规范格式 `{ format:'ink-proof/1', canvas:{width,height}, strokes:[{points:[{x,y,t,p}]}] }`；
 * 2. 常见宽松形态：点为 [x,y,t,p] 元组、字段名 time/ts/pressure/force、
 *    扁平 points 流带 strokeId / penUp / segment 分段；
 * 3. 像素坐标（数值明显 >1）按 canvas 尺寸反归一化；
 * 4. 每笔独立相对时间戳自动拼接为全局时间轴。
 *
 * 解析是纯函数，浏览器 File/拖拽与 Node 测试共用。
 */

import {
  INK_FORMAT,
  type BrushSettings,
  type InkFile,
  type InkPoint,
  type InkStroke,
  clamp01,
} from './types.js';

export interface ParseResult {
  file: InkFile;
  warnings: string[];
}

type AnyRecord = Record<string, unknown>;

function isRecord(v: unknown): v is AnyRecord {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 从一个点对象 / 元组中按多种常见键名取值 */
function readPoint(raw: unknown, fallbackIndex: number): InkPoint | null {
  if (Array.isArray(raw)) {
    const [x, y, t, p] = raw;
    const nx = num(x);
    const ny = num(y);
    if (nx === null || ny === null) return null;
    return {
      x: nx,
      y: ny,
      t: num(t) ?? fallbackIndex * 16.7,
      p: num(p) ?? 0.5,
    };
  }
  if (!isRecord(raw)) return null;
  const x = num(raw.x ?? raw.X ?? raw.cx);
  const y = num(raw.y ?? raw.Y ?? raw.cy);
  if (x === null || y === null) return null;
  const t =
    num(raw.t) ??
    num(raw.time) ??
    num(raw.ts) ??
    num(raw.timestamp) ??
    num(raw.timeMs) ??
    fallbackIndex * 16.7;
  const p =
    num(raw.p) ??
    num(raw.pressure) ??
    num(raw.force) ??
    num(raw.press) ??
    0.5;
  return { x, y, t, p };
}

function readBrush(raw: unknown): BrushSettings | undefined {
  if (!isRecord(raw)) return undefined;
  // 只挑已知字段，缺失的由调用方与 DEFAULT_BRUSH 合并。
  const out: Partial<BrushSettings> = {};
  const keys: (keyof BrushSettings)[] = [
    'maxWidth',
    'minWidth',
    'pressureGamma',
    'speedResponse',
    'speedRef',
    'widthSmoothing',
    'inkAlpha',
    'inkColor',
    'pipeline',
  ];
  for (const k of keys) {
    const v = raw[k];
    if (k === 'inkColor') {
      if (typeof v === 'string') out.inkColor = v;
    } else if (k === 'pipeline') {
      if (v === 'ribbon' || v === 'segments') out.pipeline = v;
    } else {
      const n = num(v);
      if (n !== null) (out as Record<string, number>)[k] = n;
    }
  }
  return Object.keys(out).length > 0 ? (out as BrushSettings) : undefined;
}

/** 判断扁平点流中的分段信号 */
function segmentKey(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  for (const k of ['strokeId', 'stroke_id', 'stroke', 'segmentId', 'segment', 'lineId', 'id']) {
    const v = raw[k];
    if (v !== undefined && v !== null && typeof v !== 'object') return `${k}=${String(v)}`;
  }
  return null;
}

function isPenUp(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.penUp === true || raw.pen_up === true || raw.lift === true) return true;
  const pen = raw.pen ?? raw.state ?? raw.phase ?? raw.action;
  if (typeof pen === 'string') {
    const s = pen.toLowerCase();
    return s === 'up' || s === 'penup' || s === 'lift' || s === 'end' || s === 'stop';
  }
  if (raw.down === false || raw.isDown === false || raw.is_down === false) return true;
  return false;
}

function normalizePointCoordinates(
  pts: InkPoint[],
  canvas: { width: number; height: number } | undefined,
  warnings: string[],
): { canvas: { width: number; height: number } } {
  let maxX = 0;
  let maxY = 0;
  for (const pt of pts) {
    maxX = Math.max(maxX, Math.abs(pt.x));
    maxY = Math.max(maxY, Math.abs(pt.y));
  }
  const looksPixel = maxX > 1.5 || maxY > 1.5;

  if (!looksPixel) {
    // 归一化坐标。若文件给了 canvas 就用；否则用样例同款 800x600 文档。
    if (canvas && canvas.width > 0 && canvas.height > 0) return { canvas };
    return { canvas: { width: 800, height: 600 } };
  }

  // 像素坐标：优先用文件声明的 canvas；否则按坐标上界推断文档尺寸。
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    for (const pt of pts) {
      pt.x = pt.x / canvas.width;
      pt.y = pt.y / canvas.height;
    }
    warnings.push(`检测到像素坐标，已按 canvas ${canvas.width}x${canvas.height} 归一化`);
    return { canvas };
  }
  const w = Math.max(1, Math.ceil(maxX));
  const h = Math.max(1, Math.ceil(maxY));
  for (const pt of pts) {
    pt.x = pt.x / w;
    pt.y = pt.y / h;
  }
  warnings.push(`未声明画布尺寸且坐标为像素值，已按坐标上界推断文档 ${w}x${h} 并归一化`);
  return { canvas: { width: w, height: h } };
}

/**
 * 把一组原始点整理成笔画：清洗、压力钳制、时间非负化。
 * 不做去重（去重发生在几何/宽度层，且测试需要看到原始重复点）。
 */
function cleanPoints(rawPoints: unknown[], warnings: string[]): InkPoint[] {
  const out: InkPoint[] = [];
  let badPressure = 0;
  for (let i = 0; i < rawPoints.length; i++) {
    const pt = readPoint(rawPoints[i], i);
    if (!pt) {
      warnings.push(`第 ${i + 1} 个点缺少有效坐标，已跳过`);
      continue;
    }
    if (pt.p < 0 || pt.p > 1) {
      badPressure++;
      pt.p = clamp01(pt.p);
    }
    if (!Number.isFinite(pt.t) || pt.t < 0) pt.t = Math.max(0, pt.t || 0);
    // 注意：坐标不在此钳制——像素坐标（如 100/200）要留给
    // normalizePointCoordinates 做识别与归一化；归一化后的轻微越界由画布裁剪。
    out.push(pt);
  }
  if (badPressure > 0) warnings.push(`${badPressure} 个点的压力超出 0..1，已钳制`);
  return out;
}

/**
 * 若每笔时间戳都从接近 0 开始（常见的「每笔独立计时」导出），
 * 按笔画顺序拼到全局时间轴，笔间留 STROKE_GAP_MS 的抬笔间隔。
 */
function stitchPerStrokeTimes(strokes: InkStroke[], warnings: string[]): void {
  if (strokes.length < 2) return;
  const restarts = strokes.filter((s) => {
    const first = s.points[0]?.t ?? 0;
    return first <= 1;
  }).length;
  if (restarts !== strokes.length) return;

  const GAP = 400;
  let cursor = 0;
  for (const stroke of strokes) {
    const ts = stroke.points.map((p) => p.t);
    const span = ts.length ? Math.max(...ts) : 0;
    for (const p of stroke.points) p.t += cursor;
    cursor += span + GAP;
  }
  warnings.push('检测到每笔独立时间戳（均从 0 开始），已按 400ms 抬笔间隔拼接为全局时间轴');
}

/** 解析已经 JSON.parse 的对象 */
export function parseInkData(data: unknown, source?: string): ParseResult {
  const warnings: string[] = [];
  if (!isRecord(data)) throw new Error('笔迹文件顶层必须是 JSON 对象');

  const rawCanvas = isRecord(data.canvas) ? data.canvas : undefined;
  const declaredCanvas = rawCanvas
    ? { width: num(rawCanvas.width) ?? num(rawCanvas.w) ?? 0, height: num(rawCanvas.height) ?? num(rawCanvas.h) ?? 0 }
    : undefined;

  const strokes: InkStroke[] = [];

  // 形态 A：{ strokes: [...] }
  if (Array.isArray(data.strokes)) {
    data.strokes.forEach((rawStroke, si) => {
      let rawPoints: unknown[] = [];
      let id: string | undefined;
      let color: string | undefined;
      if (Array.isArray(rawStroke)) {
        rawPoints = rawStroke;
      } else if (isRecord(rawStroke)) {
        id = typeof rawStroke.id === 'string' ? rawStroke.id : undefined;
        color = typeof rawStroke.color === 'string' ? rawStroke.color : undefined;
        if (Array.isArray(rawStroke.points)) rawPoints = rawStroke.points;
        else if (Array.isArray(rawStroke.samples)) rawPoints = rawStroke.samples;
        else if (Array.isArray(rawStroke.data)) rawPoints = rawStroke.data;
      }
      const points = cleanPoints(rawPoints, warnings);
      if (points.length > 0) strokes.push({ id: id ?? `stroke-${si + 1}`, color, points });
    });
  }

  // 形态 B：扁平 { points: [...] }，按 strokeId / segment 键或 penUp 信号分段
  if (strokes.length === 0 && Array.isArray(data.points)) {
    const groups: { key: string; raw: unknown[] }[] = [];
    let current: { key: string; raw: unknown[] } | null = null;
    let autoSeq = 0;
    const nextAutoKey = () => `stroke-${++autoSeq}`;

    for (const raw of data.points) {
      const explicit = segmentKey(raw);
      const up = isPenUp(raw);

      if (explicit) {
        // 显式分段键：键变化（或尚无当前组）时开新组
        if (!current || current.key !== explicit) {
          current = { key: explicit, raw: [] };
          groups.push(current);
        }
        current.raw.push(raw);
        if (up) {
          // 带分段键的抬笔事件：结束本组
          current = null;
        }
      } else if (up) {
        // 无键抬笔：把该点收入当前组（若有坐标）后封口
        if (!current) {
          current = { key: nextAutoKey(), raw: [] };
          groups.push(current);
        }
        current.raw.push(raw);
        current = null;
      } else {
        if (!current) {
          current = { key: nextAutoKey(), raw: [] };
          groups.push(current);
        }
        current.raw.push(raw);
      }
    }

    for (const g of groups) {
      const points = cleanPoints(g.raw, warnings);
      if (points.length > 0) strokes.push({ id: g.key, points });
    }
  }

  // 形态 C：{ segments: [...] }
  if (strokes.length === 0 && Array.isArray(data.segments)) {
    data.segments.forEach((seg, si) => {
      const rawPoints = Array.isArray(seg) ? seg : isRecord(seg) && Array.isArray(seg.points) ? seg.points : [];
      const points = cleanPoints(rawPoints, warnings);
      if (points.length > 0) strokes.push({ id: `segment-${si + 1}`, points });
    });
  }

  if (strokes.length === 0) {
    throw new Error('未在文件中找到任何笔迹点（支持 strokes / points / segments 结构）');
  }

  // 坐标归一化（会就地改写点坐标）
  const { canvas } = normalizePointCoordinates(
    strokes.flatMap((s) => s.points),
    declaredCanvas && declaredCanvas.width > 0 && declaredCanvas.height > 0 ? declaredCanvas : undefined,
    warnings,
  );

  stitchPerStrokeTimes(strokes, warnings);

  // 时间轴排序安全性：同一笔内时间不应倒流；若出现倒流，按采集顺序保持，
  // 但把负增量清零，避免回放 cut 逻辑异常。
  for (const stroke of strokes) {
    let last = -Infinity;
    for (const p of stroke.points) {
      if (p.t < last) p.t = last;
      last = p.t;
    }
  }

  const brush = readBrush(data.brush);
  const file: InkFile = {
    format: INK_FORMAT,
    canvas,
    strokes,
    ...(brush ? { brush } : {}),
    ...(source ? { source } : {}),
  };
  return { file, warnings };
}

/** 读取本地文本文件内容并解析（浏览器 File / Node fs 均可传入字符串） */
export function parseInkText(text: string, source?: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return parseInkData(data, source);
}

/** 序列化为可重放的规范 JSON（含当前笔触设置快照，便于原样回放） */
export function serializeInkFile(file: InkFile, brush?: BrushSettings): string {
  const out: InkFile = {
    format: INK_FORMAT,
    canvas: { ...file.canvas },
    strokes: file.strokes.map((s) => ({
      ...(s.id ? { id: s.id } : {}),
      ...(s.color ? { color: s.color } : {}),
      points: s.points.map((p) => ({
        x: round6(p.x),
        y: round6(p.y),
        t: Math.round(p.t),
        p: round4(p.p),
      })),
    })),
    ...(brush ? { brush } : file.brush ? { brush: file.brush } : {}),
  };
  return JSON.stringify(out, null, 2);
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
function round4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}

/** 整个文件的时间范围 */
export function timeRange(file: InkFile): { start: number; end: number } {
  let start = Infinity;
  let end = -Infinity;
  for (const s of file.strokes) {
    for (const p of s.points) {
      if (p.t < start) start = p.t;
      if (p.t > end) end = p.t;
    }
  }
  if (!Number.isFinite(start)) return { start: 0, end: 0 };
  return { start, end: Math.max(end, start + 1) };
}

export function countPoints(file: InkFile): number {
  return file.strokes.reduce((n, s) => n + s.points.length, 0);
}

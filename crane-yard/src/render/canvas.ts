/**
 * Canvas 2D 俯视渲染器：把离散 GameState 画成仓桥堆场场景。
 *
 * 纯绘制模块：不修改状态、不驱动规则。可选 motion 在渲染层做短插值
 * （from 旧帧 → 当前帧，t∈[0,1]），引擎状态本身永远是离散确定的。
 */
import type { CraneId, GameState, LevelDef } from '../engine/types.ts';
import { CRANE_IDS } from '../engine/types.ts';
import { railY } from '../engine/geometry.ts';

export interface ViewLayout {
  width: number;
  height: number;
  cell: number;
  ox: number;
  oy: number;
  cols: number;
  rows: number;
  /** 格 (x,y) 左上角像素。 */
  px: (x: number) => number;
  py: (y: number) => number;
  /** 格中心像素。 */
  center: (x: number, y: number) => { cx: number; cy: number };
  pointToCell: (px: number, py: number) => { x: number; y: number } | null;
}

export function computeLayout(level: LevelDef, width: number, height: number, padding = 28): ViewLayout {
  const cell = Math.floor(Math.min((width - padding * 2) / level.cols, (height - padding * 2) / level.rows));
  const boardW = cell * level.cols;
  const boardH = cell * level.rows;
  const ox = Math.round((width - boardW) / 2);
  const oy = Math.round((height - boardH) / 2);
  return {
    width,
    height,
    cell,
    ox,
    oy,
    cols: level.cols,
    rows: level.rows,
    px: (x) => ox + x * cell,
    py: (y) => oy + y * cell,
    center: (x, y) => ({ cx: ox + (x + 0.5) * cell, cy: oy + (y + 0.5) * cell }),
    pointToCell: (pxv, pyv) => {
      const x = Math.floor((pxv - ox) / cell);
      const y = Math.floor((pyv - oy) / cell);
      if (x < 0 || y < 0 || x >= level.cols || y >= level.rows) return null;
      return { x, y };
    },
  };
}

export interface Motion {
  prev: GameState;
  t: number; // 0..1，调用方做缓动
}

export interface DrawOptions {
  selected?: CraneId | null;
  highlightCells?: Array<{ x: number; y: number }>;
  ghost?: GameState | null;
  ghostTone?: 'ok' | 'bad';
  motion?: Motion | null;
  now?: number;
}

const CRANE_COLORS: Record<CraneId, string> = { A: '#38bdf8', B: '#fb923c' };
const CRANE_DARK: Record<CraneId, string> = { A: '#0c4a6e', B: '#7c2d12' };

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function shade(hex: string, amount: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1]!, 16);
  let r = (n >> 16) & 255;
  let g = (n >> 8) & 255;
  let b = n & 255;
  r = Math.max(0, Math.min(255, Math.round(r + amount)));
  g = Math.max(0, Math.min(255, Math.round(g + amount)));
  b = Math.max(0, Math.min(255, Math.round(b + amount)));
  return `rgb(${r},${g},${b})`;
}

export function drawScene(
  ctx: CanvasRenderingContext2D,
  level: LevelDef,
  state: GameState,
  view: ViewLayout,
  opts: DrawOptions = {},
): void {
  const { cell } = view;
  const motion = opts.motion ?? null;
  const now = opts.now ?? 0;

  const craneVisualX = (id: CraneId): number => {
    const cur = state.cranes[id]!.x;
    if (!motion) return cur;
    return lerp(motion.prev.cranes[id]!.x, cur, motion.t);
  };
  const craneVisualLift = (id: CraneId): number => {
    const cur = state.cranes[id]!.lift;
    if (!motion) return cur;
    return lerp(motion.prev.cranes[id]!.lift, cur, motion.t);
  };
  const boxVisual = (id: string): { x: number; y: number; z: number } => {
    const b = state.boxes[id]!;
    if (!motion) return { x: b.x, y: b.y, z: b.z };
    const p = motion.prev.boxes[id]!;
    return { x: lerp(p.x, b.x, motion.t), y: lerp(p.y, b.y, motion.t), z: lerp(p.z, b.z, motion.t) };
  };

  // —— 背景 ——
  ctx.clearRect(0, 0, view.width, view.height);
  ctx.fillStyle = '#0b1622';
  ctx.fillRect(0, 0, view.width, view.height);

  // 棋盘底板
  const boardX = view.ox - 6;
  const boardY = view.oy - 6;
  const boardW = cell * level.cols + 12;
  const boardH = cell * level.rows + 12;
  roundRectPath(ctx, boardX, boardY, boardW, boardH, 14);
  ctx.fillStyle = '#223244';
  ctx.fill();
  ctx.strokeStyle = '#3a5168';
  ctx.lineWidth = 2;
  ctx.stroke();

  // 格网
  ctx.strokeStyle = 'rgba(148, 178, 205, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= level.cols; x += 1) {
    const px = view.px(x);
    ctx.moveTo(px, view.py(0));
    ctx.lineTo(px, view.py(level.rows));
  }
  for (let y = 0; y <= level.rows; y += 1) {
    const py = view.py(y);
    ctx.moveTo(view.px(0), py);
    ctx.lineTo(view.px(level.cols), py);
  }
  ctx.stroke();

  // —— 坑位 ——
  for (const pit of level.pits) {
    const x = view.px(pit.x) + 3;
    const y = view.py(pit.y) + 3;
    const w = pit.w * cell - 6;
    const h = pit.d * cell - 6;
    roundRectPath(ctx, x, y, w, h, 8);
    ctx.fillStyle = '#070d15';
    ctx.fill();
    ctx.save();
    ctx.setLineDash([7, 5]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#34d399';
    ctx.stroke();
    ctx.restore();
    // 坑底纹理横线
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.25)';
    ctx.lineWidth = 1;
    for (let i = 1; i < Math.max(2, pit.d * 2); i += 1) {
      const ly = y + (h * i) / Math.max(2, pit.d * 2);
      ctx.beginPath();
      ctx.moveTo(x + 6, ly);
      ctx.lineTo(x + w - 6, ly);
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(110, 231, 183, 0.95)';
    ctx.font = `700 ${Math.max(10, Math.round(cell * (pit.w * pit.d === 1 ? 0.21 : 0.24)))}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(4, 10, 18, 0.85)';
    ctx.strokeText(pit.label, x + w / 2, y + h / 2);
    ctx.fillText(pit.label, x + w / 2, y + h / 2);
  }

  // —— 交接工位桥 ——
  for (const station of level.handovers) {
    const cx = view.px(station.x) + cell / 2;
    const yTop = view.py(level.railA) + cell * 0.18;
    const yBot = view.py(level.railB) + cell * 0.82;
    const w = cell * 0.62;
    ctx.save();
    roundRectPath(ctx, cx - w / 2, yTop, w, yBot - yTop, 6);
    ctx.clip();
    ctx.fillStyle = '#3f3a22';
    ctx.fillRect(cx - w / 2, yTop, w, yBot - yTop);
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 4;
    const span = yBot - yTop;
    for (let i = -2; i < span / 12 + 2; i += 1) {
      ctx.beginPath();
      ctx.moveTo(cx - w / 2 - 10, yTop + i * 12);
      ctx.lineTo(cx + w / 2 + 10, yTop + i * 12 + 14);
      ctx.stroke();
    }
    ctx.restore();
    ctx.fillStyle = '#fde68a';
    ctx.font = `800 ${Math.max(10, Math.round(cell * 0.22))}px system-ui, "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const stationLabelY = yTop - cell * 0.06;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(4, 10, 18, 0.9)';
    ctx.strokeText(station.label, cx, stationLabelY);
    ctx.fillText(station.label, cx, stationLabelY);
  }

  // —— 两条轨道（钢轨 + 枕木） ——
  for (const id of CRANE_IDS) {
    const ry = railY(level, id);
    const cy = view.py(ry) + cell / 2;
    const railColor = CRANE_COLORS[id];
    // 枕木
    ctx.fillStyle = '#4b3f33';
    for (let x = 0; x < level.cols; x += 1) {
      ctx.fillRect(view.px(x) + cell * 0.08, cy - cell * 0.2, cell * 0.84, cell * 0.4);
    }
    // 双钢轨
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = Math.max(2, cell * 0.07);
    ctx.beginPath();
    ctx.moveTo(view.px(0) - 4, cy - cell * 0.16);
    ctx.lineTo(view.px(level.cols) + 4, cy - cell * 0.16);
    ctx.moveTo(view.px(0) - 4, cy + cell * 0.16);
    ctx.lineTo(view.px(level.cols) + 4, cy + cell * 0.16);
    ctx.stroke();
    // 轨道色标
    ctx.strokeStyle = railColor;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(view.px(0) - 4, cy);
    ctx.lineTo(view.px(level.cols) + 4, cy);
    ctx.stroke();
    ctx.globalAlpha = 1;
    // 轨名（放在轨道右端上方，避开左端可能的坑位标签）
    const railLabel = id === 'A' ? '1 号轨' : '2 号轨';
    ctx.font = `800 ${Math.max(10, Math.round(cell * 0.2))}px system-ui, "PingFang SC", sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    const railLabelX = view.px(level.cols) - 6;
    const railLabelY = cy - cell * 0.2;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(6, 12, 20, 0.9)';
    ctx.strokeText(railLabel, railLabelX, railLabelY);
    ctx.fillStyle = railColor;
    ctx.fillText(railLabel, railLabelX, railLabelY);
  }

  // —— 吊缆（先画，箱子/吊车压在端点上） ——
  for (const id of CRANE_IDS) {
    const crane = state.cranes[id]!;
    if (!crane.grip) continue;
    const g = crane.grip;
    const def = level.boxes.find((b) => b.id === g.boxId);
    if (!def) continue;
    const cvx = craneVisualX(id);
    const hook = view.center(cvx, railY(level, id));
    const bv = boxVisual(g.boxId);
    const attachX = view.px(bv.x + g.offsetX + 0.5);
    const attachY = view.py(bv.y + g.offsetY + 0.5);
    const lift = craneVisualLift(id);
    // 缆长随 lift 略微变化（仅视觉）
    const sag = Math.max(0, 1 - lift / 4) * cell * 0.25;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(hook.cx, hook.cy);
    ctx.quadraticCurveTo((hook.cx + attachX) / 2, (hook.cy + attachY) / 2 + sag, attachX, attachY);
    ctx.stroke();
    // 吊钩
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.arc(attachX, attachY, Math.max(2.5, cell * 0.07), 0, Math.PI * 2);
    ctx.fill();
  }

  // —— 箱子（按底面高程从低到高绘制：俯视下升高的箱子会遮挡低处同格物体） ——
  const drawBoxes = level.boxes
    .map((def) => ({ def, b: state.boxes[def.id]!, bv: boxVisual(def.id) }))
    .sort((p, q) => p.bv.z - q.bv.z || (p.def.id < q.def.id ? -1 : p.def.id > q.def.id ? 1 : 0));
  for (const { def, b, bv } of drawBoxes) {
    const x = view.px(bv.x) + 2.5;
    const y = view.py(bv.y) + 2.5;
    const w = def.w * cell - 5;
    const h = def.d * cell - 5;
    const carried = b.status !== 'grounded';
    // 投影（被吊运时随高度向下偏移，体现抬升）
    if (carried) {
      const liftOffset = 4 + Math.max(0, bv.z) * 3;
      ctx.fillStyle = 'rgba(0,0,0,0.32)';
      roundRectPath(ctx, x + 2, y + liftOffset, w, h, 7);
      ctx.fill();
    }
    roundRectPath(ctx, x, y, w, h, 7);
    const grad = ctx.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, shade(def.color, 28));
    grad.addColorStop(1, shade(def.color, -28));
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.lineWidth = def.heavy ? 3 : 2;
    ctx.strokeStyle = def.heavy ? '#fef3c7' : 'rgba(15, 23, 42, 0.55)';
    ctx.stroke();
    // 箱体加强筋
    ctx.strokeStyle = 'rgba(15,23,42,0.28)';
    ctx.lineWidth = 1.5;
    const ribs = Math.max(1, def.w * 2);
    for (let i = 1; i < ribs; i += 1) {
      const rx = x + (w * i) / ribs;
      ctx.beginPath();
      ctx.moveTo(rx, y + 4);
      ctx.lineTo(rx, y + h - 4);
      ctx.stroke();
    }
    // 标签：竖长条沿长边旋转；横条放得下就全名；放不下则缩字号
    const fontSize = Math.max(10, Math.round(cell * (def.heavy ? 0.26 : 0.23)));
    const labelFont = (size: number): string =>
      `800 ${size}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = def.heavy ? '#451a03' : '#0b1622';
    ctx.font = labelFont(fontSize);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = def.label;
    const maxTextW = w - 10;
    const labelW = ctx.measureText(label).width;
    if (def.d > def.w && labelW > maxTextW) {
      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(label, 0, 0);
      ctx.restore();
    } else if (labelW <= maxTextW) {
      ctx.fillText(label, x + w / 2, y + h / 2);
    } else {
      const shrunk = Math.max(9, Math.floor((fontSize * maxTextW) / labelW));
      ctx.font = labelFont(shrunk);
      ctx.fillText(label, x + w / 2, y + h / 2);
    }
    // 尺寸角标
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `600 ${Math.max(9, Math.round(cell * 0.18))}px ui-monospace, monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${def.w}×${def.d}`, x + w - 5, y + h - 4);
  }

  // —— 吊车 ——
  for (const id of CRANE_IDS) {
    const crane = state.cranes[id]!;
    const cvx = craneVisualX(id);
    const c = view.center(cvx, railY(level, id));
    const cw = cell * 0.78;
    const ch = cell * 0.6;
    const color = CRANE_COLORS[id];
    const selected = opts.selected === id;
    if (selected) {
      const pulse = 0.5 + 0.5 * Math.sin(now / 220);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.55 + pulse * 0.4;
      ctx.lineWidth = 3;
      roundRectPath(ctx, c.cx - cw / 2 - 5 - pulse * 3, c.cy - ch / 2 - 5 - pulse * 3, cw + 10 + pulse * 6, ch + 10 + pulse * 6, 10);
      ctx.stroke();
      ctx.restore();
    }
    // 车轮
    ctx.fillStyle = '#0f172a';
    for (const wx of [-cw * 0.32, cw * 0.32]) {
      ctx.beginPath();
      ctx.arc(c.cx + wx, c.cy + ch * 0.42, Math.max(2.5, cell * 0.09), 0, Math.PI * 2);
      ctx.fill();
    }
    // 车体
    roundRectPath(ctx, c.cx - cw / 2, c.cy - ch / 2, cw, ch, 8);
    const g = ctx.createLinearGradient(c.cx - cw / 2, c.cy - ch / 2, c.cx + cw / 2, c.cy + ch / 2);
    g.addColorStop(0, shade(color, 30));
    g.addColorStop(1, CRANE_DARK[id]);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.stroke();
    // 编号
    ctx.fillStyle = '#ffffff';
    ctx.font = `900 ${Math.round(cell * 0.4)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(id, c.cx, c.cy - cell * 0.02);
    // 吊机状态小点
    if (crane.grip) {
      ctx.fillStyle = crane.grip.kind === 'end' ? '#fde047' : '#4ade80';
      ctx.beginPath();
      ctx.arc(c.cx + cw * 0.36, c.cy - ch * 0.3, Math.max(3, cell * 0.08), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // —— 预览幽灵状态 ——
  if (opts.ghost) {
    const ghost = opts.ghost;
    ctx.save();
    ctx.globalAlpha = 0.55;
    for (const def of level.boxes) {
      const b = ghost.boxes[def.id]!;
      const cur = state.boxes[def.id]!;
      if (b.x === cur.x && b.y === cur.y && b.z === cur.z && b.status === cur.status) continue;
      const x = view.px(b.x) + 2.5;
      const y = view.py(b.y) + 2.5;
      const w = def.w * cell - 5;
      const h = def.d * cell - 5;
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = opts.ghostTone === 'bad' ? '#f87171' : '#4ade80';
      roundRectPath(ctx, x, y, w, h, 7);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = opts.ghostTone === 'bad' ? 'rgba(248,113,113,0.12)' : 'rgba(74,222,128,0.12)';
      roundRectPath(ctx, x, y, w, h, 7);
      ctx.fill();
    }
    for (const id of CRANE_IDS) {
      const gc = ghost.cranes[id]!;
      const cc = state.cranes[id]!;
      if (gc.x === cc.x && gc.lift === cc.lift && gc.grip?.boxId === cc.grip?.boxId) continue;
      const c = view.center(gc.x, railY(level, id));
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = opts.ghostTone === 'bad' ? '#f87171' : CRANE_COLORS[id];
      roundRectPath(ctx, c.cx - cell * 0.39, c.cy - cell * 0.3, cell * 0.78, cell * 0.6, 8);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  // —— 冲突格子高亮 ——
  if (opts.highlightCells && opts.highlightCells.length > 0) {
    const pulse = 0.5 + 0.5 * Math.sin(now / 160);
    for (const c of opts.highlightCells) {
      const x = view.px(c.x) + 2;
      const y = view.py(c.y) + 2;
      const s = cell - 4;
      ctx.fillStyle = `rgba(248, 113, 113, ${0.22 + pulse * 0.18})`;
      roundRectPath(ctx, x, y, s, s, 6);
      ctx.fill();
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      // 叉号
      ctx.strokeStyle = '#fecaca';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x + s * 0.28, y + s * 0.28);
      ctx.lineTo(x + s * 0.72, y + s * 0.72);
      ctx.moveTo(x + s * 0.72, y + s * 0.28);
      ctx.lineTo(x + s * 0.28, y + s * 0.72);
      ctx.stroke();
    }
  }
}

/** 命中测试：返回点击位置对应的吊车（车体范围内）。 */
export function pickCrane(level: LevelDef, state: GameState, view: ViewLayout, pxv: number, pyv: number): CraneId | null {
  for (const id of CRANE_IDS) {
    const crane = state.cranes[id]!;
    const c = view.center(crane.x, railY(level, id));
    const cw = view.cell * 0.5;
    const ch = view.cell * 0.42;
    if (Math.abs(pxv - c.cx) <= cw && Math.abs(pyv - c.cy) <= ch) return id;
  }
  return null;
}

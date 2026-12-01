/**
 * Canvas 2D 棋盘渲染器：把纯数据 GameState 画成回合制关卡画面。
 * 不依赖任何第三方库；位置插值由 main.ts 的 rAF 循环驱动，
 * 本类只负责按给定的显示坐标（grid 浮点）绘制。
 */
import type { GameState, LevelDef, Pos } from '../engine/types.js';
import { parseLevel, type ParsedLevel } from '../engine/levels.js';
import { deriveMechanisms } from '../engine/engine.js';

export interface DrawUnit {
  key: string;
  label: string;
  kind: 'player' | 'shadow';
  /** 引擎逻辑坐标（整数格），用于同格分组错位。 */
  target: Pos;
  /** 插值后的显示坐标（grid 单位，浮点）。 */
  display: Pos;
  shadowId?: number;
}

/** 机关组配色（按字母序循环取色）。 */
const GROUP_COLORS = [
  { main: '#f6b73c', soft: 'rgba(246,183,60,0.22)', glow: 'rgba(246,183,60,0.55)' },
  { main: '#4dd0e1', soft: 'rgba(77,208,225,0.22)', glow: 'rgba(77,208,225,0.55)' },
  { main: '#81c784', soft: 'rgba(129,199,132,0.22)', glow: 'rgba(129,199,132,0.55)' },
  { main: '#f07ab0', soft: 'rgba(240,122,176,0.22)', glow: 'rgba(240,122,176,0.55)' },
  { main: '#9fa8da', soft: 'rgba(159,168,218,0.22)', glow: 'rgba(159,168,218,0.55)' },
];

function groupColor(group: string) {
  const idx = group.charCodeAt(0) - 'a'.charCodeAt(0);
  return GROUP_COLORS[idx % GROUP_COLORS.length]!;
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export class BoardRenderer {
  private readonly ctx: CanvasRenderingContext2D;
  private cell = 44;
  private parsed: ParsedLevel | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前浏览器不支持 Canvas 2D');
    this.ctx = ctx;
  }

  /** 根据关卡与可用宽度重新设置画布像素尺寸与格子大小。 */
  setLevel(level: LevelDef, availableWidth: number, availableHeight: number): void {
    const parsed = parseLevel(level);
    this.parsed = parsed;
    const byW = availableWidth / parsed.width;
    const byH = availableHeight / parsed.height;
    const cell = Math.max(22, Math.min(58, Math.floor(Math.min(byW, byH))));
    this.cell = cell;
    const dpr = Math.min(2, globalThis.window?.devicePixelRatio || 1);
    const cssW = parsed.width * cell;
    const cssH = parsed.height * cell;
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
    this.canvas.width = Math.round(cssW * dpr);
    this.canvas.height = Math.round(cssH * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  getCell(): number {
    return this.cell;
  }

  draw(state: GameState, displays: ReadonlyMap<string, Pos>, nowMs: number): void {
    const parsed = this.parsed ?? parseLevel(state.level);
    const ctx = this.ctx;
    const cell = this.cell;
    const W = parsed.width * cell;
    const H = parsed.height * cell;

    ctx.clearRect(0, 0, W, H);
    // 棋盘底色
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#171a26');
    bg.addColorStop(1, '#12141d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const mech = deriveMechanisms(parsed, [
      { id: 'player', pos: state.world.player },
      ...state.world.shadows.map((s) => ({ id: `shadow#${s.id}`, pos: s.pos })),
    ]);

    // 地块
    for (let y = 0; y < parsed.height; y += 1) {
      for (let x = 0; x < parsed.width; x += 1) {
        const ch = parsed.chars[y]![x]!;
        const px = x * cell;
        const py = y * cell;
        if (ch === '#') {
          this.drawWall(px, py, cell);
        } else {
          this.drawFloor(px, py, cell, (x + y) % 2 === 0);
          if (ch === 'G') this.drawGoal(px, py, cell, nowMs);
          const sg = parsed.switchTileGroup.get(`${x},${y}`);
          if (sg) this.drawSwitch(px, py, cell, sg, Boolean(mech.pressed[sg]), nowMs);
          const dg = parsed.doorTileGroup.get(`${x},${y}`);
          if (dg) this.drawDoor(px, py, cell, dg, Boolean(mech.open[dg]), mech.reason[dg] ?? 'closed', nowMs);
        }
      }
    }

    // 单位（同格时按组内序号做环形错位，避免完全重叠）
    const units: DrawUnit[] = [
      { key: 'player', label: '你', kind: 'player', target: state.world.player, display: displays.get('player') ?? state.world.player },
      ...state.world.shadows.map((s) => ({
        key: `shadow:${s.id}`,
        label: `#${s.id}`,
        kind: 'shadow' as const,
        target: s.pos,
        display: displays.get(`shadow:${s.id}`) ?? s.pos,
        shadowId: s.id,
      })),
    ];
    const groups = new Map<string, DrawUnit[]>();
    for (const u of units) {
      const k = `${u.target.x},${u.target.y}`;
      const arr = groups.get(k) ?? [];
      arr.push(u);
      groups.set(k, arr);
    }
    const slotOffset = new Map<string, { dx: number; dy: number }>();
    for (const arr of groups.values()) {
      if (arr.length === 1) {
        slotOffset.set(arr[0]!.key, { dx: 0, dy: 0 });
      } else {
        arr.forEach((u, i) => {
          const angle = -Math.PI / 2 + (i * Math.PI * 2) / arr.length;
          const r = cell * 0.17;
          slotOffset.set(u.key, { dx: Math.cos(angle) * r, dy: Math.sin(angle) * r });
        });
      }
    }
    for (const u of units) {
      const off = slotOffset.get(u.key) ?? { dx: 0, dy: 0 };
      const cx = u.display.x * cell + cell / 2 + off.dx;
      const cy = u.display.y * cell + cell / 2 + off.dy;
      if (u.kind === 'player') this.drawPlayer(cx, cy, cell);
      else this.drawShadow(cx, cy, cell, u.shadowId ?? 1, nowMs);
    }
  }

  private drawFloor(px: number, py: number, cell: number, checker: boolean): void {
    const ctx = this.ctx;
    ctx.fillStyle = checker ? '#262b3d' : '#222636';
    roundedRect(ctx, px + 1, py + 1, cell - 2, cell - 2, Math.max(3, cell * 0.08));
    ctx.fill();
  }

  private drawWall(px: number, py: number, cell: number): void {
    const ctx = this.ctx;
    const inset = Math.max(1, cell * 0.04);
    const g = ctx.createLinearGradient(px, py, px, py + cell);
    g.addColorStop(0, '#454d6b');
    g.addColorStop(1, '#333a55');
    ctx.fillStyle = g;
    roundedRect(ctx, px + inset, py + inset, cell - inset * 2, cell - inset * 2, Math.max(3, cell * 0.12));
    ctx.fill();
    ctx.strokeStyle = 'rgba(10,12,20,0.55)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    // 砖缝
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px + cell * 0.18, py + cell * 0.5);
    ctx.lineTo(px + cell * 0.82, py + cell * 0.5);
    ctx.stroke();
  }

  private drawSwitch(px: number, py: number, cell: number, group: string, pressed: boolean, now: number): void {
    const ctx = this.ctx;
    const c = groupColor(group);
    const cx = px + cell / 2;
    const cy = py + cell / 2;
    const r = cell * 0.30;
    // 底座
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.beginPath();
    ctx.arc(cx, cy + cell * 0.05, r * 1.12, 0, Math.PI * 2);
    ctx.fill();
    if (pressed) {
      const pulse = 0.5 + 0.5 * Math.sin(now / 260);
      ctx.fillStyle = c.glow;
      ctx.beginPath();
      ctx.arc(cx, cy, r * (1.25 + pulse * 0.18), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = pressed ? c.main : '#3a415c';
    ctx.strokeStyle = c.main;
    ctx.lineWidth = Math.max(2, cell * 0.05);
    ctx.beginPath();
    ctx.arc(cx, cy + (pressed ? cell * 0.04 : 0), r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // 组名字母
    ctx.fillStyle = pressed ? '#1a1420' : c.main;
    ctx.font = `700 ${Math.round(cell * 0.34)}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(group.toUpperCase(), cx, cy + (pressed ? cell * 0.05 : 0) + 1);
  }

  private drawDoor(px: number, py: number, cell: number, group: string, open: boolean, reason: string, now: number): void {
    const ctx = this.ctx;
    const c = groupColor(group);
    const pad = cell * 0.08;
    const x = px + pad;
    const y = py + pad;
    const w = cell - pad * 2;
    const h = cell - pad * 2;

    if (open) {
      // 开启：门框 + 半透明通道
      ctx.fillStyle = c.soft;
      roundedRect(ctx, x, y, w, h, cell * 0.1);
      ctx.fill();
      ctx.strokeStyle = c.main;
      ctx.lineWidth = Math.max(2, cell * 0.06);
      roundedRect(ctx, x + 1, y + 1, w - 2, h - 2, cell * 0.1);
      ctx.stroke();
      // 两侧门柱
      ctx.fillStyle = c.main;
      roundedRect(ctx, x, y, cell * 0.12, h, 3);
      ctx.fill();
      roundedRect(ctx, x + w - cell * 0.12, y, cell * 0.12, h, 3);
      ctx.fill();
      // 流动箭头提示可通行
      const shift = ((now / 900) % 1) * cell * 0.18;
      ctx.fillStyle = c.main;
      ctx.globalAlpha = 0.75;
      for (let i = 0; i < 2; i += 1) {
        const ax = px + cell * 0.34 + i * cell * 0.22 + shift;
        const ay = py + cell * 0.5;
        ctx.beginPath();
        ctx.moveTo(ax, ay - cell * 0.1);
        ctx.lineTo(ax + cell * 0.12, ay);
        ctx.lineTo(ax, ay + cell * 0.1);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (reason === 'occupied') {
        // 占用保持：加一个小锁开标识点
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(px + cell * 0.82, py + cell * 0.18, cell * 0.07, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // 关闭：门板 + 横栏
      const g = ctx.createLinearGradient(x, y, x, y + h);
      g.addColorStop(0, '#5a6280');
      g.addColorStop(1, '#3c435e');
      ctx.fillStyle = g;
      roundedRect(ctx, x, y, w, h, cell * 0.1);
      ctx.fill();
      ctx.strokeStyle = c.main;
      ctx.lineWidth = Math.max(2, cell * 0.05);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(10,12,20,0.6)';
      ctx.lineWidth = Math.max(2, cell * 0.06);
      for (let i = 1; i <= 3; i += 1) {
        const yy = y + (h * i) / 4;
        ctx.beginPath();
        ctx.moveTo(x + cell * 0.1, yy);
        ctx.lineTo(x + w - cell * 0.1, yy);
        ctx.stroke();
      }
      ctx.fillStyle = c.main;
      ctx.font = `700 ${Math.round(cell * 0.3)}px ui-sans-serif, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(group.toUpperCase(), px + cell / 2, py + cell / 2 + 1);
    }
  }

  private drawGoal(px: number, py: number, cell: number, now: number): void {
    const ctx = this.ctx;
    const cx = px + cell / 2;
    const baseY = py + cell * 0.82;
    // 光圈
    const pulse = 0.5 + 0.5 * Math.sin(now / 300);
    ctx.fillStyle = `rgba(124,252,154,${0.10 + pulse * 0.10})`;
    ctx.beginPath();
    ctx.arc(cx, py + cell / 2, cell * (0.42 + pulse * 0.05), 0, Math.PI * 2);
    ctx.fill();
    // 旗杆
    ctx.strokeStyle = '#e8ecf8';
    ctx.lineWidth = Math.max(2, cell * 0.05);
    ctx.beginPath();
    ctx.moveTo(cx - cell * 0.12, baseY);
    ctx.lineTo(cx - cell * 0.12, py + cell * 0.16);
    ctx.stroke();
    // 飘动的旗
    const wave = Math.sin(now / 180) * cell * 0.05;
    ctx.fillStyle = '#7CFC9A';
    ctx.beginPath();
    ctx.moveTo(cx - cell * 0.1, py + cell * 0.18);
    ctx.lineTo(cx + cell * 0.34, py + cell * 0.26 + wave);
    ctx.lineTo(cx - cell * 0.1, py + cell * 0.40);
    ctx.closePath();
    ctx.fill();
    // 底座星
    ctx.fillStyle = '#7CFC9A';
    ctx.beginPath();
    ctx.arc(cx - cell * 0.12, baseY, cell * 0.07, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawPlayer(cx: number, cy: number, cell: number): void {
    const ctx = this.ctx;
    const r = cell * 0.30;
    // 阴影
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.beginPath();
    ctx.ellipse(cx, cy + r * 0.95, r * 0.9, r * 0.32, 0, 0, Math.PI * 2);
    ctx.fill();
    // 身体
    const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.4, r * 0.2, cx, cy, r * 1.1);
    g.addColorStop(0, '#8fb0ff');
    g.addColorStop(1, '#3f6fe0');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 2;
    ctx.stroke();
    // 眼睛
    ctx.fillStyle = '#10131f';
    ctx.beginPath();
    ctx.arc(cx - r * 0.32, cy - r * 0.12, r * 0.13, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.32, cy - r * 0.12, r * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(cx - r * 0.28, cy - r * 0.17, r * 0.05, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.36, cy - r * 0.17, r * 0.05, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawShadow(cx: number, cy: number, cell: number, id: number, now: number): void {
    const ctx = this.ctx;
    const r = cell * 0.30;
    const bob = Math.sin(now / 320 + id) * cell * 0.03;
    cy += bob;
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.beginPath();
    ctx.ellipse(cx, cy + r * 0.95 - bob, r * 0.85, r * 0.3, 0, 0, Math.PI * 2);
    ctx.fill();
    // 幽灵身体（半透明紫）
    ctx.fillStyle = 'rgba(178,132,255,0.62)';
    ctx.strokeStyle = 'rgba(226,210,255,0.9)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.1, r, Math.PI, 0);
    ctx.lineTo(cx + r, cy + r * 0.75);
    // 波浪下摆
    const waves = 3;
    for (let i = 0; i < waves; i += 1) {
      const x0 = cx + r - ((i * 2 + 1) * r * 2) / (waves * 2);
      const x1 = cx + r - ((i * 2 + 2) * r * 2) / (waves * 2);
      ctx.quadraticCurveTo(x0, cy + r * 1.05, x1, cy + r * 0.75);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    // 眼睛
    ctx.fillStyle = '#241a3d';
    ctx.beginPath();
    ctx.arc(cx - r * 0.3, cy - r * 0.15, r * 0.12, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.3, cy - r * 0.15, r * 0.12, 0, Math.PI * 2);
    ctx.fill();
    // 编号徽章
    ctx.fillStyle = '#2a1f47';
    ctx.beginPath();
    ctx.arc(cx + r * 0.75, cy - r * 0.75, cell * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#d9c8ff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#efe8ff';
    ctx.font = `700 ${Math.round(cell * 0.18)}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(id), cx + r * 0.75, cy - r * 0.75 + 0.5);
  }
}

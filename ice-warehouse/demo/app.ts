import type { GameState, StaticLevel, Direction, StepTrace } from '../src/types.ts';
import { Tile, Direction as Dir } from '../src/types.ts';
import { LEVELS } from '../src/levels.ts';
import { GameSession } from '../src/game.ts';

type Mode = 'idle' | 'busy' | 'replay' | 'won';

const COLORS = {
  background: '#0b1322',
  wall: '#13203a',
  wallEdge: '#22365c',
  floor: '#2b3d5e',
  floorAlt: '#273754',
  ice: '#bfe9ff',
  iceEdge: '#7fc7ef',
  bumper: '#6d5a2f',
  bumperStripe: '#4d3f20',
  plateOff: '#5a4a24',
  plateOn: '#ffd166',
  doorClosed: '#8e3a3a',
  doorOpen: '#3a6e52',
  goal: '#54d18c',
  goalRing: '#b6f3d0',
  box: '#c98a4b',
  boxEdge: '#7a4f24',
  player: '#57b8ff',
  playerEdge: '#1d6fb0',
  text: '#e6eefc',
};

const STEP_MS = 130; // 固定逻辑节拍：每格动画耗时，与帧率无关
const KEY_TO_DIR: Record<string, Direction> = {
  ArrowUp: Dir.Up,
  ArrowDown: Dir.Down,
  ArrowLeft: Dir.Left,
  ArrowRight: Dir.Right,
  w: Dir.Up,
  s: Dir.Down,
  a: Dir.Left,
  d: Dir.Right,
  W: Dir.Up,
  S: Dir.Down,
  A: Dir.Left,
  D: Dir.Right,
};

interface AnimActor {
  id: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

interface TurnAnimation {
  moves: StepTrace[];
  index: number;
  progress: number; // 当前格 0..1
  actors: Map<string, AnimActor>;
  onDone: () => void;
}

interface ReplayAnimation {
  frames: { state: GameState; step: StepTrace | null }[];
  index: number;
  progress: number;
  onDone: () => void;
}

class BoardUI {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private session: GameSession;
  private levelIndex = 0;
  private mode: Mode = 'idle';
  private turnAnim: TurnAnimation | null = null;
  private replayAnim: ReplayAnimation | null = null;
  private lastTime = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前浏览器不支持 Canvas 2D');
    this.ctx = ctx;
    this.session = new GameSession(LEVELS[0]);
  }

  get level(): StaticLevel {
    return this.session.level;
  }

  get busy(): boolean {
    return this.mode === 'busy' || this.mode === 'replay';
  }

  start(): void {
    this.bindInput();
    this.syncHud();
    this.loop(performance.now());
  }

  // ---------- 关卡 / 会话操作 ----------

  loadLevel(index: number): void {
    if (index < 0 || index >= LEVELS.length) return;
    this.levelIndex = index;
    this.session = new GameSession(LEVELS[index]);
    this.turnAnim = null;
    this.replayAnim = null;
    this.mode = 'idle';
    this.syncHud();
  }

  nextLevel(): void {
    this.loadLevel((this.levelIndex + 1) % LEVELS.length);
  }

  prevLevel(): void {
    this.loadLevel((this.levelIndex - 1 + LEVELS.length) % LEVELS.length);
  }

  restart(): void {
    if (this.busy) return;
    this.session.restart();
    this.turnAnim = null;
    this.replayAnim = null;
    this.mode = 'idle';
    this.syncHud();
  }

  undo(): void {
    if (this.busy || !this.session.canUndo) return;
    this.session.undo();
    this.turnAnim = null;
    this.mode = 'idle';
    this.syncHud();
  }

  press(direction: Direction): void {
    if (this.busy) return; // 停稳前不接受下一步
    const record = this.session.press(direction);
    if (!record.moved && record.trace.filter((t) => t.kind === 'move').length === 0) {
      // 完全没动：不播放位移动画，直接刷新状态（仍算一回合，历史已记录）
      this.mode = this.session.state.won ? 'won' : 'idle';
      this.syncHud();
      return;
    }
    this.mode = 'busy';
    this.syncHud();
    this.turnAnim = {
      moves: record.trace,
      index: 0,
      progress: 0,
      actors: new Map(),
      onDone: () => {
        this.turnAnim = null;
        this.mode = this.session.state.won ? 'won' : 'idle';
        this.syncHud();
      },
    };
  }

  replay(): void {
    if (this.busy) return;
    if (this.session.turnRecords.length === 0) return;
    const frames = this.session.replayFrames();
    this.mode = 'replay';
    this.replayAnim = {
      frames,
      index: 0,
      progress: 0,
      onDone: () => {
        this.replayAnim = null;
        this.mode = this.session.state.won ? 'won' : 'idle';
        this.syncHud();
      },
    };
    this.syncHud();
  }

  // ---------- 输入 ----------

  private bindInput(): void {
    window.addEventListener('keydown', (e) => {
      const dir = KEY_TO_DIR[e.key];
      if (dir) {
        e.preventDefault();
        this.press(dir);
        return;
      }
      if (e.key === 'z' || e.key === 'Z') this.undo();
      else if (e.key === 'r' || e.key === 'R') this.restart();
      else if (e.key === 'p' || e.key === 'P') this.replay();
    });

    document.querySelectorAll<HTMLButtonElement>('[data-dir]').forEach((btn) => {
      btn.addEventListener('click', () => this.press(btn.dataset.dir as Direction));
    });
    document.getElementById('btn-undo')!.addEventListener('click', () => this.undo());
    document.getElementById('btn-restart')!.addEventListener('click', () => this.restart());
    document.getElementById('btn-replay')!.addEventListener('click', () => this.replay());
    document.getElementById('btn-prev-level')!.addEventListener('click', () => this.prevLevel());
    document.getElementById('btn-next-level')!.addEventListener('click', () => this.nextLevel());
  }

  // ---------- 主循环 ----------

  private loop = (now: number): void => {
    const dt = Math.min(now - this.lastTime, 80);
    this.lastTime = now;
    this.update(dt);
    this.render();
    requestAnimationFrame(this.loop);
  };

  private update(dt: number): void {
    if (this.turnAnim) this.updateTurn(dt);
    if (this.replayAnim) this.updateReplay(dt);
  }

  private updateTurn(dt: number): void {
    const anim = this.turnAnim!;
    anim.progress += dt / STEP_MS;
    while (anim.progress >= 1) {
      anim.progress -= 1;
      anim.index += 1;
      if (anim.index >= anim.moves.length) {
        anim.onDone();
        return;
      }
    }
    // 记录每个实体“已完成移动后所处的格子”（最后停留格）。
    // 当前正在进行的单格移动在渲染层用 anim.progress 插值，其余实体保持在停留格。
    anim.actors.clear();
    for (let i = 0; i < anim.index && i < anim.moves.length; i += 1) {
      const step = anim.moves[i];
      if (step.kind !== 'move') continue;
      anim.actors.set(step.actorId, {
        id: step.actorId,
        fromX: step.to.x,
        fromY: step.to.y,
        toX: step.to.x,
        toY: step.to.y,
      });
    }
  }

  private updateReplay(dt: number): void {
    const anim = this.replayAnim!;
    anim.progress += dt / STEP_MS;
    if (anim.progress >= 1) {
      anim.progress = 0;
      anim.index += 1;
      if (anim.index >= anim.frames.length) {
        anim.onDone();
      }
    }
  }

  // ---------- 渲染 ----------

  private cellSize(): number {
    const pad = 16;
    const maxW = this.canvas.width - pad * 2;
    const maxH = this.canvas.height - pad * 2;
    return Math.floor(Math.min(maxW / this.level.width, maxH / this.level.height));
  }

  private origin(): { ox: number; oy: number } {
    const cs = this.cellSize();
    return {
      ox: Math.floor((this.canvas.width - cs * this.level.width) / 2),
      oy: Math.floor((this.canvas.height - cs * this.level.height) / 2),
    };
  }

  private render(): void {
    const { ctx, canvas } = this;
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    this.drawTiles();
    this.drawMechanisms();
    this.drawEntities();
  }

  private drawTiles(): void {
    const cs = this.cellSize();
    const { ox, oy } = this.origin();
    for (let y = 0; y < this.level.height; y += 1) {
      for (let x = 0; x < this.level.width; x += 1) {
        const px = ox + x * cs;
        const py = oy + y * cs;
        const tile = this.level.tiles[y][x];
        this.paintTile(tile, px, py, cs, x, y);
      }
    }
  }

  private paintTile(tile: Tile, px: number, py: number, cs: number, gx: number, gy: number): void {
    const { ctx } = this;
    const r = Math.max(4, cs * 0.12);
    switch (tile) {
      case Tile.Wall:
        ctx.fillStyle = COLORS.wall;
        this.roundRect(px + 1, py + 1, cs - 2, cs - 2, r);
        ctx.fill();
        ctx.strokeStyle = COLORS.wallEdge;
        ctx.lineWidth = 2;
        ctx.stroke();
        break;
      case Tile.Ice:
        ctx.fillStyle = COLORS.ice;
        this.roundRect(px + 2, py + 2, cs - 4, cs - 4, r);
        ctx.fill();
        ctx.strokeStyle = COLORS.iceEdge;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        // 高光线
        ctx.strokeStyle = 'rgba(255,255,255,0.55)';
        ctx.beginPath();
        ctx.moveTo(px + cs * 0.25, py + cs * 0.3);
        ctx.lineTo(px + cs * 0.55, py + cs * 0.3);
        ctx.stroke();
        break;
      case Tile.Bumper:
        ctx.fillStyle = COLORS.bumper;
        this.roundRect(px + 2, py + 2, cs - 4, cs - 4, r);
        ctx.fill();
        ctx.strokeStyle = COLORS.bumperStripe;
        ctx.lineWidth = 2;
        for (let i = -cs; i < cs * 2; i += 8) {
          ctx.beginPath();
          ctx.moveTo(px + i, py + cs);
          ctx.lineTo(px + i + cs, py);
          ctx.stroke();
        }
        break;
      case Tile.Plate:
      case Tile.Door:
      case Tile.Goal:
      case Tile.Floor:
      default: {
        ctx.fillStyle = (gx + gy) % 2 === 0 ? COLORS.floor : COLORS.floorAlt;
        this.roundRect(px + 1, py + 1, cs - 2, cs - 2, r);
        ctx.fill();
        break;
      }
    }
  }

  private drawMechanisms(): void {
    const { ctx } = this;
    const cs = this.cellSize();
    const { ox, oy } = this.origin();
    const state = this.displayState();

    // 停靠格
    for (const g of this.level.goals) {
      const cx = ox + g.x * cs + cs / 2;
      const cy = oy + g.y * cs + cs / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, cs * 0.26, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(84,209,140,0.25)';
      ctx.fill();
      ctx.strokeStyle = COLORS.goalRing;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, cs * 0.1, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.goal;
      ctx.fill();
    }

    // 开关板
    for (const [group, cells] of this.level.plates) {
      const active = state.platesActive[group] === true;
      for (const c of cells) {
        const px = ox + c.x * cs;
        const py = oy + c.y * cs;
        ctx.fillStyle = active ? COLORS.plateOn : COLORS.plateOff;
        this.roundRect(px + cs * 0.18, py + cs * 0.18, cs * 0.64, cs * 0.64, cs * 0.1);
        ctx.fill();
        ctx.strokeStyle = active ? '#fff1bd' : '#3a2f16';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    // 门：开时画成下沉的绿色门框，关时画红色实心门板
    for (const [doorId, at] of this.level.doors) {
      const px = ox + at.x * cs;
      const py = oy + at.y * cs;
      const open = state.doorsOpen[doorId] === true;
      if (open) {
        ctx.strokeStyle = COLORS.doorOpen;
        ctx.lineWidth = 3;
        this.roundRect(px + 4, py + 4, cs - 8, cs - 8, 6);
        ctx.stroke();
      } else {
        ctx.fillStyle = COLORS.doorClosed;
        this.roundRect(px + 2, py + 2, cs - 4, cs - 4, 6);
        ctx.fill();
        ctx.strokeStyle = '#5a2222';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.25)';
        ctx.fillRect(px + cs * 0.45, py + 6, 3, cs - 12);
      }
    }
  }

  private drawEntities(): void {
    const cs = this.cellSize();
    const { ox, oy } = this.origin();
    const positions = this.displayPositions();

    for (const box of this.session.state.boxes) {
      const pos = positions.get(box.id);
      const gx = pos ? pos.x : box.x;
      const gy = pos ? pos.y : box.y;
      this.drawBox(ox + gx * cs, oy + gy * cs, cs, box.id);
    }
    const pp = positions.get(this.session.state.player.id);
    const px = pp ? pp.x : this.session.state.player.x;
    const py = pp ? pp.y : this.session.state.player.y;
    this.drawPlayer(ox + px * cs, oy + py * cs, cs);
  }

  private drawBox(x: number, y: number, cs: number, id: string): void {
    const { ctx } = this;
    const inset = cs * 0.12;
    ctx.fillStyle = COLORS.box;
    this.roundRect(x + inset, y + inset, cs - inset * 2, cs - inset * 2, cs * 0.14);
    ctx.fill();
    ctx.strokeStyle = COLORS.boxEdge;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    // 十字打包带
    ctx.strokeStyle = 'rgba(0,0,0,0.25)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x + cs / 2, y + inset);
    ctx.lineTo(x + cs / 2, y + cs - inset);
    ctx.moveTo(x + inset, y + cs / 2);
    ctx.lineTo(x + cs - inset, y + cs / 2);
    ctx.stroke();
    // 编号小点
    const n = Number(id.split('-')[1] ?? 0) + 1;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = `${Math.floor(cs * 0.3)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(n), x + cs / 2, y + cs / 2 + cs * 0.02);
  }

  private drawPlayer(x: number, y: number, cs: number): void {
    const { ctx } = this;
    const cx = x + cs / 2;
    const cy = y + cs / 2;
    const radius = cs * 0.32;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.player;
    ctx.fill();
    ctx.strokeStyle = COLORS.playerEdge;
    ctx.lineWidth = 3;
    ctx.stroke();
    // 朝向小三角（朝上）
    ctx.fillStyle = '#0d2c47';
    ctx.beginPath();
    ctx.moveTo(cx, cy - radius * 0.55);
    ctx.lineTo(cx - radius * 0.4, cy + radius * 0.1);
    ctx.lineTo(cx + radius * 0.4, cy + radius * 0.1);
    ctx.closePath();
    ctx.fill();
  }

  /** 当前用于绘制的状态：回放时取回放帧，否则取会话实时状态 */
  private displayState(): GameState {
    if (this.replayAnim) {
      const frame = this.replayAnim.frames[Math.min(this.replayAnim.index, this.replayAnim.frames.length - 1)];
      return frame.state;
    }
    return this.session.state;
  }

  /** 动画期间的实体插值位置；无动画时返回空表，调用方回退到逻辑坐标 */
  private displayPositions(): Map<string, { x: number; y: number }> {
    const out = new Map<string, { x: number; y: number }>();
    if (this.turnAnim) {
      const anim = this.turnAnim;
      // 已完成移动的实体直接放在停留格
      for (const a of anim.actors.values()) {
        out.set(a.id, { x: a.toX, y: a.toY });
      }
      // 当前正在进行的单格移动，对该实体做 from->to 插值
      const step = anim.moves[anim.index];
      if (step && step.kind === 'move') {
        const t = Math.min(1, anim.progress);
        out.set(step.actorId, {
          x: step.from.x + (step.to.x - step.from.x) * t,
          y: step.from.y + (step.to.y - step.from.y) * t,
        });
      }
    } else if (this.replayAnim) {
      const anim = this.replayAnim;
      const cur = anim.frames[Math.min(anim.index, anim.frames.length - 1)].state;
      const prev = anim.frames[Math.max(0, anim.index - 1)].state;
      const t = Math.min(1, anim.progress);
      out.set(cur.player.id, {
        x: prev.player.x + (cur.player.x - prev.player.x) * t,
        y: prev.player.y + (cur.player.y - prev.player.y) * t,
      });
      for (const box of cur.boxes) {
        const pb = prev.boxes.find((b) => b.id === box.id);
        if (pb) {
          out.set(box.id, {
            x: pb.x + (box.x - pb.x) * t,
            y: pb.y + (box.y - pb.y) * t,
          });
        }
      }
    }
    return out;
  }

  private roundRect(x: number, y: number, w: number, h: number, r: number): void {
    const { ctx } = this;
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  // ---------- HUD ----------

  private syncHud(): void {
    document.getElementById('level-name')!.textContent = this.level.def.name;
    document.getElementById('level-hint')!.textContent = this.level.def.hint ?? '';
    document.getElementById('turn-count')!.textContent = String(this.session.state.turnCount);
    document.getElementById('level-index')!.textContent =
      `${this.levelIndex + 1}/${LEVELS.length}`;
    const pill = document.getElementById('status-pill')!;
    const label: Record<Mode, string> = {
      idle: '就绪',
      busy: '滑行中…',
      replay: '回放中…',
      won: '已停靠',
    };
    pill.textContent = label[this.mode];
    pill.dataset.state = this.mode;
    document.getElementById('win-banner')!.classList.toggle('hidden', this.mode !== 'won');
    const controlsDisabled = this.busy;
    document.getElementById('btn-undo')!.toggleAttribute('disabled', controlsDisabled || !this.session.canUndo);
    document.getElementById('btn-restart')!.toggleAttribute('disabled', controlsDisabled);
    document.getElementById('btn-replay')!.toggleAttribute(
      'disabled',
      controlsDisabled || this.session.turnRecords.length === 0,
    );
    document.querySelectorAll<HTMLButtonElement>('[data-dir]').forEach((b) =>
      b.toggleAttribute('disabled', controlsDisabled),
    );
  }
}

const canvas = document.getElementById('board') as HTMLCanvasElement | null;
if (!canvas) throw new Error('缺少 #board 画布');
new BoardUI(canvas).start();

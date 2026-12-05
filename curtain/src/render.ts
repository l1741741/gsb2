import type { ClothSpec, Obstacle, Vec2 } from './types.ts';
import type { ReplayState } from './replay.ts';

export interface RenderOptions {
  /** 视口世界坐标偏移。 */
  offset?: Vec2;
  /** 世界坐标到画布像素的缩放。 */
  scale?: number;
  /**
   * 受力明显阈值：拉伸比达到自身断裂阈值的该比例即高亮。
   * 0.85 表示「用到断裂阈值 85% 的拉伸」开始高亮。
   */
  stressFraction?: number;
}

interface Palette {
  background: string;
  grid: string;
  link: string;
  linkForce: string;
  broken: string;
  node: string;
  pin: string;
  releasedPin: string;
  hanger: string;
  track: string;
  rect: string;
  circle: string;
  wind: string;
  failure: string;
}

const PALETTE: Palette = {
  background: '#132638',
  grid: '#1d3a50',
  link: '#8fb6c9',
  linkForce: '#ffb454',
  broken: '#5c6f7c',
  node: '#d8e4e7',
  pin: '#7ee0c0',
  releasedPin: '#e08a7e',
  hanger: '#edc783',
  track: '#4d6a7c',
  rect: '#2c5363',
  circle: '#356071',
  wind: '#9fd8ef',
  failure: '#ff6b5e',
};

/**
 * 门帘调试渲染器：每帧画出结点、连接（受力明显的高亮）、障碍、
 * 挂架与轨道、风向以及稳定性失败提示。只依赖 Canvas 2D，无第三方资源。
 */
export class ClothDebugRenderer {
  private readonly context: CanvasRenderingContext2D;
  private readonly width: number;
  private readonly height: number;

  constructor(context: CanvasRenderingContext2D, width: number, height: number) {
    this.context = context;
    this.width = width;
    this.height = height;
  }

  render(spec: ClothSpec, state: ReplayState, options: RenderOptions = {}): void {
    const offset = options.offset ?? { x: 0, y: 0 };
    const scale = options.scale ?? 1;
    const stressFraction = options.stressFraction ?? 0.85;
    const ctx = this.context;
    const toScreen = (point: Vec2): Vec2 => ({
      x: (point.x + offset.x) * scale,
      y: (point.y + offset.y) * scale,
    });

    ctx.save();
    ctx.fillStyle = PALETTE.background;
    ctx.fillRect(0, 0, this.width, this.height);
    this.drawGrid(toScreen);

    for (const obstacle of spec.obstacles) this.drawObstacle(obstacle, toScreen, scale);
    this.drawHangerTracks(spec, toScreen, scale);
    this.drawLinks(spec, state, toScreen, scale, stressFraction);
    this.drawNodes(spec, state, toScreen, scale);
    this.drawHangers(spec, state, toScreen, scale);
    this.drawWind(spec, state, toScreen);
    if (state.failure) this.drawFailureBanner(state.failure);
    ctx.restore();
  }

  private drawGrid(toScreen: (point: Vec2) => Vec2): void {
    const ctx = this.context;
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1;
    const gap = 40;
    ctx.beginPath();
    for (let x = 0; x < this.width; x += gap) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.height);
    }
    for (let y = 0; y < this.height; y += gap) {
      ctx.moveTo(0, y);
      ctx.lineTo(this.width, y);
    }
    ctx.stroke();
    void toScreen;
  }

  private drawObstacle(obstacle: Obstacle, toScreen: (point: Vec2) => Vec2, scale: number): void {
    const ctx = this.context;
    ctx.fillStyle = PALETTE.rect;
    ctx.strokeStyle = '#6f94a6';
    ctx.lineWidth = 1.5;
    if (obstacle.kind === 'rect') {
      const topLeft = toScreen({ x: obstacle.x, y: obstacle.y });
      ctx.fillRect(topLeft.x, topLeft.y, obstacle.width * scale, obstacle.height * scale);
      ctx.strokeRect(topLeft.x, topLeft.y, obstacle.width * scale, obstacle.height * scale);
      ctx.fillStyle = '#9fc2d2';
      ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(obstacle.id, topLeft.x + 6, topLeft.y + 16);
    } else {
      const center = toScreen({ x: obstacle.x, y: obstacle.y });
      ctx.fillStyle = PALETTE.circle;
      ctx.beginPath();
      ctx.arc(center.x, center.y, obstacle.radius * scale, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#9fc2d2';
      ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(obstacle.id, center.x - 14, center.y + 4);
    }
  }

  private drawHangerTracks(spec: ClothSpec, toScreen: (point: Vec2) => Vec2, scale: number): void {
    const ctx = this.context;
    ctx.strokeStyle = PALETTE.track;
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    for (const hanger of spec.hangers) {
      ctx.beginPath();
      hanger.keyframes.forEach((frame, index) => {
        const point = toScreen(frame.pos);
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      ctx.stroke();
    }
    ctx.setLineDash([]);
    void scale;
  }

  private drawLinks(
    spec: ClothSpec,
    state: ReplayState,
    toScreen: (point: Vec2) => Vec2,
    scale: number,
    stressFraction: number,
  ): void {
    const ctx = this.context;
    const intact = new Set(state.intactLinks);
    for (const link of spec.links) {
      const a = toScreen(state.positions[link.a]!);
      const b = toScreen(state.positions[link.b]!);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      if (!intact.has(link.id)) {
        ctx.strokeStyle = PALETTE.broken;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
      } else {
        const stretch = state.linkStretches[link.id] ?? 1;
        // 相对各自断裂阈值的占用比例，跨不同 stretchLimit 的连接也能统一比较。
        const load = stretch / link.stretchLimit;
        const stressed = load >= stressFraction;
        ctx.strokeStyle = stressed ? PALETTE.linkForce : PALETTE.link;
        ctx.lineWidth = stressed ? 2.6 : 1.4;
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    void scale;
  }

  private drawNodes(
    spec: ClothSpec,
    state: ReplayState,
    toScreen: (point: Vec2) => Vec2,
    scale: number,
  ): void {
    const ctx = this.context;
    const released = new Set(state.releasedPins);
    const pinnedNodeIds = new Set(spec.pins.map((pin) => pin.nodeId));
    const radius = Math.max(2.2, spec.solver.nodeRadius * scale);
    for (let nodeId = 0; nodeId < state.positions.length; nodeId += 1) {
      const point = toScreen(state.positions[nodeId]!);
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      if (pinnedNodeIds.has(nodeId)) {
        ctx.fillStyle = released.has(nodeId) ? PALETTE.releasedPin : PALETTE.pin;
      } else {
        ctx.fillStyle = PALETTE.node;
      }
      ctx.fill();
    }
  }

  private drawHangers(
    spec: ClothSpec,
    state: ReplayState,
    toScreen: (point: Vec2) => Vec2,
    scale: number,
  ): void {
    const ctx = this.context;
    for (const hanger of spec.hangers) {
      const pos = state.hangerPositions[hanger.id];
      if (!pos) continue;
      const point = toScreen(pos);
      ctx.fillStyle = PALETTE.hanger;
      ctx.fillRect(point.x - 7, point.y - 7, 14, 14);
      ctx.strokeStyle = '#f5e2b8';
      ctx.lineWidth = 1;
      ctx.strokeRect(point.x - 7, point.y - 7, 14, 14);
      ctx.fillStyle = '#f5e2b8';
      ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(hanger.id, point.x + 10, point.y + 4);
    }
    void scale;
  }

  private drawWind(spec: ClothSpec, state: ReplayState, toScreen: (point: Vec2) => Vec2): void {
    const active = spec.wind.find((period) => state.time >= period.start && state.time < period.end);
    if (!active) return;
    const ctx = this.context;
    ctx.strokeStyle = PALETTE.wind;
    ctx.lineWidth = 1.2;
    const origin = toScreen({ x: 24, y: 30 });
    const strength = Math.max(0.4, Math.min(2.2, Math.abs(active.base.x) / 80));
    for (let index = 0; index < 3; index += 1) {
      const y = origin.y + index * 12;
      ctx.beginPath();
      ctx.moveTo(origin.x, y);
      ctx.lineTo(origin.x + 26 * strength, y);
      ctx.moveTo(origin.x + 26 * strength, y);
      ctx.lineTo(origin.x + 20 * strength, y - 4);
      ctx.moveTo(origin.x + 26 * strength, y);
      ctx.lineTo(origin.x + 20 * strength, y + 4);
      ctx.stroke();
    }
    ctx.fillStyle = PALETTE.wind;
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText('wind', origin.x + 62, origin.y + 4);
  }

  private drawFailureBanner(failure: ReplayState['failure']): void {
    if (!failure) return;
    const ctx = this.context;
    const text = `求解失败 t=${failure.time.toFixed(3)}s 障碍=${failure.obstacleId ?? '-'} 原因=${failure.reason}`;
    ctx.fillStyle = 'rgba(20, 12, 12, 0.82)';
    ctx.fillRect(0, this.height - 42, this.width, 42);
    ctx.fillStyle = PALETTE.failure;
    ctx.font = 'bold 14px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(text, 16, this.height - 16);
  }
}

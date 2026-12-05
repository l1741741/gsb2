import { SCENARIOS } from '../src/scenarios.ts';
import { ReplayPlayer, type ReplayScript } from '../src/replay.ts';
import { ClothDebugRenderer } from '../src/render.ts';
import type { InputEvent } from '../src/events.ts';

const CANVAS_WIDTH = 720;
const CANVAS_HEIGHT = 460;

interface PlaybackRate {
  label: string;
  /** 每次 rAF 逻辑推进的秒数倍数；1 为实时。 */
  multiplier: number;
}

const RATES: PlaybackRate[] = [
  { label: '0.25×', multiplier: 0.25 },
  { label: '0.5×', multiplier: 0.5 },
  { label: '1× 实时', multiplier: 1 },
  { label: '2×', multiplier: 2 },
];

class PreviewApp {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: ClothDebugRenderer;
  private player!: ReplayPlayer;
  private scenarioIndex = 0;
  private playing = false;
  private rate: PlaybackRate = RATES[2]!;
  private lastFrameWallTime = 0;
  /** 卡顿模拟：下一次推进一次性补进的秒数；0 表示正常实时。 */
  private stallSeconds = 0;
  private rafHandle = 0;

  constructor() {
    this.canvas = document.querySelector('#scene') as HTMLCanvasElement;
    this.canvas.width = CANVAS_WIDTH;
    this.canvas.height = CANVAS_HEIGHT;
    const context = this.canvas.getContext('2d');
    if (!context) throw new Error('无法创建 Canvas 2D 上下文');
    this.renderer = new ClothDebugRenderer(context, CANVAS_WIDTH, CANVAS_HEIGHT);
    this.bindControls();
    this.loadScenario(0);
    this.renderFrame();
  }

  private bindControls(): void {
    const scenarioSelect = document.querySelector('#scenario') as HTMLSelectElement;
    SCENARIOS.forEach((scenario, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = scenario.label;
      scenarioSelect.append(option);
    });
    scenarioSelect.addEventListener('change', () => this.loadScenario(Number(scenarioSelect.value)));

    document.querySelector('#play')!.addEventListener('click', () => this.togglePlay());
    document.querySelector('#step')!.addEventListener('click', () => {
      this.pause();
      this.player.stepOnce();
      this.renderFrame();
    });
    document.querySelector('#restart')!.addEventListener('click', () => {
      this.pause();
      this.player.seek(0);
      this.renderFrame();
    });

    const seek = document.querySelector('#seek') as HTMLInputElement;
    seek.addEventListener('input', () => {
      this.pause();
      const ratio = Number(seek.value) / 1000;
      this.player.seek(ratio * this.player.script.duration);
      this.renderFrame();
    });

    const rateSelect = document.querySelector('#rate') as HTMLSelectElement;
    RATES.forEach((optionRate, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = optionRate.label;
      rateSelect.append(option);
    });
    rateSelect.value = '2';
    rateSelect.addEventListener('change', () => {
      this.rate = RATES[Number(rateSelect.value)]!;
    });

    document.querySelector('#stall')!.addEventListener('click', () => {
      // 模拟一次 0.4s 卡顿：下一个动画帧一次性补进，结果应与实时播放一致。
      this.stallSeconds = 0.4;
      if (!this.playing) this.togglePlay();
    });

    document.querySelector('#move-hanger')!.addEventListener('click', () => {
      const hangerId = this.player.spec.hangers[0]!.id;
      const current = this.player.state().hangerPositions[hangerId]!;
      const event: InputEvent = {
        type: 'moveHanger',
        time: 0,
        hangerId,
        pos: { x: current.x + 26, y: current.y - 6 },
      };
      this.player.recordInput(event);
      this.renderFrame();
    });

    document.querySelector('#release-pin')!.addEventListener('click', () => {
      const nodeId = this.player.spec.pins[this.player.spec.pins.length - 1]!.nodeId;
      const event: InputEvent = { type: 'releasePin', time: 0, nodeId };
      this.player.recordInput(event);
      this.renderFrame();
    });

    document.querySelector('#export')!.addEventListener('click', () => this.exportScript());
  }

  private loadScenario(index: number): void {
    this.scenarioIndex = index;
    const built = SCENARIOS[index]!.build();
    const script: ReplayScript = {
      duration: built.script.duration,
      events: built.script.events.map((event) => ({ ...event })),
    };
    this.player = new ReplayPlayer(built.spec, script);
    this.pause();
    const seek = document.querySelector('#seek') as HTMLInputElement;
    seek.value = '0';
    this.renderFrame();
  }

  private togglePlay(): void {
    if (this.playing) {
      this.pause();
      return;
    }
    this.playing = true;
    (document.querySelector('#play') as HTMLButtonElement).textContent = '暂停';
    this.lastFrameWallTime = performance.now();
    this.rafHandle = requestAnimationFrame((now) => this.frame(now));
  }

  private pause(): void {
    this.playing = false;
    (document.querySelector('#play') as HTMLButtonElement).textContent = '播放';
    if (this.rafHandle) cancelAnimationFrame(this.rafHandle);
    this.rafHandle = 0;
  }

  private frame(now: number): void {
    if (!this.playing) return;
    const wallDelta = Math.min((now - this.lastFrameWallTime) / 1000, 0.1);
    this.lastFrameWallTime = now;
    let advanceSeconds: number;
    if (this.stallSeconds > 0) {
      // 卡顿时钟停滞期间物理时间不前进；恢复后一次性补进相同时长。
      advanceSeconds = this.stallSeconds;
      this.stallSeconds = 0;
    } else {
      advanceSeconds = wallDelta * this.rate.multiplier;
    }
    const target = Math.min(this.player.time + advanceSeconds, this.player.script.duration);
    this.player.advance(target);
    this.renderFrame();
    if (this.player.hasFailed || target >= this.player.script.duration) {
      this.pause();
      return;
    }
    this.rafHandle = requestAnimationFrame((next) => this.frame(next));
  }

  private renderFrame(): void {
    const state = this.player.state();
    this.renderer.render(this.player.spec, state, { scale: 1.4 });
    const seek = document.querySelector('#seek') as HTMLInputElement;
    seek.value = String(Math.round((state.time / this.player.script.duration) * 1000));
    const info = document.querySelector('#info') as HTMLElement;
    const breaks = state.events
      .map((event) => `${event.linkId}@${event.time.toFixed(3)}s`)
      .join('，') || '无';
    info.textContent =
      `时刻 ${state.time.toFixed(3)}s · 固定步 ${state.step} · ` +
      `断裂 ${state.brokenLinks.length}/${this.player.spec.links.length}（${breaks}） · ` +
      `松开挂点 ${state.releasedPins.length}`;
    const eventLog = document.querySelector('#event-log') as HTMLElement;
    eventLog.innerHTML = state.events
      .map((event) => `<li>断裂 ${event.linkId}，t=${event.time.toFixed(4)}s，step=${event.step}，拉伸=${event.stretch.toFixed(3)}</li>`)
      .join('');
  }

  private exportScript(): void {
    const payload = {
      scenario: SCENARIOS[this.scenarioIndex]!.id,
      duration: this.player.script.duration,
      events: this.player.script.events,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `curtain-replay-${payload.scenario}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }
}

new PreviewApp();

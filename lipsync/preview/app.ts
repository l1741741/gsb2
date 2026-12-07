import type { FrameSample, LipTrack, PoseBlend, Shot } from '../src/types.js';
import { sampleBlend, sampleWeights } from '../src/weights.js';
import { sampleShotBlend, sampleShotWeights, shotToSourceMs } from '../src/shot.js';
import { frameCountFor, sampleFrames, type FrameOwner } from '../src/frames.js';
import { drawFace, drawWeightBars, DEFAULT_PALETTE } from '../src/face.js';
import { clamp, frameToMs } from '../src/time.js';

interface PreviewBundle {
  track: LipTrack;
  shots: Shot[];
  frameRates: number[];
}

interface TimelineScope {
  owner: FrameOwner;
  label: string;
  shot: Shot | null;
}

async function loadBundle(): Promise<PreviewBundle> {
  const [trackRes, shotsRes, inputRes] = await Promise.all([
    fetch('../data/track.json'),
    fetch('../data/shots.json'),
    fetch('../data/input.json'),
  ]);
  const track = (await trackRes.json()) as LipTrack;
  const shotRows = (await shotsRes.json()) as Array<{
    id: string;
    sourceStartMs: number;
    sourceEndMs: number;
    newStartMs: number;
    durationMs: number;
    head: PoseBlend;
    tail: PoseBlend;
  }>;
  const input = (await inputRes.json()) as { frameRates: number[] };
  // 镜头对象只需要时间映射所需字段；head/tail 已在数据里。
  const shots: Shot[] = shotRows.map((row) => ({
    id: row.id,
    track,
    sourceStartMs: row.sourceStartMs,
    sourceEndMs: row.sourceEndMs,
    newStartMs: row.newStartMs,
    durationMs: row.durationMs,
    head: row.head,
    tail: row.tail,
  }));
  return { track, shots, frameRates: input.frameRates };
}

class PreviewApp {
  private readonly bundle: PreviewBundle;
  private fps: number;
  private scope: TimelineScope;
  private frameIndex = 0;
  private totalFrames = 0;
  private playing = false;
  private playTimer: number | null = null;
  private cachedFrames: FrameSample[] = [];

  private readonly faceCanvas = document.querySelector<HTMLCanvasElement>('#face')!;
  private readonly timelineCanvas = document.querySelector<HTMLCanvasElement>('#timeline')!;
  private readonly info = document.querySelector<HTMLElement>('#info')!;
  private readonly diffBox = document.querySelector<HTMLElement>('#diff')!;
  private readonly reportBox = document.querySelector<HTMLElement>('#report')!;

  constructor(bundle: PreviewBundle, initialFps: number) {
    this.bundle = bundle;
    this.fps = initialFps;
    const trackOwner: FrameOwner = {
      kind: 'track',
      id: bundle.track.characterId,
      originMs: 0,
      durationMs: bundle.track.durationMs,
      toSourceMs: (t) => t,
      weightsAt: (t) => sampleWeights(bundle.track, t),
      blendAt: (t) => sampleBlend(bundle.track, t),
      visemeKeys: bundle.track.visemeKeys,
    };
    this.scope = { owner: trackOwner, label: '完整源轨', shot: null };
    this.bindControls();
    this.resample();
  }

  private bindControls(): void {
    const fpsSelect = document.querySelector<HTMLSelectElement>('#fps-select')!;
    for (const fps of this.bundle.frameRates) {
      const option = document.createElement('option');
      option.value = String(fps);
      option.textContent = `${fps} fps`;
      if (fps === this.fps) option.selected = true;
      fpsSelect.append(option);
    }
    fpsSelect.addEventListener('change', () => {
      this.fps = Number(fpsSelect.value);
      this.frameIndex = 0;
      this.resample();
    });

    const scopeSelect = document.querySelector<HTMLSelectElement>('#scope-select')!;
    const trackOption = document.createElement('option');
    trackOption.value = 'track';
    trackOption.textContent = '完整源轨';
    scopeSelect.append(trackOption);
    for (const shot of this.bundle.shots) {
      const option = document.createElement('option');
      option.value = shot.id;
      option.textContent = `镜头 ${shot.id}（源 ${shot.sourceStartMs}–${shot.sourceEndMs}ms）`;
      scopeSelect.append(option);
    }
    scopeSelect.addEventListener('change', () => {
      this.frameIndex = 0;
      if (scopeSelect.value === 'track') {
        this.scope = {
          owner: this.trackOwner(),
          label: '完整源轨',
          shot: null,
        };
      } else {
        const shot = this.bundle.shots.find((s) => s.id === scopeSelect.value)!;
        this.scope = { owner: this.shotOwner(shot), label: `镜头 ${shot.id}`, shot };
      }
      this.resample();
    });

    document.querySelector('#prev-frame')!.addEventListener('click', () => this.stepFrame(-1));
    document.querySelector('#next-frame')!.addEventListener('click', () => this.stepFrame(1));
    document.querySelector('#first-frame')!.addEventListener('click', () => this.gotoFrame(0));
    document.querySelector('#last-frame')!.addEventListener('click', () =>
      this.gotoFrame(this.totalFrames - 1),
    );
    document.querySelector('#play')!.addEventListener('click', () => this.togglePlay());

    const jump = document.querySelector<HTMLInputElement>('#jump-ms')!;
    jump.addEventListener('change', () => {
      const ms = Number(jump.value);
      if (Number.isFinite(ms)) this.gotoLocalMs(ms);
    });

    window.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') this.stepFrame(-1);
      if (event.key === 'ArrowRight') this.stepFrame(1);
      if (event.key === ' ') {
        event.preventDefault();
        this.togglePlay();
      }
    });

    this.renderReport();
  }

  private trackOwner(): FrameOwner {
    const track = this.bundle.track;
    return {
      kind: 'track',
      id: track.characterId,
      originMs: 0,
      durationMs: track.durationMs,
      toSourceMs: (t) => t,
      weightsAt: (t) => sampleWeights(track, t),
      blendAt: (t) => sampleBlend(track, t),
      visemeKeys: track.visemeKeys,
    };
  }

  private shotOwner(shot: Shot): FrameOwner {
    return {
      kind: 'shot',
      id: shot.id,
      originMs: shot.newStartMs,
      durationMs: shot.durationMs,
      toSourceMs: (t) => shotToSourceMs(shot, t),
      weightsAt: (t) => sampleShotWeights(shot, t),
      blendAt: (t) => sampleShotBlend(shot, t),
      visemeKeys: shot.track.visemeKeys,
    };
  }

  /** 与导出完全相同的采样调用：sampleFrames(owner, fps)。 */
  private resample(): void {
    this.cachedFrames = sampleFrames(this.scope.owner, this.fps);
    this.totalFrames = this.cachedFrames.length;
    this.frameIndex = clamp(this.frameIndex, 0, this.totalFrames - 1);
    this.render();
  }

  private stepFrame(delta: number): void {
    this.pause();
    this.gotoFrame(this.frameIndex + delta);
  }

  private gotoFrame(index: number): void {
    this.frameIndex = clamp(index, 0, this.totalFrames - 1);
    this.render();
  }

  private gotoLocalMs(ms: number): void {
    const frame = clamp(
      Math.floor(((ms - this.scope.owner.originMs) * this.fps) / 1000),
      0,
      this.totalFrames - 1,
    );
    this.gotoFrame(frame);
  }

  private togglePlay(): void {
    if (this.playing) {
      this.pause();
      return;
    }
    this.playing = true;
    const intervalMs = 1000 / this.fps;
    this.playTimer = window.setInterval(() => {
      if (this.frameIndex >= this.totalFrames - 1) {
        this.pause();
        return;
      }
      this.gotoFrame(this.frameIndex + 1);
    }, intervalMs);
  }

  private pause(): void {
    this.playing = false;
    if (this.playTimer !== null) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
  }

  private currentSample(): FrameSample {
    return this.cachedFrames[this.frameIndex]!;
  }

  private render(): void {
    const sample = this.currentSample();
    const blend = this.scope.owner.blendAt(sample.localMs);
    this.drawFace(blend);
    this.drawTimeline(sample);
    this.renderInfo(sample, blend);
    this.renderDiff(sample);
  }

  private drawFace(blend: PoseBlend): void {
    const ctx = this.faceCanvas.getContext('2d')!;
    drawFace(
      ctx,
      blend,
      { centerX: 150, centerY: 150, faceRadius: 110 },
      DEFAULT_PALETTE,
    );
    drawWeightBars(ctx, this.bundle.track.visemeKeys, blend.weights, 290, 40, 220, 24);
  }

  private drawTimeline(sample: FrameSample): void {
    const canvas = this.timelineCanvas;
    const ctx = canvas.getContext('2d')!;
    const w = canvas.width;
    const h = canvas.height;
    const track = this.bundle.track;
    const owner = this.scope.owner;
    const origin = owner.originMs;
    const span = owner.durationMs;
    const xOf = (localMs: number): number =>
      24 + ((localMs - origin) / span) * (w - 48);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#fafafa';
    ctx.fillRect(0, 0, w, h);

    // 轨道上落在本时间轴范围内的音节段
    for (const seg of track.segments) {
      const localStart = this.sourceToLocal(seg.startMs);
      const localEnd = this.sourceToLocal(seg.endMs);
      const x1 = xOf(Math.max(localStart, origin));
      const x2 = xOf(Math.min(localEnd, origin + span));
      if (x2 <= x1) continue;
      const pose = track.poseTable.poses[seg.viseme];
      ctx.fillStyle = pose?.closed ? '#e74c3c' : '#7fb3d5';
      ctx.globalAlpha = seg.accent ? 1 : 0.75;
      ctx.fillRect(x1, 26, Math.max(2, x2 - x1), 18);
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#333';
      ctx.font = '10px sans-serif';
      ctx.fillText(seg.id, x1 + 2, 22);
    }

    // 合唇窗
    for (const win of track.closureWindows) {
      const localStart = this.sourceToLocal(win.startMs);
      const localEnd = this.sourceToLocal(win.endMs);
      const x1 = xOf(Math.max(localStart, origin));
      const x2 = xOf(Math.min(localEnd, origin + span));
      if (x2 <= x1) continue;
      ctx.strokeStyle = '#c0392b';
      ctx.lineWidth = 2;
      ctx.strokeRect(x1, 50, Math.max(2, x2 - x1), 14);
    }

    // 当前帧游标
    const cursorX = xOf(sample.localMs);
    ctx.strokeStyle = '#222';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cursorX, 12);
    ctx.lineTo(cursorX, h - 18);
    ctx.stroke();

    // 时间刻度
    ctx.fillStyle = '#555';
    ctx.font = '11px sans-serif';
    const tickCount = 6;
    for (let i = 0; i <= tickCount; i++) {
      const localMs = origin + (span * i) / tickCount;
      const x = xOf(localMs);
      const sourceMs = owner.toSourceMs(localMs);
      ctx.fillText(`${Math.round(localMs)}/${Math.round(sourceMs)}`, x - 18, h - 4);
    }
  }

  private sourceToLocal(sourceMs: number): number {
    const shot = this.scope.shot;
    if (!shot) return sourceMs;
    return shot.newStartMs + (sourceMs - shot.sourceStartMs);
  }

  private renderInfo(sample: FrameSample, blend: PoseBlend): void {
    const shot = this.scope.shot;
    const expected = frameToMs(sample.frame, this.fps) + this.scope.owner.originMs;
    this.info.innerHTML = `
      <dl>
        <dt>时间轴</dt><dd>${this.scope.label}</dd>
        <dt>帧率</dt><dd>${this.fps} fps（共 ${this.totalFrames} 帧）</dd>
        <dt>帧号</dt><dd>${sample.frame} / ${this.totalFrames - 1}</dd>
        <dt>本地时间</dt><dd>${sample.localMs.toFixed(3)} ms（规则：originMs ${this.scope.owner.originMs} + 帧号×1000/${this.fps} = ${expected.toFixed(3)}）</dd>
        <dt>源轨道时间</dt><dd>${sample.sourceMs.toFixed(3)} ms${shot ? `（映射：${shot.sourceStartMs} + (本地 − ${shot.newStartMs})）` : ''}</dd>
        <dt>主导口型</dt><dd>${blend.dominantViseme}</dd>
        <dt>开口度/圆唇/展唇</dt><dd>${blend.openness.toFixed(3)} / ${blend.rounded.toFixed(3)} / ${blend.width.toFixed(3)}</dd>
        <dt>闭唇锁</dt><dd>${blend.closureLocked ? '是（强制全闭）' : '否'}</dd>
      </dl>`;
  }

  /** 同一源时间点核对源轨道与片段权重：逐 viseme 比较，差值应为 0。 */
  private renderDiff(sample: FrameSample): void {
    const trackWeights = sampleWeights(this.bundle.track, sample.sourceMs);
    const rows = this.bundle.track.visemeKeys.map((key) => {
      const a = trackWeights[key] ?? 0;
      const b = sample.weights[key] ?? 0;
      const delta = b - a;
      return `<tr class="${Math.abs(delta) < 1e-12 ? 'ok' : 'bad'}">
        <td>${key}</td><td>${a.toFixed(6)}</td><td>${b.toFixed(6)}</td>
        <td>${delta.toExponential(1)}</td></tr>`;
    });
    this.diffBox.innerHTML = `
      <h3>同源时间核对（源 ${sample.sourceMs.toFixed(3)} ms）</h3>
      <table><thead><tr><th>口型</th><th>源轨权重</th><th>当前时间轴权重</th><th>差值</th></tr></thead>
      <tbody>${rows.join('')}</tbody></table>`;
  }

  private renderReport(): void {
    const track = this.bundle.track;
    const missing = track.segments
      .filter((s) => s.neutralFallback)
      .map((s) => `<li>${s.id}（${s.rawViseme === null ? '缺标签' : `未知标签 ${s.rawViseme}`}，${s.startMs}–${s.endMs}ms）→ ${track.poseTable.neutral}</li>`)
      .join('');
    this.reportBox.innerHTML = `
      <p>角色 ${track.characterId}；过渡 ${track.options.transitionMs}ms；最短合唇 ${track.options.minClosureMs}ms；
      合唇窗 ${track.closureWindows.length} 个。</p>
      <ul>${missing || '<li>无回退片段</li>'}</ul>`;
  }
}

const params = new URLSearchParams(window.location.search);
const initialFps = Number(params.get('fps') ?? '24');
const bundle = await loadBundle();
const fps = bundle.frameRates.includes(initialFps) ? initialFps : bundle.frameRates[0]!;
new PreviewApp(bundle, fps);
document.querySelector<HTMLElement>('#fps-title')!.textContent = `${fps} fps 预览`;

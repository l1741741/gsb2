/**
 * visualizer.ts —— 浏览器端可视化（Canvas 2D，无第三方依赖）。
 *
 * 画面元素严格保持最简：
 *   - 两枚角色标记（P0 蓝圆 / P1 橙圆），闪避中画虚线无敌环；
 *   - 每个角色三条状态条：体力、蓄力、闪避剩余；
 *   - 顶部步号游标与回滚定位标记；
 *   - 侧栏并排显示同一步的“预测状态 vs 修正状态”。
 *
 * 数据来自 CLI --out 导出的 trace JSON，本文件不参与模拟，只做绘制。
 */
import {
  ARENA,
  COLLISION_DISTANCE,
  PLAYER_RADIUS,
  STAMINA_MAX,
  CHARGE_MAX,
  DODGE_DURATION,
  type GameState,
  type PlayerState,
} from '../src/core.ts';
import type { RunTrace, FrameRecord, RollbackRecord } from '../src/rollback.ts';

const COLORS = ['#3b82f6', '#f59e0b'];
const PRED_TINT = 'rgba(239, 68, 68, 0.55)';
const CORRECT_TINT = 'rgba(34, 197, 94, 0.55)';

export interface VisualizerHandle {
  destroy(): void;
  setStep(step: number): void;
  getStep(): number;
}

export function mountVisualizer(
  canvas: HTMLCanvasElement,
  trace: RunTrace,
  onChange: (step: number) => void,
): VisualizerHandle {
  const maybeCtx = canvas.getContext('2d');
  if (maybeCtx === null) throw new Error('无法取得 Canvas 2D 上下文');
  // 显式非空别名，保证嵌套绘制函数闭包内类型收窄不丢失。
  const ctx: CanvasRenderingContext2D = maybeCtx;

  let currentStep = 1;
  const maxStep = trace.totalSteps;

  const framesByStep = new Map<number, FrameRecord[]>();
  for (const f of trace.frames) {
    const list = framesByStep.get(f.step) ?? [];
    list.push(f);
    framesByStep.set(f.step, list);
  }

  const rollbackAt = new Map<number, RollbackRecord>();
  for (const rb of trace.rollbacks) rollbackAt.set(rb.correctedStep, rb);

  function arenaScale(): { sx: number; sy: number; ox: number; oy: number } {
    const pad = 40;
    const w = canvas.width - pad * 2;
    const h = canvas.height - pad * 2;
    return {
      sx: w / (ARENA.maxX - ARENA.minX),
      sy: h / (ARENA.maxY - ARENA.minY),
      ox: pad,
      oy: pad,
    };
  }

  function drawPlayer(p: PlayerState, ghost: GameState | null, isGhost: boolean): void {
    const c = ctx;
    const pos = (x: number, y: number) => {
      const { sx, sy, ox, oy } = arenaScale();
      return { x: ox + x * sx, y: oy + y * sy };
    };
    const screen = pos(p.x, p.y);
    const radius = PLAYER_RADIUS * arenaScale().sx * 0.9;

    if (isGhost && ghost !== null) {
      // 预测残影：半透明红圈，位置取自被否决的预测帧。
      const gp = ghost.players[p.id];
      const gpos = pos(gp.x, gp.y);
      c.globalAlpha = 0.45;
      c.fillStyle = PRED_TINT;
      c.beginPath();
      c.arc(gpos.x, gpos.y, radius, 0, Math.PI * 2);
      c.fill();
      c.globalAlpha = 1;
      c.strokeStyle = PRED_TINT;
      c.setLineDash([4, 3]);
      c.beginPath();
      c.moveTo(gpos.x, gpos.y);
      c.lineTo(screen.x, screen.y);
      c.stroke();
      c.setLineDash([]);
    }

    c.fillStyle = COLORS[p.id];
    c.beginPath();
    c.arc(screen.x, screen.y, radius, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = '#111827';
    c.lineWidth = 2;
    c.stroke();

    if (p.dodgeRemaining > 0) {
      c.strokeStyle = CORRECT_TINT;
      c.lineWidth = 2;
      c.setLineDash([5, 4]);
      c.beginPath();
      c.arc(screen.x, screen.y, radius + 6, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([]);
    }

    c.fillStyle = '#111827';
    c.font = 'bold 13px sans-serif';
    c.textAlign = 'center';
    c.fillText(`P${p.id}`, screen.x, screen.y - radius - 8);

    drawStatusBars(p, screen.x, screen.y + radius + 8);
  }

  function drawStatusBars(p: PlayerState, cx: number, top: number): void {
    const c = ctx;
    const width = 110;
    const barH = 8;
    const rows: { label: string; ratio: number; color: string }[] = [
      { label: '体力', ratio: p.stamina / STAMINA_MAX, color: '#22c55e' },
      { label: '蓄力', ratio: p.charge / CHARGE_MAX, color: '#a855f7' },
      { label: '闪避', ratio: p.dodgeRemaining / DODGE_DURATION, color: '#06b6d4' },
    ];
    c.textAlign = 'right';
    c.font = '11px sans-serif';
    rows.forEach((row, i) => {
      const y = top + i * (barH + 10);
      c.fillStyle = '#e5e7eb';
      c.fillRect(cx - width / 2, y, width, barH);
      c.fillStyle = row.color;
      c.fillRect(cx - width / 2, y, width * Math.max(0, Math.min(1, row.ratio)), barH);
      c.strokeStyle = '#9ca3af';
      c.strokeRect(cx - width / 2, y, width, barH);
      c.fillStyle = '#374151';
      c.fillText(row.label, cx - width / 2 - 6, y + barH);
    });
  }

  function draw(): void {
    const c = ctx;
    c.clearRect(0, 0, canvas.width, canvas.height);

    // 场地边框。
    const { sx, sy, ox, oy } = arenaScale();
    c.strokeStyle = '#9ca3af';
    c.lineWidth = 1;
    c.strokeRect(
      ox,
      oy,
      (ARENA.maxX - ARENA.minX) * sx,
      (ARENA.maxY - ARENA.minY) * sy,
    );

    const attempts = framesByStep.get(currentStep) ?? [];
    const authoritative = attempts.find((f) => !f.superseded);
    const superseded = attempts.filter((f) => f.superseded);
    const ghostState = superseded.length > 0 ? superseded[superseded.length - 1].stateAfter : null;

    if (authoritative !== undefined) {
      // 碰撞圈提示。
      for (const p of authoritative.stateAfter.players) {
        const pos = { x: ox + p.x * sx, y: oy + p.y * sy };
        c.strokeStyle = 'rgba(107,114,128,0.35)';
        c.setLineDash([2, 4]);
        c.beginPath();
        c.arc(pos.x, pos.y, (COLLISION_DISTANCE / 2) * sx, 0, Math.PI * 2);
        c.stroke();
        c.setLineDash([]);
      }
      for (const p of authoritative.stateAfter.players) {
        drawPlayer(p, ghostState, ghostState !== null);
      }
      // 本步事件标注。
      const evText = authoritative.events
        .map((e) => (e.kind === 'collision' ? `碰撞(受伤:${e.hit.join(',') || '无'})` : `闪避开始 P${e.player}`))
        .join('  ');
      c.fillStyle = '#111827';
      c.textAlign = 'left';
      c.font = '12px sans-serif';
      c.fillText(`步 ${currentStep} 事件: ${evText || '无'}`, ox, 20);
    }

    const rb = rollbackAt.get(currentStep);
    if (rb !== undefined) {
      c.fillStyle = '#dc2626';
      c.font = 'bold 14px sans-serif';
      c.textAlign = 'right';
      c.fillText(`⚠ 回滚 #${rb.id} 定位步（在第 ${rb.detectedAtStep} 步检测到）`, canvas.width - ox, 20);
    }

    onChange(currentStep);
  }

  function setStep(step: number): void {
    currentStep = Math.max(1, Math.min(maxStep, step));
    draw();
  }

  function getStep(): number {
    return currentStep;
  }

  draw();
  return { destroy: () => undefined, setStep, getStep };
}

/** 在侧栏渲染预测 vs 修正的数值对比。 */
export function renderComparison(container: HTMLElement, trace: RunTrace, step: number): void {
  const rb = trace.rollbacks.find((r) => r.correctedStep === step);
  if (rb === undefined) {
    container.innerHTML = '<p class="muted">该步没有发生回滚，预测与权威状态一致。</p>';
    return;
  }
  const row = (label: string, pred: string, correct: string) =>
    `<tr><td>${label}</td><td class="pred">${pred}</td><td class="correct">${correct}</td></tr>`;
  const playerBlock = (id: number) => {
    const p = rb.predictedStateAfter.players[id];
    const c = rb.correctedStateAfter.players[id];
    return `
      <h4>P${id}</h4>
      <table>
        ${row('位置', `(${p.x}, ${p.y})`, `(${c.x}, ${c.y})`)}
        ${row('体力', String(p.stamina), String(c.stamina))}
        ${row('蓄力', String(p.charge), String(c.charge))}
        ${row('闪避剩余', String(p.dodgeRemaining), String(c.dodgeRemaining))}
      </table>`;
  };
  container.innerHTML = `
    <h3>回滚 #${rb.id}：第 ${rb.correctedStep} 步</h3>
    <p>预测输入 <code>${rb.predictedInput.action}/${rb.predictedInput.dir}</code>
       → 真实输入 <code>${rb.actualInput.action}/${rb.actualInput.dir}</code>，重跑 ${rb.framesReRun} 帧</p>
    <table class="cmp-head">
      <tr><th></th><th class="pred">预测状态（已否决）</th><th class="correct">修正状态（权威）</th></tr>
    </table>
    ${playerBlock(0)}
    ${playerBlock(1)}
    <p class="muted">预测 hash <code>${rb.predictedHash}</code><br>修正 hash <code>${rb.correctedHash}</code></p>
  `;
}

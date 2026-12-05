/**
 * 动作过渡校样工具 —— 浏览器 UI 控制器。
 * 所有画面都来自 MotionSession.frame(t) 这一纯求值：
 * 播放循环按真实流逝推进 state.time，拖动时间条直接写入 state.time，
 * 两者走同一个 render()，因此同一时刻的轨迹与诊断完全一致。
 */

import { parseClipText } from '../src/format.ts';
import { buildClipModel, type ClipModel } from '../src/clip.ts';
import { createScenarioConfig, MotionSession, type Diagnosis, type Frame } from '../src/session.ts';
import { buildGroundModel } from '../src/trajectory.ts';
import { drawGround, DEFAULT_GROUND_LAYERS, type GroundLayerVisibility } from '../src/drawGround.ts';
import { drawTimeline, buildTimelineInput, timelineTimeAt } from '../src/drawTimeline.ts';
import { SAMPLE_CLIPS, DEFAULT_SCENARIO_PARAMS } from '../src/scenario.ts';
import { fmt, type BlendCurve, type FootId } from '../src/math.ts';

/* ---------------- DOM 辅助 ---------------- */

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少 DOM 元素 #${id}`);
  return el;
}
function asInput(id: string): HTMLInputElement {
  return $(id) as HTMLInputElement;
}
function asSelect(id: string): HTMLSelectElement {
  return $(id) as HTMLSelectElement;
}
function asOutput(id: string): HTMLOutputElement {
  return $(id) as HTMLOutputElement;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pointText(p: { x: number; y: number }, digits = 2): string {
  return `(${fmt(p.x, digits)}, ${fmt(p.y, digits)})`;
}

/* ---------------- 状态 ---------------- */

interface UiState {
  models: Map<string, ClipModel>;
  phase: number;
  targetPhase: number;
  duration: number;
  curve: BlendCurve;
  lockFoot: FootId | 'auto';
  time: number;
  playing: boolean;
  speed: number;
  loop: boolean;
  layers: GroundLayerVisibility;
  session: MotionSession | null;
  diagnosis: Diagnosis | null;
  draggingTimeline: boolean;
}

const state: UiState = {
  models: new Map(),
  phase: DEFAULT_SCENARIO_PARAMS.sourcePhase,
  targetPhase: DEFAULT_SCENARIO_PARAMS.targetPhase,
  duration: DEFAULT_SCENARIO_PARAMS.duration,
  curve: DEFAULT_SCENARIO_PARAMS.curve,
  lockFoot: DEFAULT_SCENARIO_PARAMS.lockFoot,
  time: 0,
  playing: false,
  speed: Number(asSelect('speedSelect').value),
  loop: asInput('loopCheck').checked,
  layers: { ...DEFAULT_GROUND_LAYERS },
  session: null,
  diagnosis: null,
  draggingTimeline: false,
};

const groundCanvas = $('ground') as HTMLCanvasElement;
const timelineCanvas = $('timeline') as HTMLCanvasElement;
const groundCtx = groundCanvas.getContext('2d')!;
const timelineCtx = timelineCanvas.getContext('2d')!;

let rafId = 0;
let lastFrameTs = 0;

/* ---------------- 片段加载 ---------------- */

function setStatus(message: string, kind: '' | 'ok' | 'error' = ''): void {
  const status = $('globalStatus');
  status.textContent = message;
  status.className = `global-status${kind ? ` ${kind}` : ''}`;
  const clipStatus = $('clipStatus');
  clipStatus.textContent = message;
  clipStatus.className = `status${kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : ''}`;
}

function addClipText(text: string, fallbackName: string): ClipModel {
  const clip = parseClipText(text, fallbackName);
  const model = buildClipModel(clip);
  state.models.set(model.name, model);
  populateClipSelects(model.name);
  renderClipInfo();
  return model;
}

function populateClipSelects(prefer?: string): void {
  const sourceSel = asSelect('sourceSelect');
  const targetSel = asSelect('targetSelect');
  const previousSource = sourceSel.value || prefer;
  const previousTarget = targetSel.value || prefer;
  for (const sel of [sourceSel, targetSel]) {
    sel.innerHTML = '';
    for (const model of state.models.values()) {
      const opt = el('option', '', `${model.name}  ·  T=${fmt(model.T, 2)}s · ${model.clip.rows.length} 行`);
      opt.value = model.name;
      sel.appendChild(opt);
    }
  }
  if (previousSource && state.models.has(previousSource)) sourceSel.value = previousSource;
  if (previousTarget && state.models.has(previousTarget)) targetSel.value = previousTarget;
}

function renderClipInfo(): void {
  const info = $('clipInfo');
  info.innerHTML = '';
  for (const model of state.models.values()) {
    const line = el('div');
    const contacts = model.clip.contacts
      .map((c) => `${c.foot} ${fmt(c.start, 2)}–${fmt(c.end, 2)}${c.crossesBoundary ? '（跨环）' : ''}`)
      .join('；');
    line.innerHTML = `<code>${model.name}</code>：周期 ${fmt(model.T, 2)}s，采样间隔 ≈${fmt(model.clip.sampleInterval, 3)}s，接触 ${contacts || '无'}`;
    info.appendChild(line);
  }
}

async function loadSamples(): Promise<void> {
  setStatus('正在加载自带样张…');
  try {
    const texts = await Promise.all(
      SAMPLE_CLIPS.map(async (entry) => {
        const response = await fetch(`../samples/${entry.file}`);
        if (!response.ok) throw new Error(`HTTP ${response.status} ${entry.file}`);
        return { entry, text: await response.text() };
      }),
    );
    for (const { entry, text } of texts) {
      addClipText(text, entry.name);
    }
    asSelect('sourceSelect').value = DEFAULT_SCENARIO_PARAMS.sourceName;
    asSelect('targetSelect').value = DEFAULT_SCENARIO_PARAMS.targetName;
    asInput('phaseRange').value = String(DEFAULT_SCENARIO_PARAMS.sourcePhase);
    asOutput('phaseValue').textContent = `${fmt(DEFAULT_SCENARIO_PARAMS.sourcePhase, 2)} s`;
    asInput('tphaseRange').value = String(DEFAULT_SCENARIO_PARAMS.targetPhase);
    asOutput('tphaseValue').textContent = `${fmt(DEFAULT_SCENARIO_PARAMS.targetPhase, 2)} s`;
    asInput('durRange').value = String(DEFAULT_SCENARIO_PARAMS.duration);
    asOutput('durValue').textContent = `${fmt(DEFAULT_SCENARIO_PARAMS.duration, 2)} s`;
    state.phase = DEFAULT_SCENARIO_PARAMS.sourcePhase;
    state.targetPhase = DEFAULT_SCENARIO_PARAMS.targetPhase;
    state.duration = DEFAULT_SCENARIO_PARAMS.duration;
    state.curve = DEFAULT_SCENARIO_PARAMS.curve;
    state.lockFoot = DEFAULT_SCENARIO_PARAMS.lockFoot;
    asSelect('curveSelect').value = state.curve;
    asSelect('lockFootSelect').value = state.lockFoot;
    rebuildSession(true);
    setStatus(`自带样张已加载：${SAMPLE_CLIPS.map((c) => c.name).join('、')}。默认场景含 179°→-179° 接缝、跨循环左脚着地与双脚冲突。`, 'ok');
  } catch (err) {
    setStatus(
      `样张加载失败（${err instanceof Error ? err.message : String(err)}）。请在 renderer 目录运行 npm run demo 后访问 /motion/web/，或直接粘贴片段文本导入。`,
      'error',
    );
  }
}

/* ---------------- 会话重建 ---------------- */

function rebuildSession(resetTime = false): void {
  const sourceName = asSelect('sourceSelect').value;
  const targetName = asSelect('targetSelect').value;
  const source = state.models.get(sourceName);
  const target = state.models.get(targetName);
  if (!source || !target) {
    state.session = null;
    return;
  }
  const phaseRange = asInput('phaseRange');
  const tphaseRange = asInput('tphaseRange');
  phaseRange.max = String(Math.max(0, source.T - 0.001));
  tphaseRange.max = String(Math.max(0, target.T - 0.001));
  state.phase = clampPhase(Number(phaseRange.value), source.T);
  state.targetPhase = clampPhase(Number(tphaseRange.value), target.T);
  phaseRange.value = String(state.phase);
  tphaseRange.value = String(state.targetPhase);

  const config = createScenarioConfig(source, target, {
    sourcePhase: state.phase,
    targetPhase: state.targetPhase,
    duration: state.duration,
    lead: 0.5,
    tail: 1.0,
    curve: state.curve,
    lockFoot: state.lockFoot,
    conflictGapTolerance: 0.03,
  });
  state.session = new MotionSession(config);
  state.diagnosis = state.session.diagnose();
  const timeRange = asInput('timeRange');
  timeRange.max = state.session.span.toFixed(3);
  if (resetTime) state.time = 0;
  state.time = Math.min(state.time, state.session.span);
  renderDiagnostics();
  render();
}

function clampPhase(value: number, T: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, value), Math.max(0, T - 0.001));
}

/* ---------------- 渲染 ---------------- */

function render(): void {
  const session = state.session;
  if (!session) return;
  const t = state.time;

  const groundModel = buildGroundModel(session, t, groundCanvas.width, groundCanvas.height, 360);
  drawGround(groundCtx, groundModel, state.layers);

  if (state.diagnosis) {
    drawTimeline(timelineCtx, timelineCanvas.width, buildTimelineInput(session, state.diagnosis.conflicts, t));
  }

  const frame = session.frame(t);
  updateTimeReadout(t, session.span);
  updateFrameTable(frame);
}

function updateTimeReadout(t: number, span: number): void {
  asOutput('timeValue').textContent = `${fmt(t, 2)} / ${fmt(span, 2)} s`;
  const timeRange = asInput('timeRange');
  if (document.activeElement !== timeRange) timeRange.value = t.toFixed(3);
}

function updateFrameTable(frame: Frame): void {
  const tbody = ($('frameTable') as HTMLTableElement).querySelector('tbody')!;
  const rows: Array<{ cls: string; label: string; pose: Frame['source'] }> = [
    { cls: 'row-source', label: '原始源', pose: frame.source },
    { cls: 'row-target', label: '原始目标', pose: frame.target },
    { cls: 'row-plain', label: '普通混合', pose: frame.plain },
    { cls: 'row-locked', label: '保留支撑脚', pose: frame.locked },
  ];
  const wCell = frame.w;
  tbody.innerHTML = '';
  for (const r of rows) {
    const tr = el('tr', r.cls);
    tr.appendChild(el('td', '', r.label));
    tr.appendChild(el('td', '', fmt(r.pose.root.x)));
    tr.appendChild(el('td', '', fmt(r.pose.root.y)));
    tr.appendChild(el('td', '', fmt(r.pose.headingDeg, 1)));
    tr.appendChild(el('td', '', fmt(r.pose.feet.L.x)));
    tr.appendChild(el('td', '', fmt(r.pose.feet.L.y)));
    tr.appendChild(el('td', '', fmt(r.pose.feet.R.x)));
    tr.appendChild(el('td', '', fmt(r.pose.feet.R.y)));
    if (r.cls === 'row-plain') tr.appendChild(el('td', '', fmt(wCell, 3)));
    else tr.appendChild(el('td', '', '—'));
    tbody.appendChild(tr);
  }
}

/* ---------------- 诊断面板 ---------------- */

function badge(text: string, cls: string): HTMLSpanElement {
  return el('span', `badge ${cls}`, text);
}

function diagRow(k: string, v: string, valueColor = ''): HTMLElement {
  const r = el('div', 'diag-row');
  r.appendChild(el('span', 'k', k));
  r.appendChild(el('span', valueColor ? `v ${valueColor}` : 'v', v));
  return r;
}

function seekButton(label: string, time: number): HTMLButtonElement {
  const b = el('button', 'mini seek-btn', label);
  b.type = 'button';
  b.dataset.seek = String(time);
  return b;
}

function renderDiagnostics(): void {
  const container = $('diagnostics');
  container.innerHTML = '';
  const d = state.diagnosis;
  const session = state.session;
  if (!d || !session) {
    container.appendChild(el('div', 'diag-empty', '加载样张后显示诊断。'));
    return;
  }

  // 锚点卡片
  if (d.anchor) {
    const a = d.anchor;
    const card = el('div', 'diag-card');
    const h = el('h3');
    h.appendChild(document.createTextNode('切换前已踩住的脚 · 支撑锚点'));
    h.appendChild(badge(`锚点 ${a.foot}`, 'gold'));
    if (a.crossesLoopBoundary) h.appendChild(badge('接触跨循环边界', 'red'));
    card.appendChild(h);
    card.appendChild(diagRow('世界固定点', pointText(a.point)));
    card.appendChild(diagRow('源接触实例', `[${fmt(a.sourceClipWindow.lo, 3)}, ${fmt(a.sourceClipWindow.hi, 3)}] s（周期 ${fmt(session.cfg.source.T, 2)}）`));
    card.appendChild(diagRow('会话生效窗', `[${fmt(a.sessionWindow.start, 2)}, ${fmt(a.sessionWindow.end, 2)}] s`));
    card.appendChild(diagRow('普通混合最大滑动', `${fmt(a.plainSlip.maxSlip, 3)} m @ ${fmt(a.plainSlip.atTime, 2)} s`, 'bad-text'));
    card.appendChild(diagRow('锁脚后锚点误差', `${fmt(a.lockedError.maxSlip, 6)} m（求解器硬保持）`, 'good-text'));
    card.appendChild(seekButton(`定位到普通混合最大滑动时刻 t=${fmt(a.plainSlip.atTime, 2)}s`, a.plainSlip.atTime));
    container.appendChild(card);
  }

  // 目标落点卡片
  if (d.targetLanding) {
    const tl = d.targetLanding;
    const card = el('div', 'diag-card');
    const h = el('h3');
    h.appendChild(document.createTextNode('目标脚落下位置 · 可单独检查'));
    h.appendChild(badge(`目标 ${tl.foot} 落点`, 'purple'));
    card.appendChild(h);
    card.appendChild(diagRow('片段内落点时刻', `${fmt(tl.clipTime, 2)} s`));
    card.appendChild(diagRow('会话时间', `t = ${fmt(tl.sessionTime, 2)} s`));
    card.appendChild(diagRow('目标落点世界坐标', pointText(tl.point)));
    card.appendChild(diagRow('该时刻普通混合脚位', pointText(tl.plainAtLanding)));
    card.appendChild(diagRow('普通混合相对落点偏差', `${fmt(tl.plainSlip, 3)} m`, 'bad-text'));
    card.appendChild(diagRow('锁脚结果相对落点偏差', `${fmt(tl.lockedError, 3)} m`, tl.lockedError > 0.03 ? 'bad-text' : 'good-text'));
    card.appendChild(seekButton(`定位到目标落点 t=${fmt(tl.sessionTime, 2)}s`, tl.sessionTime));
    container.appendChild(card);
  }

  // 冲突卡片
  const conflictCard = el('div', 'diag-card');
  const ch = el('h3');
  ch.appendChild(document.createTextNode('双脚着地约束冲突时间'));
  ch.appendChild(badge(d.conflicts.length > 0 ? `${d.conflicts.length} 段冲突` : '无冲突', d.conflicts.length > 0 ? 'red' : 'green'));
  conflictCard.appendChild(ch);
  if (d.conflicts.length === 0) {
    conflictCard.appendChild(el('div', 'diag-item', '在当前相位 / 时长 / 目标组合下，两个着地约束可以同时满足（反推根间距均 ≤ 阈值 3cm）。'));
  } else {
    const list = el('ul', 'diag-list');
    d.conflicts.forEach((c, i) => {
      const item = el('li', 'diag-item conflict');
      const head = el('div', 'item-head');
      head.appendChild(el('span', '', `冲突 #${i + 1}：${c.feet[0]} 锚点 vs ${c.feet[1]} 目标落点`));
      head.appendChild(badge(`${fmt(c.start, 2)}–${fmt(c.end, 2)} s`, 'red'));
      item.appendChild(head);
      item.appendChild(el('div', '', `持续 ${fmt(c.end - c.start, 2)} s；峰值 t=${fmt(c.peakTime, 2)} s，两约束反推根间距 Δ=${fmt(c.peakGap, 3)} m。结果按“优先保持切换前支撑脚”确定性求解，全程可重放。`));
      item.appendChild(seekButton(`跳到冲突峰值 t=${fmt(c.peakTime, 2)}s`, c.peakTime));
      list.appendChild(item);
    });
    conflictCard.appendChild(list);
  }
  container.appendChild(conflictCard);

  // 朝向接缝卡片
  const seamCard = el('div', 'diag-card');
  const sh = el('h3');
  sh.appendChild(document.createTextNode('朝向跨 ±180 连续性'));
  sh.appendChild(badge(d.headingSeams.length > 0 ? '检测到接缝穿越' : '无接缝', d.headingSeams.length > 0 ? 'blue' : 'green'));
  seamCard.appendChild(sh);
  if (d.headingSeams.length === 0) {
    seamCard.appendChild(el('div', 'diag-item', '采样相邻朝向没有跨越 ±180 的跳变。'));
  } else {
    const list = el('ul', 'diag-list');
    for (const e of d.headingSeams) {
      const item = el('li', 'diag-item');
      item.appendChild(el('div', '', `<code>${e.clipName}</code>：t=${fmt(e.t0, 2)}→${fmt(e.t1, 2)}s，原始朝向 ${fmt(e.fromDeg, 1)}° → ${fmt(e.toDeg, 1)}°`));
      item.appendChild(el('div', '', `按短方向展开为增量 ${fmt(e.shortDeltaDeg, 1)}°，插值连续经过 ±180（不会绕 -358° 长路径）。`));
      list.appendChild(item);
    }
    seamCard.appendChild(list);
  }
  container.appendChild(seamCard);

  // 腾空段卡片
  const flightCard = el('div', 'diag-card');
  const fh = el('h3');
  fh.appendChild(document.createTextNode('双脚同时离地段'));
  fh.appendChild(badge('自然移动', 'blue'));
  flightCard.appendChild(fh);
  const flightText = (name: string, flights: Diagnosis['sourceFlights']) =>
    `${name}：${flights.length === 0 ? '无' : flights.map((f) => `[${fmt(f.start, 2)}, ${fmt(f.end, 2)}]s`).join('、')}`;
  flightCard.appendChild(diagRow('源片段相位', flightText(session.cfg.source.name, d.sourceFlights)));
  flightCard.appendChild(diagRow('目标片段相位', flightText(session.cfg.target.name, d.targetFlights)));
  flightCard.appendChild(el('div', 'diag-item', '无任何着地约束生效时，保留支撑脚结果与普通混合一致，双脚沿采样轨迹自然运动。'));
  container.appendChild(flightCard);
}

/* ---------------- 播放循环 ---------------- */

function setPlaying(playing: boolean): void {
  state.playing = playing;
  const btn = $('playBtn') as HTMLButtonElement;
  btn.textContent = playing ? '⏸ 暂停' : '▶ 顺播';
  if (playing) {
    lastFrameTs = 0;
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tick);
  } else {
    cancelAnimationFrame(rafId);
  }
}

function tick(ts: number): void {
  if (!state.playing || !state.session) return;
  if (lastFrameTs === 0) lastFrameTs = ts;
  const dt = Math.min(0.05, (ts - lastFrameTs) / 1000);
  lastFrameTs = ts;
  state.time += dt * state.speed;
  const span = state.session.span;
  if (state.time >= span) {
    if (state.loop) {
      state.time = state.time % span;
    } else {
      state.time = span;
      render();
      setPlaying(false);
      return;
    }
  }
  render();
  rafId = requestAnimationFrame(tick);
}

function seek(t: number): void {
  if (!state.session) return;
  state.time = Math.min(Math.max(0, t), state.session.span);
  render();
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents(): void {
  asSelect('sourceSelect').addEventListener('change', () => rebuildSession());
  asSelect('targetSelect').addEventListener('change', () => rebuildSession());

  asInput('phaseRange').addEventListener('input', (e) => {
    state.phase = Number((e.target as HTMLInputElement).value);
    asOutput('phaseValue').textContent = `${fmt(state.phase, 2)} s`;
    rebuildSession();
  });
  asInput('tphaseRange').addEventListener('input', (e) => {
    state.targetPhase = Number((e.target as HTMLInputElement).value);
    asOutput('tphaseValue').textContent = `${fmt(state.targetPhase, 2)} s`;
    rebuildSession();
  });
  asInput('durRange').addEventListener('input', (e) => {
    state.duration = Number((e.target as HTMLInputElement).value);
    asOutput('durValue').textContent = `${fmt(state.duration, 2)} s`;
    rebuildSession();
  });
  asSelect('curveSelect').addEventListener('change', (e) => {
    state.curve = (e.target as HTMLSelectElement).value as BlendCurve;
    rebuildSession();
  });
  asSelect('lockFootSelect').addEventListener('change', (e) => {
    state.lockFoot = (e.target as HTMLSelectElement).value as FootId | 'auto';
    rebuildSession();
  });

  document.querySelectorAll<HTMLButtonElement>('.quick-row button[data-phase]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const source = state.models.get(asSelect('sourceSelect').value);
      const kind = btn.dataset.phase;
      let value = 0;
      if (kind === 'half' && source) value = source.T / 2;
      else if (kind === 'seam') value = Math.min(0.9, (source?.T ?? 1) - 0.01);
      asInput('phaseRange').value = String(value);
      asInput('phaseRange').dispatchEvent(new Event('input'));
    });
  });

  asInput('timeRange').addEventListener('input', (e) => {
    state.time = Number((e.target as HTMLInputElement).value);
    render();
  });
  asInput('playBtn').addEventListener('click', () => setPlaying(!state.playing));
  asInput('resetBtn').addEventListener('click', () => {
    setPlaying(false);
    seek(0);
  });
  asInput('loopCheck').addEventListener('change', (e) => {
    state.loop = (e.target as HTMLInputElement).checked;
  });
  asSelect('speedSelect').addEventListener('change', (e) => {
    state.speed = Number((e.target as HTMLSelectElement).value);
  });

  document.querySelectorAll<HTMLInputElement>('input[data-layer]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const key = chk.dataset.layer as keyof GroundLayerVisibility;
      state.layers[key] = chk.checked;
      render();
    });
  });

  $('loadSampleBtn').addEventListener('click', () => {
    void loadSamples();
  });
  $('importTextBtn').addEventListener('click', () => {
    const textarea = $('clipText') as HTMLTextAreaElement;
    if (!textarea.value.trim()) {
      setStatus('请先粘贴片段文本，或使用“选择 .txt 文件”。', 'error');
      return;
    }
    try {
      const model = addClipText(textarea.value, `imported-${state.models.size + 1}`);
      setStatus(`已导入片段 ${model.name}（周期 ${fmt(model.T, 2)}s，${model.clip.rows.length} 行）。可在源/目标下拉中选择。`, 'ok');
    } catch (err) {
      setStatus(`导入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  });
  asInput('clipFile').addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const textarea = $('clipText') as HTMLTextAreaElement;
      textarea.value = text;
      try {
        const model = addClipText(text, file.name.replace(/\.[^.]+$/, ''));
        setStatus(`已从文件导入 ${model.name}。`, 'ok');
      } catch (err) {
        setStatus(`文件解析失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    };
    reader.readAsText(file);
  });

  // 诊断卡片中的定位按钮（事件委托）
  $('diagnostics').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const btn = target.closest<HTMLButtonElement>('button[data-seek]');
    if (!btn) return;
    setPlaying(false);
    seek(Number(btn.dataset.seek));
  });

  // 时间轴指针寻帧
  const seekFromPointer = (e: PointerEvent) => {
    const rect = timelineCanvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * timelineCanvas.width;
    if (!state.session) return;
    seek(timelineTimeAt(x, state.session.span, timelineCanvas.width));
  };
  timelineCanvas.addEventListener('pointerdown', (e) => {
    state.draggingTimeline = true;
    timelineCanvas.setPointerCapture(e.pointerId);
    setPlaying(false);
    seekFromPointer(e);
  });
  timelineCanvas.addEventListener('pointermove', (e) => {
    if (state.draggingTimeline) seekFromPointer(e);
  });
  timelineCanvas.addEventListener('pointerup', (e) => {
    state.draggingTimeline = false;
    try {
      timelineCanvas.releasePointerCapture(e.pointerId);
    } catch {
      /* 指针可能已释放 */
    }
  });

  // 空格播放/暂停（焦点在表单控件上时不拦截）
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const target = e.target as HTMLElement;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
    e.preventDefault();
    setPlaying(!state.playing);
  });
}

/* ---------------- 启动 ---------------- */

bindEvents();
void loadSamples();

/**
 * 浏览器 UI 接线层：把纯引擎 / 渲染器 / 会话历史接到 DOM 与 Canvas。
 * 本层负责交互与动画插值；所有规则与状态都在 src/engine 中，可脱离浏览器测试。
 */
import type { Action, ActionResult, CraneId, CraneState, GameState, LevelDef, ReplayLog } from '../engine/types.ts';
import { LEVELS, CANONICAL_SOLUTIONS } from '../engine/levels.ts';
import { GameSession } from '../engine/session.ts';
import { previewAction } from '../engine/rules.ts';
import { logFromSession, parseReplayText, runReplay, serializeReplay, type ReplayRun } from '../engine/replay.ts';
import { actionText, craneShort } from '../engine/format.ts';
import { computeLayout, drawScene, pickCrane, type Motion, type ViewLayout } from '../render/canvas.ts';

const BOARD_W = 1040;
const BOARD_H = 640;
const CRANE_IDS: CraneId[] = ['A', 'B'];

interface ReplayView {
  log: ReplayLog;
  run: ReplayRun;
  index: number;
  playing: boolean;
  lastTick: number;
  source: string;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少 DOM 元素 #${id}`);
  return node as T;
}

function sameAction(a: Action, b: Action): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function startApp(): void {
  const canvas = el<HTMLCanvasElement>('board');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器不支持 Canvas 2D');
  const ctx: CanvasRenderingContext2D = context;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = BOARD_W * dpr;
  canvas.height = BOARD_H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  let level: LevelDef = LEVELS[0]!;
  let session = new GameSession(level);
  let selected: CraneId = 'A';
  let armed: { action: Action; result: ActionResult } | null = null;
  let conflictCells: Array<{ x: number; y: number }> | null = null;
  let message: { kind: 'info' | 'success' | 'error'; text: string } = {
    kind: 'info',
    text: '选择吊车与指令开始练习；悬停指令可预览落点与冲突原因。失败指令不消耗步数。',
  };
  let replay: ReplayView | null = null;
  let motion: Motion | null = null;
  let motionStart = 0;
  let winDismissed = false;
  let view: ViewLayout = computeLayout(level, BOARD_W, BOARD_H);

  const messageBar = el<HTMLDivElement>('messageBar');
  const stepCount = el<HTMLElement>('stepCount');
  const goalList = el<HTMLUListElement>('goalList');
  const craneInfo = el<HTMLDivElement>('craneInfo');
  const cmdGrid = el<HTMLDivElement>('cmdGrid');
  const selectedLabel = el<HTMLSpanElement>('selectedLabel');
  const previewBody = el<HTMLDivElement>('previewBody');
  const btnConfirmArm = el<HTMLButtonElement>('btnConfirmArm');
  const btnCancelArm = el<HTMLButtonElement>('btnCancelArm');
  const winOverlay = el<HTMLDivElement>('winOverlay');
  const winText = el<HTMLParagraphElement>('winText');
  const rulesList = el<HTMLUListElement>('rulesList');
  const rpScrub = el<HTMLInputElement>('rpScrub');
  const rpFrame = el<HTMLSpanElement>('rpFrame');
  const rpSource = el<HTMLSpanElement>('rpSource');
  const rpPlay = el<HTMLButtonElement>('rpPlay');
  const rpJson = el<HTMLTextAreaElement>('rpJson');
  const rpFile = el<HTMLInputElement>('rpFile');

  // ---------- 消息 / 预览 ----------
  function setMessage(kind: 'info' | 'success' | 'error', text: string): void {
    message = { kind, text };
    messageBar.className = `message-bar ${kind}`;
    messageBar.textContent = text;
  }

  function syncPreview(): void {
    if (!armed) {
      previewBody.className = 'preview-body';
      previewBody.textContent =
        '将鼠标悬停或聚焦在指令按钮上，这里会显示预测落点；合法时画布出现绿色虚线幽灵，冲突时显示红色原因并高亮格子。';
      btnConfirmArm.disabled = true;
      btnCancelArm.disabled = true;
      return;
    }
    const { action, result } = armed;
    if (result.ok) {
      previewBody.className = 'preview-body ok';
      previewBody.textContent =
        `预览指令：${actionText(action)}\n✅ 规则校验通过；执行后步数变为 ${session.state.steps + 1}，绿色虚线为预测位置。`;
      btnConfirmArm.disabled = false;
    } else {
      previewBody.className = 'preview-body bad';
      previewBody.textContent = `预览指令：${actionText(action)}\n✗ ${result.reason ?? '指令被拒绝'}`;
      btnConfirmArm.disabled = true;
    }
    btnCancelArm.disabled = false;
  }

  function arm(action: Action): void {
    if (replay) return;
    const result = previewAction(level, session.state, action);
    armed = { action, result };
    syncPreview();
  }

  function clearArmed(): void {
    armed = null;
    syncPreview();
  }

  function startMotion(prev: GameState): void {
    motion = { prev, t: 0 };
    motionStart = performance.now();
  }

  // ---------- 指令执行 ----------
  function execute(action: Action): ActionResult {
    if (replay) exitReplay();
    const before = session.state;
    const result = session.dispatch(action);
    armed = null;
    if (result.ok) {
      conflictCells = null;
      winDismissed = false;
      startMotion(before);
      setMessage('success', `✓ 已执行：${actionText(action)}　｜　当前步数 ${session.state.steps}`);
    } else {
      conflictCells = result.cells ?? null;
      setMessage('error', `✗ 指令未执行（不消耗步数）：${result.reason ?? result.code ?? '未知冲突'}`);
    }
    syncAll();
    return result;
  }

  function undo(): void {
    if (replay) exitReplay();
    if (!session.canUndo) {
      setMessage('info', '没有可撤销的步骤（失败的指令本来就没有记入历史）。');
      return;
    }
    const before = session.state;
    session.undo();
    armed = null;
    conflictCells = null;
    startMotion(before);
    setMessage('info', `↶ 已撤销最近一步，当前步数 ${session.state.steps}。`);
    syncAll();
  }

  function resetLevel(): void {
    replay = null;
    session.reset();
    armed = null;
    conflictCells = null;
    motion = null;
    winDismissed = false;
    setMessage('info', `已重置「${level.name}」。${level.tips[0] ?? ''}`);
    syncAll();
  }

  function selectCrane(id: CraneId): void {
    selected = id;
    armed = null;
    syncAll();
  }

  function switchLevel(id: string): void {
    const next = LEVELS.find((l) => l.id === id);
    if (!next) return;
    level = next;
    session = new GameSession(level);
    selected = 'A';
    armed = null;
    conflictCells = null;
    replay = null;
    motion = null;
    winDismissed = false;
    rpJson.value = '';
    setMessage('info', `已切换到「${level.name}」。${level.brief}`);
    syncAll();
  }

  // ---------- 面板同步 ----------
  function gripDescription(c: CraneState): string {
    if (!c.grip) return '空钩';
    const def = level.boxes.find((b) => b.id === c.grip!.boxId);
    const bs = session.state.boxes[c.grip.boxId];
    if (c.grip.kind === 'end') {
      return `挂「${def?.label ?? c.grip.boxId}」· ${bs?.status === 'coupled' ? '双机耦合端' : '大件单端待耦合'}`;
    }
    return `吊「${def?.label ?? c.grip.boxId}」`;
  }

  function boxStateText(boxId: string): string {
    const b = session.state.boxes[boxId];
    if (!b) return '—';
    if (b.status === 'carried') return '吊运中';
    if (b.status === 'coupled') return '双机托举';
    return `在场 (${b.x},${b.y}) z=${b.z}`;
  }

  function syncPanels(): void {
    el<HTMLHeadingElement>('levelName').textContent = level.name;
    el<HTMLParagraphElement>('levelTagline').textContent = level.tagline;
    stepCount.textContent = String(session.state.steps);

    document.querySelectorAll<HTMLButtonElement>('.level-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.level === level.id);
    });
    el<HTMLButtonElement>('selectA').classList.toggle('active', selected === 'A');
    el<HTMLButtonElement>('selectB').classList.toggle('active', selected === 'B');
    selectedLabel.textContent = `当前：${craneShort(selected)}`;
    el<HTMLButtonElement>('btnUndo').disabled = !session.canUndo;

    // 目标列表
    goalList.innerHTML = '';
    for (const pit of level.pits) {
      const targetId = pit.target ?? level.boxes.find((b) => b.target === pit.id)?.id;
      const def = targetId ? level.boxes.find((b) => b.id === targetId) : undefined;
      const b = targetId ? session.state.boxes[targetId] : undefined;
      const done = !!b && b.status === 'grounded' && b.x === pit.x && b.y === pit.y && b.z === -1;
      const li = document.createElement('li');
      li.className = `goal-item${done ? ' done' : ''}`;
      const name = def ? `${def.label} ${def.w}×${def.d}` : pit.label;
      li.innerHTML =
        `<span class="goal-check">${done ? '✓' : '○'}</span>` +
        `<span><span class="goal-name">${pit.label}</span> <small>${name}</small></span>` +
        `<span class="goal-state">${done ? '已入坑就位' : targetId ? boxStateText(targetId) : '—'}</span>`;
      goalList.appendChild(li);
    }

    // 吊车状态
    craneInfo.innerHTML = CRANE_IDS.map((id) => {
      const c = session.state.cranes[id]!;
      const cls = id === 'A' ? 'a' : 'b';
      return (
        `<div class="crane-chip ${cls}"><strong style="color:${id === 'A' ? 'var(--a)' : 'var(--b)'}">` +
        `${craneShort(id)} ${id === 'A' ? '上轨' : '下轨'}</strong>` +
        `<span>列 x=${c.x} · 钩高 lift=${c.lift}<br>${gripDescription(c)}</span></div>`
      );
    }).join('');

    // 规则提示
    rulesList.innerHTML = level.tips.map((t) => `<li>${t}</li>`).join('');

    // 胜利浮层
    const won = session.state.status === 'won';
    winOverlay.classList.toggle('hidden', !(won && !winDismissed && !replay));
    if (won) {
      winText.textContent = `你用 ${session.state.steps} 步完成了「${level.name}」。状态完全由离散规则推进，可回放本局逐帧检查。`;
    }

    buildCommandGrid();
    syncPreview();
    syncReplayUI();
  }

  function buildCommandGrid(): void {
    cmdGrid.innerHTML = '';
    const grip = session.state.cranes[selected].grip;
    const coupled =
      grip && grip.kind === 'end' && session.state.boxes[grip.boxId]?.status === 'coupled' ? grip.boxId : null;

    const add = (label: string, icon: string, action: Action, extraClass = ''): void => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `cmd-btn ${extraClass}`.trim();
      b.innerHTML = `<span class="cmd-icon" aria-hidden="true">${icon}</span>${label}`;
      b.addEventListener('mouseenter', () => arm(action));
      b.addEventListener('focus', () => arm(action));
      b.addEventListener('click', () => execute(action));
      cmdGrid.appendChild(b);
    };

    if (coupled) {
      add('同步左移 1 格', '◀', { kind: 'syncMove', dx: -1 }, 'sync');
      add('同步右移 1 格', '▶', { kind: 'syncMove', dx: 1 }, 'sync');
      add('同步升高', '⬆', { kind: 'syncRaise' }, 'sync');
      add('同步降低', '⬇', { kind: 'syncLower' }, 'sync');
      add('同步落放大件', '⤓', { kind: 'syncRelease' }, 'sync wide');
      const note = document.createElement('div');
      note.style.gridColumn = '1 / -1';
      note.style.fontSize = '0.76rem';
      note.style.color = 'var(--warn)';
      note.style.lineHeight = '1.5';
      note.textContent = `⚠ ${selected} 号机正与另一台共同托举大件「${level.boxes.find((b) => b.id === coupled)?.label}」：单机指令会被拒绝，请使用同步指令。`;
      cmdGrid.appendChild(note);
      return;
    }

    add('左移 1 格', '◀', { kind: 'move', crane: selected, dx: -1 });
    add('右移 1 格', '▶', { kind: 'move', crane: selected, dx: 1 });
    add('吊钩升高', '⬆', { kind: 'raise', crane: selected });
    add('吊钩降低', '⬇', { kind: 'lower', crane: selected });
    add('挂钩抓取', '🪝', { kind: 'grab', crane: selected });
    add('落放', '⤓', { kind: 'release', crane: selected });
    const other: CraneId = selected === 'A' ? 'B' : 'A';
    add(`交接给 ${craneShort(other)}`, '🤝', { kind: 'handover', from: selected, to: other }, 'handover wide');
  }

  function syncAll(): void {
    syncPanels();
  }

  // ---------- 回放 ----------
  function syncReplayUI(): void {
    if (!replay) {
      rpScrub.max = '0';
      rpScrub.value = '0';
      rpFrame.textContent = '帧 0 / 0';
      rpSource.textContent = '实时对局';
      rpPlay.textContent = '▶';
      return;
    }
    const last = replay.run.frames.length - 1;
    rpScrub.max = String(last);
    rpScrub.value = String(replay.index);
    rpFrame.textContent = `帧 ${replay.index} / ${last}`;
    rpSource.textContent = replay.source;
    rpPlay.textContent = replay.playing ? '⏸' : '▶';
  }

  function openReplayLog(log: ReplayLog, source: string, autoplay: boolean): void {
    const targetLevel = LEVELS.find((l) => l.id === log.levelId);
    if (targetLevel && targetLevel.id !== level.id) switchLevel(targetLevel.id);
    const run = runReplay(level, log.actions);
    replay = {
      log,
      run,
      index: 0,
      playing: autoplay && run.ok,
      lastTick: performance.now(),
      source,
    };
    motion = null;
    armed = null;
    winOverlay.classList.add('hidden'); // 回放绘制的是回放帧，盖住画布的胜利浮层应隐藏
    rpJson.value = serializeReplay(log);
    if (!run.ok && run.failure) {
      setMessage('error', `回放第 ${run.failure.index + 1} 条动作无法执行：${run.failure.result.reason ?? run.failure.result.code}`);
    } else {
      setMessage('info', `正在回放「${source}」：${log.actions.length} 条动作，状态由引擎确定性重放，与动画无关。`);
    }
    syncReplayUI();
    syncPreview();
  }

  function exitReplay(): void {
    if (!replay) return;
    replay = null;
    motion = null;
    syncReplayUI();
  }

  function loadReplayText(text: string): void {
    try {
      const log = parseReplayText(text);
      const target = LEVELS.find((l) => l.id === log.levelId);
      if (!target) throw new Error(`未知关卡 id：${log.levelId}（内置关卡为 ${LEVELS.map((l) => l.id).join(' / ')}）`);
      openReplayLog(log, `导入回放 · ${log.name ?? log.levelId}`, true);
    } catch (e) {
      setMessage('error', `回放载入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function exportReplay(): void {
    const log: ReplayLog = replay?.log ?? logFromSession(level, session.log, '玩家对局');
    const text = serializeReplay(log);
    rpJson.value = text;
    try {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${level.id}-replay.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setMessage('success', `已导出 ${log.actions.length} 条动作的确定性回放 JSON。`);
    } catch {
      setMessage('info', '回放 JSON 已填入文本框，可手动复制保存。');
    }
  }

  // ---------- Canvas 绘制循环 ----------
  function render(now: number): void {
    if (motion) {
      const t = Math.min(1, (now - motionStart) / 220);
      motion = { prev: motion.prev, t: 1 - Math.pow(1 - t, 3) };
    }
    view = computeLayout(level, BOARD_W, BOARD_H);

    if (replay) {
      const frame = replay.run.frames[replay.index]!;
      if (replay.playing) {
        if (now - replay.lastTick > 640) {
          replay.lastTick = now;
          if (replay.index < replay.run.frames.length - 1) {
            const prevState = replay.run.frames[replay.index]!.state;
            replay.index += 1;
            motion = { prev: prevState, t: 0 };
            motionStart = now;
            syncReplayUI();
          } else {
            replay.playing = false;
            syncReplayUI();
          }
        }
      }
      drawScene(ctx, level, frame.state, view, { now, motion, selected: null });
    } else {
      const result = armed?.result ?? null;
      const ghostState = result?.ok ? result.state ?? null : null;
      const highlight =
        result && !result.ok && result.cells ? result.cells : message.kind === 'error' ? conflictCells ?? undefined : undefined;
      drawScene(ctx, level, session.state, view, {
        now,
        motion,
        selected,
        ghost: ghostState,
        ghostTone: 'ok',
        highlightCells: highlight,
      });
    }
    requestAnimationFrame(render);
  }
  requestAnimationFrame(render);

  // ---------- 事件绑定 ----------
  document.querySelectorAll<HTMLButtonElement>('.level-tab').forEach((b) => {
    b.addEventListener('click', () => switchLevel(b.dataset.level ?? LEVELS[0]!.id));
  });
  el<HTMLButtonElement>('selectA').addEventListener('click', () => selectCrane('A'));
  el<HTMLButtonElement>('selectB').addEventListener('click', () => selectCrane('B'));
  el<HTMLButtonElement>('btnUndo').addEventListener('click', undo);
  el<HTMLButtonElement>('btnReset').addEventListener('click', resetLevel);
  el<HTMLButtonElement>('btnSolution').addEventListener('click', () => {
    const sol = CANONICAL_SOLUTIONS[level.id];
    if (sol) openReplayLog(logFromSession(level, sol, '内置通关方案'), '内置通关方案', true);
  });
  btnConfirmArm.addEventListener('click', () => {
    if (armed?.result.ok) execute(armed.action);
  });
  btnCancelArm.addEventListener('click', clearArmed);

  el<HTMLButtonElement>('winClose').addEventListener('click', () => {
    winDismissed = true;
    winOverlay.classList.add('hidden');
  });
  el<HTMLButtonElement>('winReplay').addEventListener('click', () => {
    openReplayLog(logFromSession(level, session.log, '我的对局'), '我的对局', true);
  });
  el<HTMLButtonElement>('winNext').addEventListener('click', () => {
    switchLevel(level.id === LEVELS[0]!.id ? LEVELS[1]!.id : LEVELS[0]!.id);
  });

  rpPlay.addEventListener('click', () => {
    if (!replay) return;
    replay.playing = !replay.playing;
    replay.lastTick = performance.now();
    syncReplayUI();
  });
  el<HTMLButtonElement>('rpFirst').addEventListener('click', () => {
    if (!replay) return;
    replay.index = 0;
    replay.playing = false;
    motion = null;
    syncReplayUI();
  });
  el<HTMLButtonElement>('rpPrev').addEventListener('click', () => {
    if (!replay) return;
    replay.playing = false;
    replay.index = Math.max(0, replay.index - 1);
    motion = null;
    syncReplayUI();
  });
  el<HTMLButtonElement>('rpNext').addEventListener('click', () => {
    if (!replay) return;
    replay.playing = false;
    if (replay.index < replay.run.frames.length - 1) {
      const prevState = replay.run.frames[replay.index]!.state;
      replay.index += 1;
      motion = { prev: prevState, t: 0 };
      motionStart = performance.now();
    }
    syncReplayUI();
  });
  rpScrub.addEventListener('input', () => {
    if (!replay) return;
    replay.playing = false;
    replay.index = Number(rpScrub.value);
    motion = null;
    syncReplayUI();
  });
  el<HTMLButtonElement>('rpExport').addEventListener('click', exportReplay);
  el<HTMLButtonElement>('rpImport').addEventListener('click', () => rpFile.click());
  el<HTMLButtonElement>('rpLoadText').addEventListener('click', () => loadReplayText(rpJson.value));
  el<HTMLButtonElement>('rpExit').addEventListener('click', () => {
    exitReplay();
    syncAll(); // 回到实时对局：若仍处于通关态，恢复胜利浮层与面板
  });
  rpFile.addEventListener('change', () => {
    const file = rpFile.files?.[0];
    if (!file) return;
    file.text().then((text) => loadReplayText(text)).catch(() => setMessage('error', '读取回放文件失败。'));
    rpFile.value = '';
  });

  canvas.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const pxv = ((e.clientX - rect.left) / rect.width) * BOARD_W;
    const pyv = ((e.clientY - rect.top) / rect.height) * BOARD_H;
    const hit = pickCrane(level, session.state, view, pxv, pyv);
    if (hit) selectCrane(hit);
  });

  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undo();
      return;
    }
    if (e.key === 'Escape') {
      clearArmed();
      return;
    }
    if (e.key === '1') { selectCrane('A'); return; }
    if (e.key === '2') { selectCrane('B'); return; }
    if (tag === 'BUTTON' && e.key === 'Enter') return; // 让聚焦按钮自己触发 click

    let action: Action | null = null;
    switch (e.key) {
      case 'ArrowLeft': action = { kind: 'move', crane: selected, dx: -1 }; break;
      case 'ArrowRight': action = { kind: 'move', crane: selected, dx: 1 }; break;
      case 'ArrowUp': action = { kind: 'raise', crane: selected }; break;
      case 'ArrowDown': action = { kind: 'lower', crane: selected }; break;
      case 'g': case 'G': action = { kind: 'grab', crane: selected }; break;
      case 'r': case 'R': action = { kind: 'release', crane: selected }; break;
      case 'h': case 'H': {
        const other: CraneId = selected === 'A' ? 'B' : 'A';
        action = { kind: 'handover', from: selected, to: other };
        break;
      }
      case 'Enter':
        if (armed) execute(armed.action);
        return;
      default:
        return;
    }
    e.preventDefault();
    // 同一指令连续按键：第一次预览，第二次直接执行（回车同样执行）。
    if (armed && sameAction(armed.action, action)) execute(action);
    else arm(action);
  });

  // 供浏览器冒烟测试 / 调试使用的确定性入口（不影响正常 UI）。
  (window as unknown as { __craneYard?: unknown }).__craneYard = {
    get levelId() { return level.id; },
    get state() { return session.state; },
    dispatch: (a: Action) => session.dispatch(a),
    /** 走完整 UI 路径的执行（面板同步、动画、消息），供浏览器冒烟驱动。 */
    execute: (a: Action) => execute(a),
    preview: (a: Action) => previewAction(level, session.state, a),
    undo: () => session.undo(),
    reset: resetLevel,
    switchLevel,
    runReplay: (actions: Action[]) => runReplay(level, actions),
    solutions: CANONICAL_SOLUTIONS,
    levels: LEVELS.map((l) => l.id),
  };

  syncAll();
}

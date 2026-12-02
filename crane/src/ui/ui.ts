import { GameEngine } from '../engine/engine.js';
import { LEVELS, getLevel } from '../engine/levels.js';
import {
  assertDeterministic,
  decodeLog,
  encodeLog,
  replay,
  stateDigest,
} from '../engine/replay.js';
import type {
  Action,
  CheckResult,
  CraneId,
  GameState,
  LevelSpec,
} from '../engine/types.js';
import { render, type GhostMark, type Preview } from './view.js';

/**
 * UI controller. All rules live in the engine; this layer only translates
 * clicks/keys into actions, asks the engine for a non-mutating preview, and
 * repaints on state change. There is no animation state anywhere.
 */
export class PuzzleApp {
  private engine: GameEngine;
  private level: LevelSpec;
  private log: Action[] = [];
  private selectedCrane: CraneId = 'A';
  private pendingAction: Action | null = null;
  private replayMode = false;
  private replayActions: Action[] = [];
  private replayIndex = 0;
  private replayTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ctx: CanvasRenderingContext2D,
    private readonly canvas: HTMLCanvasElement,
    private readonly panels: AppPanels,
  ) {
    this.level = LEVELS[0]!;
    this.engine = new GameEngine(this.level);
    this.bind();
    this.paint();
  }

  loadLevel(id: string): void {
    this.stopReplay();
    this.level = getLevel(id);
    this.engine = new GameEngine(this.level);
    this.log = [];
    this.selectedCrane = 'A';
    this.pendingAction = null;
    this.paint();
  }

  // ------------------------------------------------------------- preview

  /**
   * Build a preview without touching the real engine: clone the state, run
   * the action through a throwaway engine, and diff the two states into
   * ghost marks. The check result drives the green/red conflict banner.
   */
  private previewAction(action: Action): Preview {
    const result = this.engine.check(action);
    const marks = this.ghostMarksFor(action, result);
    return { result, marks };
  }

  private ghostMarksFor(action: Action, result: CheckResult): GhostMark[] {
    const state = this.engine.getState();
    const marks: GhostMark[] = [];

    if (action.type === 'undo') {
      return marks;
    }
    if (!result.ok) {
      // Show where the blocked crane/box was trying to go.
      return this.blockedMarks(action, state);
    }

    const probe = new GameEngine(this.level, state);
    probe.apply(action);
    const next = probe.getState();

    for (const crane of Object.values(next.cranes)) {
      const before = state.cranes[crane.id]!;
      if (before.col !== crane.col) {
        marks.push({
          kind: 'crane',
          col: crane.col,
          rail: crane.rail,
          level: crane.level,
          label: `${crane.id}→${crane.col}`,
        });
      }
    }
    for (const box of Object.values(next.boxes)) {
      const before = state.boxes[box.id]!;
      if (before.col !== box.col || before.top !== box.top) {
        marks.push({
          kind: 'box',
          col: box.col,
          level: box.top,
          size: box.size,
          top: box.top,
          label: `${box.id}@${box.col}/L${box.top}`,
        });
      }
    }
    return marks;
  }

  private blockedMarks(action: Action, state: GameState): GhostMark[] {
    const marks: GhostMark[] = [];
    const craneId =
      action.type === 'move' || action.type === 'lift' || action.type === 'lower'
        ? action.crane
        : action.type === 'handover'
          ? action.to
          : 'A';
    const crane = state.cranes[craneId];
    if (!crane) return marks;

    if (action.type === 'move') {
      marks.push({
        kind: 'crane',
        col: crane.col + action.dir,
        rail: crane.rail,
        level: crane.level,
        label: '✕',
      });
      if (crane.carrying) {
        const box = state.boxes[crane.carrying]!;
        marks.push({
          kind: 'box',
          col: box.col + action.dir,
          size: box.size,
          top: box.top,
          level: box.top,
          label: '✕',
        });
      }
    } else if (action.type === 'syncMove') {
      for (const c of Object.values(state.cranes)) {
        marks.push({
          kind: 'crane',
          col: c.col + action.dir,
          rail: c.rail,
          level: c.level,
          label: '✕',
        });
      }
    } else {
      marks.push({
        kind: 'crane',
        col: crane.col,
        rail: crane.rail,
        level: crane.level,
        label: '✕',
      });
    }
    return marks;
  }

  // ------------------------------------------------------------- actions

  private queue(action: Action): void {
    if (this.replayMode) return;
    this.pendingAction = action;
    const preview = this.previewAction(action);
    this.panels.conflict.textContent = preview.result.ok
      ? '预览合法：回车或「执行」确认'
      : `拒绝原因 [${preview.result.reason}] ${preview.result.detail ?? ''}`;
    this.panels.conflict.className = preview.result.ok ? 'ok' : 'bad';
    this.paint(preview);
  }

  private executePending(): void {
    if (!this.pendingAction || this.replayMode) return;
    const action = this.pendingAction;
    const result = this.engine.apply(action);
    if (!result.ok) {
      // Failed commands never consume a turn and never enter the log.
      this.panels.conflict.textContent = `指令被拒绝：[${result.reason}] ${result.detail ?? ''}（步数未消耗）`;
      this.panels.conflict.className = 'bad';
      this.pendingAction = null;
      this.paint();
      return;
    }
    if (action.type !== 'undo') {
      this.log.push(action);
    } else {
      this.log.pop();
    }
    this.pendingAction = null;
    this.afterMutation();
  }

  private undo(): void {
    if (this.replayMode) return;
    const result = this.engine.check({ type: 'undo' });
    if (!result.ok) {
      this.panels.conflict.textContent = `无法撤销：${result.detail ?? ''}`;
      this.panels.conflict.className = 'bad';
      this.paint();
      return;
    }
    this.engine.apply({ type: 'undo' });
    this.log.pop();
    this.afterMutation();
  }

  private afterMutation(): void {
    const state = this.engine.getState();
    // Determinism guard: a fresh replay of the whole log must land on the
    // exact same state digest as the live engine.
    assertDeterministic(this.level, this.log, state);
    this.panels.conflict.textContent =
      state.status === 'solved'
        ? `关卡完成！共 ${state.turn} 步（摘要 ${stateDigest(state)}）`
        : `已执行，状态摘要 ${stateDigest(state)}`;
    this.panels.conflict.className = state.status === 'solved' ? 'ok solved' : 'ok';
    this.panels.log.value = encodeLog(this.log);
    this.paint();
  }

  // -------------------------------------------------------------- replay

  startReplay(text: string): void {
    let actions: Action[];
    try {
      actions = decodeLog(text);
    } catch (error) {
      this.panels.conflict.textContent = `回放日志解析失败：${(error as Error).message}`;
      this.panels.conflict.className = 'bad';
      return;
    }
    // Validate the whole log up front; throws if any step would be rejected.
    try {
      replay(this.level, actions);
    } catch (error) {
      this.panels.conflict.textContent = (error as Error).message;
      this.panels.conflict.className = 'bad';
      return;
    }
    this.stopReplay();
    this.replayMode = true;
    this.replayActions = actions;
    this.replayIndex = 0;
    this.engine = new GameEngine(this.level);
    this.panels.conflict.textContent = `回放开始：共 ${actions.length} 条指令`;
    this.panels.conflict.className = 'ok';
    this.paint();
    this.replayTimer = setInterval(() => this.replayStep(), 800);
  }

  private replayStep(): void {
    const action = this.replayActions[this.replayIndex];
    if (!action) {
      this.finishReplay();
      return;
    }
    const result = this.engine.apply(action);
    if (!result.ok) {
      this.stopReplay();
      this.panels.conflict.textContent = `回放中断于第 ${this.replayIndex} 步：${result.reason}`;
      this.panels.conflict.className = 'bad';
      this.paint();
      return;
    }
    this.replayIndex += 1;
    this.panels.replay.textContent = `回放 ${this.replayIndex}/${this.replayActions.length}`;
    this.paint();
    if (this.replayIndex >= this.replayActions.length) this.finishReplay();
  }

  private finishReplay(): void {
    this.stopReplay();
    const state = this.engine.getState();
    const result = replay(this.level, this.replayActions);
    const match = result.finalDigest === stateDigest(state);
    this.panels.conflict.textContent = `回放结束：摘要 ${result.finalDigest}，${result.solved ? '达成目标' : '未达成目标'}，确定性校验${match ? '通过' : '失败'}`;
    this.panels.conflict.className = match && result.solved ? 'ok solved' : 'bad';
  }

  private stopReplay(): void {
    if (this.replayTimer !== null) {
      clearInterval(this.replayTimer);
      this.replayTimer = null;
    }
    this.replayMode = false;
    this.panels.replay.textContent = '';
  }

  // ---------------------------------------------------------------- paint

  private paint(preview?: Preview): void {
    render(
      this.ctx,
      this.canvas.width,
      this.canvas.height,
      this.level,
      this.engine.getState(),
      preview,
    );
    this.panels.turn.textContent = String(this.engine.turn);
    this.panels.crane.textContent = this.selectedCrane;
    this.panels.replayMode.textContent = this.replayMode ? '（回放中）' : '';
  }

  // ---------------------------------------------------------------- input

  private bind(): void {
    const on = (id: string, handler: () => void) => {
      document.getElementById(id)?.addEventListener('click', handler);
    };
    on('btn-left', () => this.queue({ type: 'move', crane: this.selectedCrane, dir: -1 }));
    on('btn-right', () => this.queue({ type: 'move', crane: this.selectedCrane, dir: 1 }));
    on('btn-lift', () => this.queue({ type: 'lift', crane: this.selectedCrane }));
    on('btn-lower', () => this.queue({ type: 'lower', crane: this.selectedCrane }));
    on('btn-sync-left', () => this.queue({ type: 'syncMove', dir: -1 }));
    on('btn-sync-right', () => this.queue({ type: 'syncMove', dir: 1 }));
    on('btn-handover', () => {
      const to: CraneId = this.selectedCrane === 'A' ? 'B' : 'A';
      this.queue({ type: 'handover', from: this.selectedCrane, to });
    });
    on('btn-execute', () => this.executePending());
    on('btn-undo', () => this.undo());

    document.getElementById('crane-select')?.addEventListener('change', (event) => {
      this.selectedCrane = (event.target as HTMLSelectElement).value as CraneId;
      this.paint();
    });
    document.getElementById('level-select')?.addEventListener('change', (event) => {
      this.loadLevel((event.target as HTMLSelectElement).value);
    });
    on('btn-replay', () => {
      this.startReplay(this.panels.log.value || encodeLog(this.log));
    });
    on('btn-reset', () => this.loadLevel(this.level.id));

    window.addEventListener('keydown', (event) => {
      if ((event.target as HTMLElement)?.tagName === 'TEXTAREA') return;
      const keyMap: Record<string, Action> = {
        ArrowLeft: { type: 'move', crane: this.selectedCrane, dir: -1 },
        ArrowRight: { type: 'move', crane: this.selectedCrane, dir: 1 },
        ArrowUp: { type: 'lift', crane: this.selectedCrane },
        ArrowDown: { type: 'lower', crane: this.selectedCrane },
        q: { type: 'syncMove', dir: -1 },
        e: { type: 'syncMove', dir: 1 },
        h: {
          type: 'handover',
          from: this.selectedCrane,
          to: this.selectedCrane === 'A' ? 'B' : 'A',
        },
      };
      const action = keyMap[event.key];
      if (action) {
        event.preventDefault();
        this.queue(action);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        this.executePending();
      } else if (event.key === 'u' || event.key === 'Backspace') {
        event.preventDefault();
        this.undo();
      }
    });
  }
}

export interface AppPanels {
  conflict: HTMLElement;
  turn: HTMLElement;
  crane: HTMLElement;
  replay: HTMLElement;
  replayMode: HTMLElement;
  log: HTMLTextAreaElement;
}

// 游戏会话：在纯引擎之上管理控制栈、回合栈与操作日志。
// 重开与回放只依赖关卡数据和操作日志，不读取任何画面状态。
// 约定：每条日志在对应动作改变状态之前盖章（turn = 执行前回合），
// 因此回放时可直接用日志里的 turn 与当前回合逐条校验。

import { cloneState, commitTurn, createInitialState, planTurn, setSignal, setSwitch } from './engine.js';

export class GameSession {
  constructor(level) {
    this.level = level;
    this.state = createInitialState(level);
    this.controlStack = []; // 本回合已执行、尚未随回合提交的控制动作
    this.turnStack = []; // 每个已提交回合保存提交前快照，用于整回合撤销
    this.log = []; // 完整操作日志，回放的唯一输入
  }

  #record(entry) {
    this.log.push({ ...entry, turn: this.state.turn });
  }

  applyControl(kind, targetId, value) {
    const outcome = kind === 'switch'
      ? setSwitch(this.state, targetId, value)
      : setSignal(this.state, targetId, value);
    if (!outcome.ok) return outcome;
    if (!outcome.noop) {
      const previous = kind === 'switch'
        ? this.state.switchPositions.get(targetId)
        : this.state.signalStates.get(targetId);
      this.controlStack.push({ kind, targetId, previous });
      this.state = outcome.state;
      this.#record({ type: 'control', kind, targetId, value });
    }
    return { ok: true, state: this.state };
  }

  // 撤销最近一次控制动作（只在回合提交前有效）。
  undoControl() {
    const action = this.controlStack.pop();
    if (!action) return { ok: false, reason: 'nothing-to-undo', detail: '本回合没有可撤销的控制动作' };
    const outcome = action.kind === 'switch'
      ? setSwitch(this.state, action.targetId, action.previous)
      : setSignal(this.state, action.targetId, action.previous);
    if (!outcome.ok) return outcome;
    this.state = outcome.state;
    this.#record({ type: 'undo-control', kind: action.kind, targetId: action.targetId });
    return { ok: true, state: this.state };
  }

  previewTurn() {
    return planTurn(this.state);
  }

  commitTurn() {
    const plan = planTurn(this.state);
    const before = cloneState(this.state);
    this.#record({ type: 'turn', moves: plan.moves, waits: plan.waits });
    const { state, events } = commitTurn(this.state, plan);
    this.turnStack.push({ plan, before });
    this.controlStack = [];
    this.state = state;
    return { plan, events, state: this.state };
  }

  // 整回合撤销：恢复该回合提交前的完整快照（含当时岔道/信号位）。
  undoTurn() {
    const frame = this.turnStack.pop();
    if (!frame) return { ok: false, reason: 'nothing-to-undo', detail: '没有已提交的回合可撤销' };
    this.#record({ type: 'undo-turn' });
    this.state = cloneState(frame.before);
    this.controlStack = [];
    return { ok: true, state: this.state };
  }

  restart() {
    this.#record({ type: 'restart' });
    this.state = createInitialState(this.level);
    this.controlStack = [];
    this.turnStack = [];
    return this.state;
  }

  get won() {
    return this.state.vehicles.every((vehicle) => vehicle.finished);
  }
}

// 依据操作日志确定性重放；同一关卡 + 同一日志必然得到同一状态。
export function replay(level, log) {
  const session = new GameSession(level);
  for (const entry of log) {
    if (entry.turn !== session.state.turn) {
      throw new Error(`回放失败: 日志回合 ${entry.turn} 与当前回合 ${session.state.turn} 不一致`);
    }
    switch (entry.type) {
      case 'control':
        session.applyControl(entry.kind, entry.targetId, entry.value);
        break;
      case 'undo-control':
        session.undoControl();
        break;
      case 'turn':
        session.commitTurn();
        break;
      case 'undo-turn':
        session.undoTurn();
        break;
      case 'restart':
        session.restart();
        break;
      default:
        throw new Error(`回放失败: 未知日志类型 ${entry.type}`);
    }
  }
  return session;
}

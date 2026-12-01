import { createState, settleTurn } from './engine.js';

// 游戏会话：在纯结算引擎之上提供撤销、回放与存取。
// 每次操作前留快照（撤销用），同时记操作日志（回放 / 重复载入用）。
export class Game {
  constructor(level) {
    this.level = level;
    this.state = createState(level);
    this.history = [];
    this.log = [];
  }

  toggleGate(id) {
    if (this.state.status !== 'playing') return false;
    if (!(id in this.state.gates)) return false;
    this.history.push(structuredClone(this.state));
    this.state.gates[id] = !this.state.gates[id];
    this.log.push({ type: 'toggle', id });
    return true;
  }

  endTurn() {
    if (this.state.status !== 'playing') return false;
    this.history.push(structuredClone(this.state));
    settleTurn(this.level, this.state);
    this.log.push({ type: 'endTurn' });
    return true;
  }

  undo() {
    if (this.history.length === 0) return false;
    this.state = this.history.pop();
    this.log.pop();
    return true;
  }

  reset() {
    this.state = createState(this.level);
    this.history = [];
    this.log = [];
  }

  serialize() {
    return JSON.stringify({ log: this.log, state: this.state });
  }

  // 载入保存的局面：状态取自存档，历史由日志确定性重放重建（撤销仍可用）。
  static restore(level, payload) {
    const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
    const game = Game.replay(level, data.log);
    game.state = structuredClone(data.state);
    return game;
  }

  // 从初始局面按日志重放，得到完全一致的终局（引擎是确定性的）。
  static replay(level, log) {
    const game = new Game(level);
    for (const action of log) {
      if (action.type === 'toggle') game.toggleGate(action.id);
      else if (action.type === 'endTurn') game.endTurn();
    }
    return game;
  }
}

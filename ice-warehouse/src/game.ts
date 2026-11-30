import type {
  LevelDef,
  StaticLevel,
  GameState,
  TurnRecord,
  StepTrace,
} from './types.ts';
import { Direction } from './types.ts';
import { parseLevel, LEVELS } from './levels.ts';
import { advanceTurn, createInitialState, refreshMechanisms } from './engine.ts';

export interface ReplayFrame {
  state: GameState;
  step: StepTrace | null;
}

/**
 * 一局游戏的会话：负责关卡装载、回合历史、撤销与逐步回放。
 * 撤销恢复的是动作前的完整状态（含开关与门），做法是直接保存快照。
 */
export class GameSession {
  readonly level: StaticLevel;
  private history: TurnRecord[] = [];
  private current: GameState;

  constructor(def: LevelDef = LEVELS[0]) {
    this.level = parseLevel(def);
    this.current = createInitialState(this.level);
  }

  static loadAll(): StaticLevel[] {
    return LEVELS.map(parseLevel);
  }

  get state(): GameState {
    return this.current;
  }

  get turnRecords(): readonly TurnRecord[] {
    return this.history;
  }

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  /** 一次按键 = 一个回合；停稳前上层应锁定输入（busy 由 UI 层根据动画管理） */
  press(direction: Direction): TurnRecord {
    const before = structuredClone(this.current);
    const result = advanceTurn(this.level, this.current, direction);
    const record: TurnRecord = {
      before,
      direction,
      trace: result.trace,
      after: structuredClone(result.state),
      moved: result.moved,
    };
    this.history.push(record);
    this.current = result.state;
    return record;
  }

  /**
   * 撤销：回到上一回合动作前的完整状态。
   * 被撤销的回合从历史中移除，因此反复撤销可一路回到开局。
   */
  undo(): GameState {
    const last = this.history.pop();
    if (!last) return this.current;
    this.current = structuredClone(last.before);
    return this.current;
  }

  /** 重开本关：清空历史与胜利状态，回到关卡初始布局 */
  restart(): GameState {
    this.history = [];
    this.current = createInitialState(this.level);
    return this.current;
  }

  /**
   * 确定性逐步回放：从开局状态出发，按历史轨迹逐格重演。
   * 返回的每一帧都附带应用后的状态与对应单格事件，
   * UI 用固定逻辑节拍播放即可，与渲染帧率无关。
   */
  replayFrames(): ReplayFrame[] {
    let state = createInitialState(this.level);
    const frames: ReplayFrame[] = [{ state: structuredClone(state), step: null }];
    for (const turn of this.history) {
      for (const step of turn.trace) {
        if (step.kind === 'move') {
          if (step.actorId === state.player.id) {
            state.player.x = step.to.x;
            state.player.y = step.to.y;
          } else {
            const box = state.boxes.find((b) => b.id === step.actorId);
            if (!box) throw new Error(`回放失败：未知实体 ${step.actorId}`);
            box.x = step.to.x;
            box.y = step.to.y;
          }
        }
        // 每一单格事件后刷新机关，保证门/开关画面与当时一致
        refreshMechanisms(this.level, state);
        frames.push({ state: structuredClone(state), step });
      }
      // 一个回合的轨迹消费完，计数与胜利判定与现场推进保持一致
      state.turnCount += 1;
      state.won = this.level.goals.every((g) =>
        state.boxes.some((b) => b.x === g.x && b.y === g.y),
      );
      frames.push({ state: structuredClone(state), step: null });
    }
    return frames;
  }
}

/**
 * 输入引擎：维护多设备按住状态、状态栈与动作生命周期。
 *
 * 每次输入事件后按设备做一次 reconcile：
 *   1. 依据状态栈与覆盖层遮挡，筛选当前允许的绑定；
 *   2. 找出组合被全部按住的绑定；
 *   3. 应用组合优先规则（超集压制子集）与子集恢复策略（立即/等新按下）；
 *   4. 动作去重后输出触发/释放记录，并执行绑定声明的状态转换。
 */
import type {
  ActionRecord,
  Binding,
  InputConfig,
  InputEvent,
  InputUnit,
  StateTransition,
} from './types.ts';
import { SchmittAxis, unitKey } from './primitives.ts';
import { chordKeySet, isStrictSuperset } from './chords.ts';
import { bindingResumeMode, distinctAxisUnits } from './normalize.ts';

interface ActiveAction {
  bindingId: string;
  /** 仍能维持该动作的候选绑定（动作在，就不重复触发）。 */
  keepAlive: Set<string>;
}

interface DeviceRuntime {
  connected: boolean;
  buttons: Set<string>;
  axisTriggers: Map<string, SchmittAxis>;
  activeUnits: Set<string>;
  /** 上一轮 reconcile 中被压制的绑定 -> 压制者列表。 */
  prevSuppressed: Map<string, string[]>;
  /** waitForNewPress 模式下被锁住的绑定。 */
  locks: Set<string>;
  active: Map<string, ActiveAction>;
}

const MAX_TRANSITION_ROUNDS = 128;

export class InputEngine {
  private readonly config: InputConfig;
  private readonly devices = new Map<number, DeviceRuntime>();
  private stack: string[];
  private time = 0;

  constructor(config: InputConfig) {
    this.config = config;
    this.stack = [config.initialState];
  }

  getStateStack(): readonly string[] {
    return this.stack;
  }

  /** 某台设备当前处于激活状态的动作。 */
  getActiveActions(device: number): string[] {
    const d = this.devices.get(device);
    return d ? [...d.active.keys()].sort() : [];
  }

  /** 某台设备当前按住/激活的输入单元键（诊断用）。 */
  getActiveUnits(device: number): string[] {
    const d = this.devices.get(device);
    return d ? [...d.activeUnits].sort() : [];
  }

  private ensureDevice(device: number): DeviceRuntime {
    let d = this.devices.get(device);
    if (!d) {
      const axisTriggers = new Map<string, SchmittAxis>();
      for (const u of distinctAxisUnits(this.config)) {
        axisTriggers.set(unitKey(u), new SchmittAxis(u.activateThreshold, u.releaseThreshold));
      }
      d = {
        connected: false,
        buttons: new Set(),
        axisTriggers,
        activeUnits: new Set(),
        prevSuppressed: new Map(),
        locks: new Set(),
        active: new Map(),
      };
      this.devices.set(device, d);
    }
    return d;
  }

  /** 处理一条事件，返回本轮产生的动作记录。 */
  handle(event: InputEvent): ActionRecord[] {
    if (event.t < this.time) {
      throw new Error(`事件时间回退：上一条 t=${this.time}，收到 t=${event.t}`);
    }
    this.time = event.t;
    const d = this.ensureDevice(event.device);

    switch (event.type) {
      case 'connect':
        d.connected = true;
        return [];
      case 'disconnect':
        return this.disconnectDevice(event.device, d);
      case 'state':
        if (event.op === 'pop') this.applyTransition({ op: 'pop' });
        else this.applyTransition({ op: event.op, state: event.state! });
        return this.reconcileAll();
      case 'button': {
        if (!d.connected) throw new Error(`设备 ${event.device} 未连接，无法接收按键事件`);
        const existed = d.buttons.has(event.code);
        if (event.pressed) d.buttons.add(event.code);
        else d.buttons.delete(event.code);
        if (existed === event.pressed) return []; // 无边沿
        d.activeUnits = new Set(
          [...d.buttons].map((code) => unitKey({ kind: 'button', code })),
        );
        for (const [k, trig] of d.axisTriggers) if (trig.active) d.activeUnits.add(k);
        return this.reconcileAll();
      }
      case 'axis': {
        if (!d.connected) throw new Error(`设备 ${event.device} 未连接，无法接收轴事件`);
        if (event.value < -1 || event.value > 1) {
          throw new Error(`轴 ${event.axis} 的值 ${event.value} 超出 [-1, 1] 范围`);
        }
        let edge = false;
        for (const u of distinctAxisUnits(this.config)) {
          if (u.axis !== event.axis) continue;
          const trig = d.axisTriggers.get(unitKey(u));
          if (!trig) continue;
          const directed = u.direction * event.value;
          if (trig.update(directed)) {
            edge = true;
            if (trig.active) d.activeUnits.add(unitKey(u));
            else d.activeUnits.delete(unitKey(u));
          }
        }
        return edge ? this.reconcileAll() : [];
      }
    }
  }

  /** 导入整段回放，返回按时间排序的触发/释放记录。 */
  replay(events: InputEvent[]): ActionRecord[] {
    const sorted = [...events].sort((a, b) => a.t - b.t); // 稳定排序，同时间保持输入顺序
    const out: ActionRecord[] = [];
    for (const e of sorted) out.push(...this.handle(e));
    return out;
  }

  private disconnectDevice(device: number, d: DeviceRuntime): ActionRecord[] {
    const records: ActionRecord[] = [];
    for (const action of [...d.active.keys()].sort()) {
      records.push({ t: this.time, device, kind: 'release', action });
    }
    // 直接移除运行时：重连后是一份全新的按住状态，旧动作不会残留。
    this.devices.delete(device);
    // 其他设备的运行时完全不动；状态栈是全局 UI 状态，也不动。
    void d;
    return records;
  }

  /**
   * 绑定在当前状态栈中是否允许。
   * 资格规则：绑定的任一所属状态仍在栈中即有资格——覆盖层是叠加的，
   * 未被遮挡的下层动作继续有效。遮挡规则：栈中任一层的 blockedActions
   * 命中该动作即关闭它，例如 quickWheel 遮挡 move* 后摇杆只表示轮盘选择。
   */
  private isEligible(b: Binding): boolean {
    if (!b.states.some((s) => this.stack.includes(s))) return false;
    for (const stateName of this.stack) {
      const stateDef = this.config.states.find((s) => s.name === stateName);
      if (stateDef?.blockedActions?.includes(b.action)) return false;
    }
    return true;
  }

  private reconcileDevice(
    device: number,
    d: DeviceRuntime,
  ): { records: ActionRecord[]; pressTransitions: StateTransition[]; releaseTransitions: StateTransition[] } {
    const eligible = this.config.bindings.filter((b) => this.isEligible(b));
    const eligibleIds = new Set(eligible.map((b) => b.id));
    const satisfied = eligible.filter((b) => {
      const need = chordKeySet(b.chord);
      for (const k of need) if (!d.activeUnits.has(k)) return false;
      return true;
    });

    // 组合优先：被任意满足中的超集组合压制。
    const suppressedNow = new Map<string, string[]>();
    for (const b of satisfied) {
      const dominators = satisfied
        .filter((other) => other.id !== b.id && isStrictSuperset(other.chord, b.chord))
        .map((other) => other.id);
      if (dominators.length > 0) suppressedNow.set(b.id, dominators);
    }

    // 子集恢复策略与锁。
    for (const b of this.config.bindings) {
      if (!eligibleIds.has(b.id) || !satisfied.includes(b)) {
        d.locks.delete(b.id); // 离开允许状态或组合断开，重新武装
        continue;
      }
      if (suppressedNow.has(b.id)) continue; // 仍被组合按住，保持现状
      const wasSuppressed = d.prevSuppressed.has(b.id);
      if (!wasSuppressed) continue;
      const mode = bindingResumeMode(b, this.config);
      if (mode === 'waitForNewPress') d.locks.add(b.id);
      else d.locks.delete(b.id);
    }

    const candidates = satisfied.filter(
      (b) => !suppressedNow.has(b.id) && !d.locks.has(b.id),
    );

    // 动作去重：同一动作的多套按法只触发一次，任一候选仍按住就维持。
    const byAction = new Map<string, Binding[]>();
    for (const b of candidates) {
      const list = byAction.get(b.action) ?? [];
      list.push(b);
      byAction.set(b.action, list);
    }

    const records: ActionRecord[] = [];
    const pressTransitions: StateTransition[] = [];
    const releaseTransitions: StateTransition[] = [];
    // 先释放：没有任何候选能维持的已激活动作。
    for (const action of [...d.active.keys()].sort()) {
      const keepers = byAction.get(action);
      if (!keepers || keepers.length === 0) {
        const entry = d.active.get(action)!;
        const owner = this.config.bindings.find((b) => b.id === entry.bindingId);
        if (owner?.releaseTransition) releaseTransitions.push(owner.releaseTransition);
        d.active.delete(action);
        records.push({ t: this.time, device, kind: 'release', action });
      } else {
        d.active.get(action)!.keepAlive = new Set(keepers.map((b) => b.id));
      }
    }
    // 再触发：候选中存在尚未激活的动作。绑定按配置顺序决定首选按法。
    for (const [action, keepers] of byAction) {
      if (d.active.has(action)) continue;
      const chosen = keepers[0]!;
      d.active.set(action, { bindingId: chosen.id, keepAlive: new Set(keepers.map((b) => b.id)) });
      records.push({ t: this.time, device, kind: 'trigger', action, bindingId: chosen.id });
      if (chosen.transition) pressTransitions.push(chosen.transition);
    }

    d.prevSuppressed = suppressedNow;
    return { records, pressTransitions, releaseTransitions };
  }

  /**
   * 所有已连接设备依次 reconcile，并循环处理绑定触发/释放带来的状态转换。
   * 转换在一轮 reconcile 全部结束后统一应用，避免同一时刻出现
   * “先在旧栈释放、再在新栈触发”的瞬时伪记录。
   */
  private reconcileAll(): ActionRecord[] {
    const all: ActionRecord[] = [];
    let pendingPress: StateTransition[] = [];
    let pendingRelease: StateTransition[] = [];
    let rounds = 0;

    do {
      rounds++;
      if (rounds > MAX_TRANSITION_ROUNDS) {
        throw new Error('状态转换在 128 轮内未收敛，疑似存在自循环绑定');
      }
      for (const tr of [...pendingPress, ...pendingRelease]) this.applyTransition(tr);

      const roundPress: StateTransition[] = [];
      const roundRelease: StateTransition[] = [];
      const devices = [...this.devices.entries()]
        .filter(([, d]) => d.connected)
        .sort(([a], [b]) => a - b);
      for (const [device, d] of devices) {
        const result = this.reconcileDevice(device, d);
        all.push(...result.records);
        roundPress.push(...result.pressTransitions);
        roundRelease.push(...result.releaseTransitions);
      }
      pendingPress = roundPress;
      pendingRelease = roundRelease;
    } while (pendingPress.length > 0 || pendingRelease.length > 0);

    return all;
  }

  private applyTransition(tr: StateTransition): void {
    if (tr.op === 'push') {
      if (!tr.state) throw new Error('push 转换缺少目标状态');
      this.stack.push(tr.state);
    } else if (tr.op === 'replace') {
      if (!tr.state) throw new Error('replace 转换缺少目标状态');
      this.stack[this.stack.length - 1] = tr.state;
    } else {
      if (this.stack.length <= 1) throw new Error('状态栈只剩初始状态，不能再 pop');
      this.stack.pop();
    }
  }
}

/** 诊断辅助：列出一个单元的人类可读形式。 */
export function describeUnit(u: InputUnit): string {
  if (u.kind === 'button') return u.code;
  return `${u.axis}${u.direction === 1 ? '+' : '-'}(${u.activateThreshold}/${u.releaseThreshold})`;
}

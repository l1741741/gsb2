/**
 * 可读操作时间轴：命令记号、回合摘要、整局文本导出。
 * UI 侧栏、CLI 排查与测试断言都复用这里的格式化函数。
 */
import type { Command, GameEvent, GameState, WorldAction } from './types.js';
import { DIR_SYMBOL } from './types.js';

/** 单条世界动作的紧凑记号：↑ ↓ ← → 或「等」。 */
export function actionNotation(action: WorldAction): string {
  return action.kind === 'wait' ? '等' : DIR_SYMBOL[action.dir];
}

/** 命令的紧凑记号：移动方向、等待、↩步数。 */
export function commandNotation(command: Command): string {
  if (command.kind === 'rewind') return `↩${command.steps}`;
  return actionNotation(command);
}

export function commandLabel(command: Command): string {
  if (command.kind === 'rewind') return `倒走 ${command.steps} 步`;
  if (command.kind === 'wait') return '原地等待';
  const name: Record<string, string> = { up: '上', down: '下', left: '左', right: '右' };
  return `向${name[command.dir] ?? command.dir}移动`;
}

/** 把一个回合的事件压成一行短摘要（完整信息见事件 message）。 */
export function summarizeTurn(command: Command, events: readonly GameEvent[]): string {
  if (command.kind === 'rewind') {
    const spawned = events.find((e) => e.type === 'shadow-spawned');
    const id = spawned?.data?.shadowId;
    const len = spawned?.data?.scriptLength;
    return `↩ 倒走 ${command.steps} 步，影子 #${String(id ?? '?')} 诞生（脚本 ${String(len ?? 0)} 步）`;
  }
  const tags: string[] = [];
  for (const e of events) {
    switch (e.type) {
      case 'player-move':
        tags.push(`玩家${DIR_SYMBOL[e.data?.dir as keyof typeof DIR_SYMBOL] ?? ''}`);
        break;
      case 'player-wait':
        tags.push('玩家等待');
        break;
      case 'player-blocked':
        tags.push(`玩家被${e.data?.reason === 'door-closed' ? '门' : '墙'}挡`);
        break;
      case 'shadow-move':
        tags.push(`影#${String(e.data?.shadowId)}${DIR_SYMBOL[e.data?.dir as keyof typeof DIR_SYMBOL] ?? ''}`);
        break;
      case 'shadow-wait':
        tags.push(`影#${String(e.data?.shadowId)}等待`);
        break;
      case 'shadow-blocked':
        tags.push(`影#${String(e.data?.shadowId)}停留重试`);
        break;
      case 'shadow-script-end':
        tags.push(`影#${String(e.data?.shadowId)}就位常驻`);
        break;
      case 'switch-state':
        tags.push(`开关${String(e.data?.group).toUpperCase()}${e.data?.pressed ? '按下' : '松开'}`);
        break;
      case 'door-state':
        tags.push(`门${String(e.data?.group).toUpperCase()}${e.data?.open ? '开' : '关'}`);
        break;
      case 'door-held-occupied':
        tags.push(`门${String(e.data?.group).toUpperCase()}被占用保持开`);
        break;
      case 'level-complete':
        tags.push('通关');
        break;
      default:
        break;
    }
  }
  return tags.join(' · ');
}

/** 导出整局当前分支的可读时间轴文本（含每条事件说明）。 */
export function timelineText(state: GameState): string {
  const lines: string[] = [];
  lines.push(`【${state.level.name}】${state.level.id}`);
  lines.push(`倒走预算：${state.budgetUsed}/${state.budgetTotal}　当前回合：${state.turn}　状态：${state.status === 'won' ? '已通关' : '进行中'}`);
  lines.push('');
  if (state.timeline.length === 0) {
    lines.push('（还没有操作。方向键/WASD 移动，空格等待，R 倒走，N 重开。）');
    return lines.join('\n');
  }
  for (const entry of state.timeline) {
    lines.push(`T${String(entry.turn).padStart(2, '0')} [${commandNotation(entry.command)}] ${entry.summary}`);
    for (const event of entry.events) {
      lines.push(`      ${event.message}`);
    }
  }
  return lines.join('\n');
}

/** 把完整命令日志渲染成紧凑脚本串，例如 `→ → ↓ ↓ ↩2 → →`。 */
export function scriptText(commands: readonly Command[]): string {
  return commands.map(commandNotation).join(' ');
}

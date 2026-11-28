/** 把事件流转成可读的中文时间轴。 */

import { BLOCK_REASON_NAMES, type GameEvent } from './engine.ts';
import { DIR_NAMES, type Action, type Vec } from './types.ts';

const pos = (p: Vec) => `(${p.x},${p.y})`;

export function formatAction(a: Action): string {
  return a.type === 'wait' ? '等待' : `向${DIR_NAMES[a.dir]}移动`;
}

export function unitName(id: string): string {
  return id === 'player' ? '玩家' : id.replace(/^shadow#(\d+)$/, '影子#$1');
}

export function formatEvent(ev: GameEvent): string {
  switch (ev.type) {
    case 'action':
      return `行动：玩家${formatAction(ev.action)}`;
    case 'playerMove':
      return `玩家移动 ${pos(ev.from)} → ${pos(ev.to)}`;
    case 'playerWait':
      return `玩家停留在 ${pos(ev.at)}`;
    case 'playerBlocked':
      return `玩家被${BLOCK_REASON_NAMES[ev.reason]}挡住，停留在 ${pos(ev.at)}`;
    case 'shadowSpawn':
      return `影子#${ev.id} 出现在 ${pos(ev.at)}，脚本长度 ${ev.script.length}`;
    case 'shadowMove':
      return `影子#${ev.id} 移动 ${pos(ev.from)} → ${pos(ev.to)}`;
    case 'shadowWait':
      return `影子#${ev.id} 停留在 ${pos(ev.at)}`;
    case 'shadowBlocked':
      return `影子#${ev.id} 被${BLOCK_REASON_NAMES[ev.reason]}挡住，停留在 ${pos(ev.at)}（脚本照常推进）`;
    case 'shadowEnd':
      return `影子#${ev.id} 脚本结束，在 ${pos(ev.at)} 消失`;
    case 'switchPress':
      return `开关 ${ev.id} 被按下（${ev.by.map(unitName).join('、')}）`;
    case 'switchRelease':
      return `开关 ${ev.id} 被松开`;
    case 'doorOpen':
      return `门 ${ev.id} 打开`;
    case 'doorClose':
      return `门 ${ev.id} 关闭`;
    case 'doorClosedUnder':
      return `门 ${ev.id} 在${unitName(ev.unit)}脚下关闭（可走出，不可再走回）`;
    case 'rewind':
      return `⟲ 倒走：第 ${ev.from} 回合 → 第 ${ev.to} 回合（剩余预算 ${ev.rewindsLeft}）`;
    case 'rewindDenied':
      return `⟲ 倒走被拒绝：${ev.reason}`;
    case 'actionIgnored':
      return `指令被忽略：${ev.reason}`;
    case 'win':
      return `★ 玩家到达出口 ${pos(ev.at)}，通关！`;
  }
}

/** 完整时间轴：每行一个事件，带全局序号与回合号。 */
export function formatTimeline(events: GameEvent[]): string {
  return events
    .map((ev) => `#${String(ev.seq).padStart(3, '0')} T${ev.turn}  ${formatEvent(ev)}`)
    .join('\n');
}

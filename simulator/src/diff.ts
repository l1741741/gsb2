/**
 * 两份推演结果的并排对比：定位第一处不同的事件。
 */
import type { ResultDiff, SimEvent, SimResult } from './types.ts';

function describe(event: SimEvent | null): string {
  if (event === null) return '（该侧没有更多事件）';
  const target = event.candidateId ?? event.enemies.map((enemy) => enemy.typeId).join('+') ?? '';
  return `#${event.seq} tick=${event.tick} ${event.kind} 路线=${event.routeId} 目标=${target}`;
}

/**
 * 逐条比较事件，返回第一处差异。比较使用深比较，包含原因、限制快照等全部字段，
 * 因此同配置同种子的两次运行必然得到“无差异”。
 */
export function diffResults(left: SimResult, right: SimResult): ResultDiff {
  const count = Math.max(left.events.length, right.events.length);
  for (let index = 0; index < count; index += 1) {
    const leftEvent = left.events[index] ?? null;
    const rightEvent = right.events[index] ?? null;
    if (JSON.stringify(leftEvent) !== JSON.stringify(rightEvent)) {
      return {
        firstDifferenceIndex: index,
        left: leftEvent,
        right: rightEvent,
        message: `第一处差异位于事件下标 ${index}：左侧 [${describe(leftEvent)}]，右侧 [${describe(rightEvent)}]`,
      };
    }
  }
  return {
    firstDifferenceIndex: -1,
    left: null,
    right: null,
    message: `两份结果完全一致，共 ${left.events.length} 条事件`,
  };
}

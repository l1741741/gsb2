/** 动作的中文短描述（UI 按钮、回放时间线、测试日志共用）。 */
import type { Action, ActionKind, CraneId } from './types.ts';

export function craneName(id: CraneId): string {
  return id === 'A' ? '1 号机（蓝）' : '2 号机（橙）';
}

export function craneShort(id: CraneId): string {
  return id === 'A' ? '1号' : '2号';
}

export function kindLabel(kind: ActionKind): string {
  switch (kind) {
    case 'move':
      return '单机移动';
    case 'raise':
      return '吊钩升高';
    case 'lower':
      return '吊钩降低';
    case 'grab':
      return '挂钩抓取';
    case 'release':
      return '落放';
    case 'handover':
      return '交接';
    case 'syncMove':
      return '双机同步移动';
    case 'syncRaise':
      return '双机同步升高';
    case 'syncLower':
      return '双机同步降低';
    case 'syncRelease':
      return '双机同步落放';
  }
}

export function actionText(action: Action): string {
  switch (action.kind) {
    case 'move':
      return `${craneShort(action.crane)}沿轨${action.dx === 1 ? '右移' : '左移'} 1 格`;
    case 'raise':
      return `${craneShort(action.crane)}吊钩升高 1 级`;
    case 'lower':
      return `${craneShort(action.crane)}吊钩降低 1 级`;
    case 'grab':
      return `${craneShort(action.crane)}挂钩${action.boxId ? `抓取 ${action.boxId}` : '抓取吊点箱子'}`;
    case 'release':
      return `${craneShort(action.crane)}落放`;
    case 'handover':
      return `交接：${craneShort(action.from)} → ${craneShort(action.to)}`;
    case 'syncMove':
      return `双机同步${action.dx === 1 ? '右移' : '左移'} 1 格`;
    case 'syncRaise':
      return '双机同步升高';
    case 'syncLower':
      return '双机同步降低';
    case 'syncRelease':
      return '双机同步落放';
  }
}

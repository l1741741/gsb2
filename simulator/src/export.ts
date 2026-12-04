/**
 * 事件表导出：按时间顺序（tick 升序，同 tick 按事件序号）输出 CSV。
 * CSV 字段做标准转义（双引号包裹、内部双引号翻倍），可直接导入电子表格。
 */
import type { SimEvent, SimResult } from './types.ts';

const HEADERS = [
  'seq',
  'tick',
  'kind',
  'routeId',
  'windowId',
  'candidateId',
  'plannedTick',
  'deferCount',
  'enemies',
  'reasonCode',
  'reasonMessage',
  'limits',
];

function escapeCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatEnemies(event: SimEvent): string {
  return event.enemies
    .map((enemy) => `${enemy.typeId}x1#${enemy.instanceId}`)
    .join(';');
}

function formatLimits(event: SimEvent): string {
  return event.limits
    .map((limit) => `${limit.scope}:${limit.used}+${limit.required}/${limit.limit}${limit.ok ? '' : '!'}`)
    .join(';');
}

/** 导出为 CSV 字符串（含表头，首行 BOM 方便 Excel 识别 UTF-8）。 */
export function exportEventsCsv(result: SimResult): string {
  const ordered = [...result.events].sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  const rows = ordered.map((event) =>
    [
      String(event.seq),
      String(event.tick),
      event.kind,
      event.routeId,
      event.windowId,
      event.candidateId ?? '',
      String(event.plannedTick),
      String(event.deferCount),
      formatEnemies(event),
      event.reason?.code ?? '',
      event.reason?.message ?? '',
      formatLimits(event),
    ]
      .map(escapeCell)
      .join(','),
  );
  return `﻿${HEADERS.join(',')}\n${rows.join('\n')}\n`;
}

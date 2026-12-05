import type { BatchOutcome, FileResult, MigrationReport, SaveStatus } from './types.ts';

export const STATUS_LABEL: Record<SaveStatus, string> = {
  migrated: '✅ 升版成功',
  latest: '⏭️ 已是最新（仅校验，未重复发放）',
  review_required: '⚠️ 待人工核对（存在无解/多解引用，未导出升版档）',
  invalid: '❌ 坏档（无法解析或结构不符）',
};

const GAP_LABEL: Record<string, string> = {
  'ambiguous-quest': '任务映射多解',
  'missing-quest': '任务映射丢失',
  'ambiguous-checkpoint': '检查点映射多解',
  'missing-checkpoint': '检查点映射丢失',
  'merge-overflow': '合并溢出待领取',
  'unmapped-item': '道具无映射/对账不平',
  'latest-broken-ref': '最新档存在失效引用',
};

function stageText(r: MigrationReport): string {
  if (r.stages.length === 0) {
    return r.detectedVersion === 3 ? 'v3 最新档审计' : '无迁移阶段';
  }
  return r.stages.map((s) => `v${s.from}→v${s.to}`).join(' + ');
}

/** 把单份存档的报告渲染成适合终端阅读的中文文本。 */
export function formatReportText(result: FileResult): string {
  const r = result.report;
  const lines: string[] = [];
  lines.push('');
  lines.push('═'.repeat(72));
  lines.push(`存档：${result.displayName}   (${result.inputPath})`);
  lines.push(`版本：${r.detectedVersion === null ? '未知' : `v${r.detectedVersion}`} → v${r.targetVersion}   路径：${stageText(r)}`);
  lines.push(`结论：${STATUS_LABEL[r.status]}`);
  lines.push(
    `统计：任务 ${r.summary.sourceQuests}、检查点 ${r.summary.sourceCheckpoints}、道具种类 ${r.summary.sourceInventoryKinds}；` +
      `编号改写 ${r.summary.rewrites} 处；错误 ${r.summary.errors}、警告 ${r.summary.warnings}；` +
      `结果堆栈 ${r.summary.finalStacks} 堆、待领取记录 ${r.summary.finalPendingClaims} 条。`,
  );

  if (r.error) {
    lines.push('');
    lines.push('【错误详情】');
    lines.push(r.error.split('\n').map((l) => `  ${l}`).join('\n'));
    lines.push('');
    return lines.join('\n');
  }

  const inv = r.inventory;
  if (inv) {
    lines.push('');
    lines.push(`【背包对账】迁移约定：v2 材料栏总堆位 ${inv.capacity}；合并后按单堆上限拆堆，堆位不足进入 pendingClaims(merge_overflow)。`);
    for (const g of inv.groups) {
      const src = g.sources.map((s) => `${s.itemId}×${s.count}`).join(' + ');
      lines.push(
        `  · ${src}  ⇒  ${g.targetItemId}${g.targetName ? `（${g.targetName}）` : ''}` +
          `：合并总量 ${g.totalBefore}，单堆上限 ${g.stackMax}，理论拆堆 [${g.plannedStacks.join(', ')}]`,
      );
      lines.push(
        `      入包 ${g.placedQuantity}（${g.placedStacks.map((s) => `${s.id}×${s.count}`).join('，') || '无'}）；` +
          `待领取 ${g.pendingQuantity}${g.pendingClaimId ? `（记录 ${g.pendingClaimId}）` : ''}；总量守恒 ${g.conservationOk ? '✓' : '✗'}`,
      );
    }
    for (const c of inv.carriedPending) {
      lines.push(`  · 旧待领记录迁入：${c.itemId}×${c.count}（${c.id}，不占堆位）`);
    }
    lines.push(
      `  数量总账：旧背包总量 ${inv.quantityBefore} = 入包 ${inv.quantityInBag} + 溢出待领 ${inv.quantityOverflowPending}` +
        `（另带入旧待领 ${inv.quantityCarriedPending}）；守恒 ${inv.quantityConserved ? '✓' : '✗'}`,
    );
  }

  if (r.gaps.length > 0) {
    lines.push('');
    lines.push(`【缺口明细 / 影响（${r.gaps.length} 项）】`);
    r.gaps.forEach((g, i) => {
      lines.push(`  ${i + 1}. [${GAP_LABEL[g.gapType] ?? g.gapType}] ${g.subject}`);
      lines.push(`     情况：${g.detail}`);
      lines.push(`     影响：${g.impact}`);
    });
  } else {
    lines.push('');
    lines.push('【缺口明细】无：所有编号引用均可解析，数量全部落账。');
  }

  if (r.rewrites.length > 0) {
    lines.push('');
    lines.push(`【编号改写明细（${r.rewrites.length} 处）】`);
    for (const w of r.rewrites) {
      lines.push(`  [${w.stage ?? '?'}] ${w.path}: ${w.from} → ${w.to}  (${w.rule}/${w.kind})`);
    }
  }

  if (r.status === 'review_required') {
    lines.push('');
    lines.push('处置：确认导出时本档不会写入 saves/，仅在 reports/ 生成同名报告；请关卡组按上述缺口补充/选择映射后重跑。');
  }
  if (r.status === 'latest') {
    lines.push('');
    lines.push('处置：输入已是最新合法版，仅做结构与引用审计，不执行任何迁移或奖励发放；重复运行结果不变。');
  }
  lines.push('');
  return lines.join('\n');
}

/** 批处理汇总表（终端）。 */
export function formatBatchText(outcome: BatchOutcome, mode: 'preview' | 'export'): string {
  const s = outcome.summary;
  const lines: string[] = [];
  lines.push('');
  lines.push('╔' + '═'.repeat(70) + '╗');
  lines.push(`║ 存档升版批次${mode === 'preview' ? '预览（未写任何文件）' : '导出完成'}：共 ${s.total} 份`);
  lines.push(
    `║  升版成功 ${s.migrated}　已是最新 ${s.latest}　待核对 ${s.reviewRequired}　坏档 ${s.invalid}` +
      (mode === 'export' ? `　写出存档 ${s.savesWritten} / 报告 ${s.reportsWritten}` : ''),
  );
  lines.push('╚' + '═'.repeat(70) + '╝');
  for (const r of outcome.results) {
    const tag = r.report.status === 'migrated' ? 'MIGRATED'
      : r.report.status === 'latest' ? 'LATEST  '
      : r.report.status === 'review_required' ? 'REVIEW  '
      : 'INVALID ';
    let extra: string;
    if (r.report.status === 'review_required') {
      extra = `缺口 ${r.report.gaps.length} 项（见 reports/${r.baseName}.report.json）`;
    } else if (r.report.status === 'invalid') {
      const errLines = (r.report.error ?? '').split('\n');
      const firstDetail = errLines.find((l) => l.trimStart().startsWith('- ')) ?? errLines[0] ?? '';
      extra = firstDetail.replace(/^\s*-\s*/, '').slice(0, 70);
    } else {
      extra = `改写 ${r.report.summary.rewrites} 处`;
    }
    lines.push(`  [${tag}] ${r.baseName}  —  ${extra}`);
  }
  if (mode === 'export' && outcome.outDir) {
    lines.push('');
    lines.push(`输出目录：${outcome.outDir}`);
    lines.push('  saves/   干净升版/最新档（可直接带进新版本）');
    lines.push('  reports/ 每份存档的完整核对报告（含缺口明细）');
    lines.push('  summary.json 批次汇总');
  }
  lines.push('');
  return lines.join('\n');
}

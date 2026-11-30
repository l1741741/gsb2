// 人类可读的中文报告（JSON 输出直接在 CLI 里组装）。

function fmtDb(db) {
  if (!Number.isFinite(db)) return '  -inf dBFS';
  const sign = db >= 0 ? '+' : '';
  return `${sign}${db.toFixed(1)} dBFS`;
}

function fmtSec(sec) {
  return `${sec.toFixed(3)}s`;
}

function positionLabel(index, sourceOrder) {
  if (!sourceOrder) return '未知';
  return sourceOrder[index] ?? '未知';
}

export function formatLayout(layout) {
  const lines = [];
  lines.push(`布局状态：${layout.status}`);
  lines.push(`说明：${layout.note}`);
  if (layout.order) {
    lines.push(`按位序声道：${layout.order.map((t, i) => `[${i}]=${t}`).join(' ')}`);
  }
  if (layout.channelMask !== null) {
    lines.push(`声道掩码：0x${layout.channelMask.toString(16).padStart(8, '0')}`);
  }
  if (layout.unknownBits.length) {
    lines.push(`未识别掩码位：${layout.unknownBits.join(', ')}`);
  }
  return lines;
}

export function formatAnalysis(result, sourceOrder) {
  const lines = [];
  lines.push(
    `文件：${result.numChannels} 声道 / ${result.sampleRate} Hz / ${result.durationSec.toFixed(3)}s（${result.numFrames} 帧）` +
      (result.floatSamples ? ' / IEEE float' : ' / 整数 PCM'),
  );
  lines.push(
    `静音判定阈值：峰值 ≤ ${result.silenceDb} dBFS；长静音最短时长：${result.minSilenceSec}s`,
  );
  lines.push('');
  lines.push('每声道电平：');
  lines.push('  序号  位置   峰值          RMS           长静音区段');
  for (const ch of result.channels) {
    const runs = ch.silenceRuns.length
      ? ch.silenceRuns
          .map((r) => `${fmtSec(r.startSec)}–${fmtSec(r.endSec)}（${fmtSec(r.durationSec)}）`)
          .join('；')
      : '-';
    lines.push(
      `  ${String(ch.index).padStart(2)}    ${positionLabel(ch.index, sourceOrder).padEnd(5)} ` +
        `${fmtDb(ch.peakDb).padEnd(12)}  ${fmtDb(ch.rmsDb).padEnd(12)}  ${runs}`,
    );
    if (ch.fullySilent) {
      lines.push(
        `        └─ 全轨静音：只说明该声道无信号，不能据此认定它是 LFE/低音或任何其它位置`,
      );
    }
  }

  lines.push('');
  lines.push('声道对相关系数（仅作人工核对线索，不参与自动判定）：');
  for (const c of result.correlations) {
    const r = c.r === null ? 'n/a' : c.r.toFixed(3);
    lines.push(`  [${c.a}] ↔ [${c.b}]  r=${r}  ${c.hint}`);
  }
  return lines;
}

export function formatPlan(plan, sourceOrder, declaredBy) {
  const lines = [];
  lines.push(`映射依据：${declaredBy}`);
  if (sourceOrder) {
    lines.push(`源声道声明：${sourceOrder.map((t, i) => `[${i}]=${t}`).join(' ')}`);
  }
  lines.push(`目标布局：${plan.targetName}（掩码 0x${plan.targetMask.toString(16).padStart(8, '0')}）`);
  lines.push('导出声道顺序（输出序号 = 目标位置 ← 源文件序号）：');
  plan.assignment.forEach((a, outIndex) => {
    lines.push(`  输出[${outIndex}] ${a.token.padEnd(4)} ← 源[${a.sourceIndex}]`);
  });
  return lines;
}

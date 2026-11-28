import { fmtDuration, formatDbfs, table } from './format.js';

/**
 * Render inspection output for a file.  All decisions that affect the
 * programme are printed here; nothing is inferred silently.
 */
export function renderInspection({ file, header, plan, analysis, hints }) {
  const lines = [];
  const format = header.format;

  lines.push(`文件: ${file}`);
  lines.push(`大小: ${header.byteLength} 字节`);
  lines.push(
    `格式: ${format.encodingName} ${format.bitsPerSample}-bit, ${format.channels} 声道, ${format.sampleRate} Hz, `
    + `blockAlign ${format.blockAlign}, ${header.frames} 采样帧 (${fmtDuration(header.frames / format.sampleRate)})`,
  );
  lines.push(`块: ${header.chunks.map((chunk) => `${chunk.id.trim()}@${chunk.offset}(${chunk.size})`).join(' ')}`);

  // Layout status is the most important line: never bury it.
  if (plan.layoutStatus === 'declared') {
    lines.push(`布局: 已声明 ${plan.declaredLayout.join(',')}（来自 WAVE_FORMAT_EXTENSIBLE channel mask 0x${format.channelMask.toString(16)}）`);
  } else if (plan.layoutStatus === 'provided') {
    if (plan.declaredLayout) {
      lines.push(`布局: 文件声明为 ${plan.declaredLayout.join(',')}；本报告采用操作者提供的核对映射（见下）`);
    } else {
      lines.push('布局: 未知（文件未声明）；已由操作者显式提供映射');
    }
  } else {
    lines.push(`布局: 未知 ✗  ${plan.layoutReason}`);
    lines.push('  提示: 不带布局标签的文件不能按“六个声道”默认顺序处理；请用 --mapping 显式声明每个声道实际承载的声道。');
  }

  if (plan.mapping) {
    lines.push(`核对映射: ${plan.mapping.map((entry) => `${entry.channel}->${entry.target}`).join(', ')}`);
    lines.push(`导出布局: ${plan.mapping.slice().sort((a, b) => a.channel - b.channel).map((entry) => entry.target).join(',')}`);
    for (const entry of plan.mapping) {
      const declared = plan.declaredLayout ? plan.declaredLayout[entry.channel] : null;
      if (declared && declared !== entry.target) {
        lines.push(`  注意: 声道 ${entry.channel} 文件声明为 ${declared}，核对后实际为 ${entry.target}；导出按核对结果写入。`);
      }
    }
  } else if (plan.mappingError) {
    lines.push(`映射错误: [${plan.mappingError.code}] ${plan.mappingError.message}`);
  }

  for (const blocker of plan.blockers) lines.push(`阻塞: ${blocker}`);
  if (header.warnings.length) {
    for (const warning of header.warnings) lines.push(`警告: ${warning}`);
  }
  if (header.info.length) {
    const comment = header.info.find((entry) => entry.id === 'ICMT');
    if (comment) lines.push(`备注: ${comment.value}`);
  }

  lines.push('');
  lines.push(renderChannelTable(analysis));

  if (hints) {
    lines.push('');
    lines.push('相关系数（线索）:');
    const headerLabels = plan.mapping
      ? plan.mapping.map((entry) => entry.target)
      : Array.from({ length: format.channels }, (_, index) => `#${index}`);
    lines.push(`  ${''.padEnd(6)}${headerLabels.map((label) => label.padStart(8)).join('')}`);
    for (let i = 0; i < hints.matrix.length; i += 1) {
      const row = hints.matrix[i].map((value) => (value === null ? '   --   ' : value.toFixed(3).padStart(8))).join('');
      lines.push(`  ${headerLabels[i].padEnd(6)}${row}`);
    }
    if (hints.pairs.length) {
      for (const pair of hints.pairs) {
        lines.push(`  ${headerLabels[pair.a]} ↔ ${headerLabels[pair.b]}: r=${pair.correlation.toFixed(3)}, lag=${pair.lagMs.toFixed(2)} ms`);
      }
    } else {
      lines.push('  没有超过阈值的相关对。');
    }
    if (hints.polarity && hints.polarity.length) {
      lines.push('反相线索（需试听确认，不会自动改正）:');
      for (const pair of hints.polarity) {
        lines.push(`  ${headerLabels[pair.a]} ↔ ${headerLabels[pair.b]}: r=${pair.correlation.toFixed(3)}，可能其中一路反相（工具不会自动改正）。`);
      }
    }
    lines.push(`  ${hints.hintNote}`);
  }

  lines.push('');
  lines.push(renderSilenceDetail(analysis));

  if (!plan.exportable) {
    lines.push('');
    lines.push('结论: 未生成任何导出。布局未知或映射无效时工具拒绝写回，避免猜一个顺序。');
  }
  return lines.join('\n');
}

export function renderChannelTable(analysis) {
  const rows = [];
  for (const channel of analysis.channels) {
    rows.push({
      声道: channel.index,
      '峰值 dBFS': formatDbfs(channel.peakDbfs),
      峰值位置: channel.peakSeconds === null ? '--' : `${channel.peakSeconds.toFixed(3)}s`,
      'RMS dBFS': formatDbfs(channel.rmsDbfs),
      波峰因数: channel.crestDbfs === null ? '--' : `${channel.crestDbfs.toFixed(1)} dB`,
      削波帧: channel.clipFrames,
      静音段: channel.silentRegions.length,
      最长静音: channel.silentRegions.length
        ? `${Math.max(...channel.silentRegions.map((region) => region.durationSeconds)).toFixed(2)}s`
        : '--',
    });
  }
  return table(rows, ['声道', '峰值 dBFS', '峰值位置', 'RMS dBFS', '波峰因数', '削波帧', '静音段', '最长静音']);
}

export function renderSilenceDetail(analysis) {
  const lines = ['长静音区段（阈值 ' + formatDbfs(analysis.settings.silenceDbfs) + ' dBFS，最短 ' + analysis.settings.silenceMinSeconds + 's）:'];
  let any = false;
  for (const channel of analysis.channels) {
    if (!channel.silentRegions.length) continue;
    any = true;
    for (const region of channel.silentRegions) {
      const kind = region.exactZero ? '数字零' : '低于阈值';
      lines.push(
        `  声道 ${channel.index}: ${region.startSeconds.toFixed(3)}s – ${region.endSeconds.toFixed(3)}s `
        + `(${region.durationSeconds.toFixed(2)}s, ${kind})`,
      );
    }
  }
  if (!any) lines.push('  没有超过最短时长阈值的静音段。');
  const fullySilent = analysis.channels.filter((channel) => channel.activeFrames === 0).map((channel) => channel.index);
  if (fullySilent.length) {
    lines.push(`  整段静音的声道: ${fullySilent.join(', ')} —— 静音不能作为认定低音/LFE 的依据，请按布局或人工核对确定角色。`);
  }
  return lines.join('\n');
}

export function renderPlan(plan, header) {
  const lines = [];
  lines.push(`布局状态: ${plan.layoutStatus}`);
  if (plan.declaredLayout) lines.push(`文件声明布局: ${plan.declaredLayout.join(',')}`);
  if (plan.mapping) {
    lines.push('核对映射:');
    for (const entry of plan.mapping) {
      lines.push(`  ${entry.channel}: ${entry.target}${entry.source && entry.source !== entry.target ? `（文件声明为 ${entry.source}）` : ''}`);
    }
  }
  if (plan.mappingError) lines.push(`映射错误 [${plan.mappingError.code}]: ${plan.mappingError.message}`);
  for (const blocker of plan.blockers) lines.push(`阻塞: ${blocker}`);
  lines.push(`能否导出: ${plan.exportable ? '可以' : '不可以'}`);
  if (header.warnings.length) for (const warning of header.warnings) lines.push(`警告: ${warning}`);
  return lines.join('\n');
}

export function renderExportSummary({ file, out, result, sourceMd5, outputMd5, problems, sourceUnchanged, declaredDifferences = [] }) {
  const lines = [
    `源文件: ${file} (md5 ${sourceMd5})`,
    `导出副本: ${out} (md5 ${outputMd5})`,
    `映射: ${result.mapping.map((entry) => `${entry.channel}->${entry.target}`).join(', ')}`,
    `输出布局: ${result.outputLabels.join(',')}`,
    `原样保留: ${result.encoding} ${result.bitsPerSample}-bit, ${result.sampleRate} Hz, ${result.frames} 帧（源 ${result.sourceFrames} 帧）`,
    `字节: 源 ${result.sourceBytes} -> 输出 ${result.outputBytes}`,
    `源文件未改动: ${sourceUnchanged ? '是（MD5 与导出前一致）' : '否'}`,
    `自检: ${problems.length ? '失败' : '通过'}（逐帧逐字节比对输出声道与源声道）`,
  ];
  for (const difference of declaredDifferences) {
    lines.push(`注意: 声道 ${difference.channel} 文件声明为 ${difference.declared}，核对后实际为 ${difference.verified}；副本按核对结果写入。`);
  }
  if (problems.length) for (const problem of problems) lines.push(`  自检问题: ${problem}`);
  return lines.join('\n');
}

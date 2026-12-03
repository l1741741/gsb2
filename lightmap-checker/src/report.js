// 可读导出：逐顶点 CSV（Excel/Numbers 可直接打开，带 BOM）与 Markdown 检查报告。

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function mdCell(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

const CSV_HEADER = [
  'instanceId', 'moduleId', 'label', 'instanceStatus', 'sheetNumber', 'packRotationDeg',
  'vertexId', 'originalUvU', 'originalUvV', 'lightmapU', 'lightmapV', 'atlasX', 'atlasY',
  'densityTargetTpm', 'densityMeasuredTpm', 'densityDeviationPct', 'densityStatus',
];

/** 逐顶点扁平 CSV：两个同源实例各自独立成行集合；原始 UV 与新 UV 并排留档。 */
export function renderCsv(result) {
  const rows = [CSV_HEADER.join(',')];
  for (const rec of result.instances) {
    const d = rec.density;
    for (const v of rec.vertices) {
      rows.push([
        rec.instanceId,
        rec.moduleId,
        rec.label,
        rec.status,
        rec.sheetNumber ?? '',
        rec.packRotationDeg ?? '',
        v.vertexId,
        v.originalUv ? v.originalUv[0] : '',
        v.originalUv ? v.originalUv[1] : '',
        v.lightmapUv ? v.lightmapUv[0] : '',
        v.lightmapUv ? v.lightmapUv[1] : '',
        v.atlasPixel ? v.atlasPixel[0] : '',
        v.atlasPixel ? v.atlasPixel[1] : '',
        d?.targetTpm ?? '',
        d?.measuredTpm ?? '',
        d?.deviationPct ?? '',
        d?.status ?? '',
      ].map(csvCell).join(','));
    }
  }
  return `﻿${rows.join('\r\n')}\r\n`; // 开头 U+FEFF BOM，便于 Excel 识别 UTF-8
}

function statusText(status) {
  if (status === 'pass') return '✅ 合格';
  if (status === 'fail') return '❌ 超差';
  return status;
}

function issueLevelText(level) {
  return level === 'error' ? '❌ 错误' : '⚠️ 警告';
}

function renderVertexTable(rec) {
  const lines = [];
  lines.push(`#### ${rec.instanceId} — ${rec.label ?? ''}（模块 ${rec.moduleId}）`);
  if (rec.status !== 'placed') {
    lines.push('');
    lines.push(`> 该实例未排下（${rec.unplacedReason}），无新 UV；原始顶点 UV 仍随数据保留。`);
    lines.push('');
    return lines.join('\n');
  }
  lines.push('');
  lines.push(`图幅编号 **#${rec.sheetNumber}**；排样旋转 **${rec.packRotationDeg}°**；内容盒 ` +
    `x=${rec.contentRect.x}, y=${rec.contentRect.y}, ${rec.contentRect.width}×${rec.contentRect.height} 纹素。`);
  lines.push('');
  lines.push('| 顶点 | 原始 UV（角色/材质继续使用，原值保留） | 新光照 UV (u, v) | 图集像素 (x, y，y 向下) |');
  lines.push('| --- | --- | --- | --- |');
  for (const v of rec.vertices) {
    const orig = v.originalUv ? `(${v.originalUv[0]}, ${v.originalUv[1]})` : '（缺失）';
    const lm = v.lightmapUv ? `(${v.lightmapUv[0]}, ${v.lightmapUv[1]})` : '—';
    const px = v.atlasPixel ? `(${v.atlasPixel[0]}, ${v.atlasPixel[1]})` : '—';
    lines.push(`| ${mdCell(v.vertexId)} | ${mdCell(orig)} | ${mdCell(lm)} | ${mdCell(px)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderMarkdown(result) {
  const { config, summary } = result;
  const lines = [];
  const now = result.generatedAt ? new Date(result.generatedAt).toLocaleString('zh-CN', { hour12: false }) : '';

  lines.push('# 光照图 UV 排布检查报告');
  lines.push('');
  lines.push(`- 输入文件：\`${result.inputName}\``);
  lines.push(`- 生成时间：${now}`);
  lines.push('- 工具：`lightmap-checker`（离线、零第三方依赖；本报告由检查器自动生成）');
  lines.push('- UV 约定：新光照 UV 原点在图幅左下，`u = x / 图宽`，`v = 1 - y / 图高`；图集像素坐标原点在左上、y 向下。');
  lines.push('');

  // 1. 结论
  lines.push('## 1. 检查结论');
  lines.push('');
  lines.push('| 项目 | 结果 |');
  lines.push('| --- | --- |');
  lines.push(`| 图幅规格 | ${config.atlasWidth}×${config.atlasHeight} 纹素，张数上限 ${config.maxSheets}，实际使用 ${summary.sheetUsedCount} 张 |`);
  lines.push(`| 目标密度 | ${config.texelsPerMeter} 纹素/米，容差 ±${(config.densityTolerance * 100).toFixed(0)}%，间隔 ${config.paddingTexels} 纹素 |`);
  lines.push(`| 模块 / 实例 | ${summary.validModuleCount}/${summary.moduleCount} 个模块有效；${summary.placedCount} 个实例已排下，${summary.unplacedCount} 个未排下，${summary.blockedCount} 个实例因输入错误被阻断 |`);
  lines.push(`| 密度超差 | ${summary.densityFailCount} 个实例 |`);
  lines.push(`| 输入问题 | 错误 ${summary.errorIssueCount} 条，警告 ${summary.warningIssueCount} 条 |`);
  lines.push('');

  const attention = [];
  if (summary.unplacedCount > 0) attention.push(`${summary.unplacedCount} 个实例超过图幅容量未排下（见第 6 节）`);
  if (summary.densityFailCount > 0) attention.push(`${summary.densityFailCount} 个实例密度超差（见第 5 节，可在预览密度表中点击定位）`);
  if (summary.errorIssueCount > 0) attention.push(`${summary.errorIssueCount} 条输入错误（零面积/对应关系不全等，见第 7 节）`);
  if (attention.length === 0) {
    lines.push('✅ 全部检查通过：所有有效实例均已排下，密度在容差内，输入无错误。');
  } else {
    lines.push('⚠️ 仍需处理：');
    for (const a of attention) lines.push(`- ${a}`);
  }
  lines.push('');
  lines.push('> 排样器对每个图块只做「按每米纹素数取整 + 整体统一比例映射 + 刚体旋转/平移」，');
  lines.push('> 不会为节省位置对任何图块做非等比拉长，也不会压缩未排下的块；未排下对象逐条列明。');
  lines.push('');

  // 2. 配置
  lines.push('## 2. 排布参数');
  lines.push('');
  lines.push('| 参数 | 值 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| texelsPerMeter | ${config.texelsPerMeter} | 每米目标纹素数 |`);
  lines.push(`| atlasWidth / atlasHeight | ${config.atlasWidth} / ${config.atlasHeight} | 单张图幅像素尺寸 |`);
  lines.push(`| maxSheets | ${config.maxSheets} | 图幅张数上限 |`);
  lines.push(`| paddingTexels | ${config.paddingTexels} | 轮廓与轮廓、轮廓与图幅边缘之间的最小净间隔 |`);
  lines.push(`| integerAlign | ${config.integerAlign} | 内容盒按整数纹素取整、原点对齐整数纹素 |`);
  lines.push(`| allowRotation | ${config.allowRotation} | 排样允许 90° 旋转（顶点按同一刚体变换对应） |`);
  lines.push(`| densityTolerance | ${config.densityTolerance} | 密度偏差容差（相对值） |`);
  lines.push('');

  // 3. 图幅占用
  lines.push('## 3. 图幅占用');
  lines.push('');
  if (result.sheets.length === 0) {
    lines.push('没有生成任何图幅。');
  } else {
    lines.push('| 图幅 | 岛屿数 | 内容外接范围 (x 最大, y 最大) | 内容盒面积占比 |');
    lines.push('| --- | --- | --- | --- |');
    for (const s of result.sheets) {
      const u = s.summary;
      lines.push(`| #${u.sheetNumber} | ${u.islandCount} | ${u.usedWidth}, ${u.usedHeight} | ${(u.areaUsage * 100).toFixed(1)}% |`);
    }
  }
  lines.push('');

  // 4. 实例排样摘要
  lines.push('## 4. 实例排样与密度摘要');
  lines.push('');
  lines.push('| 实例 ID | 模块 | 图幅 | 旋转 | 内容盒 w×h | 实测纹素/米 | 偏差 | 密度 | 状态 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const rec of result.instances) {
    const d = rec.density;
    if (rec.status === 'placed') {
      lines.push(
        `| ${mdCell(rec.instanceId)} | ${mdCell(rec.moduleId)} | #${rec.sheetNumber} | ${rec.packRotationDeg}° | ` +
        `${rec.contentRect.width}×${rec.contentRect.height} | ${d.measuredTpm} | ${d.deviationPct > 0 ? '+' : ''}${d.deviationPct}% | ` +
        `${statusText(d.status)} | 已排下 |`,
      );
    } else {
      const u = result.unplaced.find((x) => x.instanceId === rec.instanceId);
      lines.push(
        `| ${mdCell(rec.instanceId)} | ${mdCell(rec.moduleId)} | — | — | — | ${d?.measuredTpm ?? '—'} | ` +
        `${d ? `${d.deviationPct > 0 ? '+' : ''}${d.deviationPct}%` : '—'} | ${d ? statusText(d.status) : '—'} | ❌ ${u?.reason ?? rec.unplacedReason} |`,
      );
    }
  }
  lines.push('');

  // 5. 密度检查
  lines.push('## 5. 密度检查（可定位超差图块）');
  lines.push('');
  lines.push('密度按导出 UV 对应的纹素跨度与声明实际尺寸核算；在 `preview.html` 右侧密度表点击任意行，');
  lines.push('画布会切换到对应图幅并放大定位该图块（红色描边）。');
  lines.push('');
  const fails = result.density.filter((d) => d.status === 'fail');
  if (result.density.length === 0) {
    lines.push('（无有效实例可核算密度）');
  } else {
    lines.push('| 实例 | 模块 | 目标 | 实测(统一) | X 轴 | Y 轴 | 最大偏差 | 结论 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const d of result.density) {
      lines.push(
        `| ${mdCell(d.instanceId)} | ${mdCell(d.moduleId)} | ${d.targetTpm} | ${d.measuredTpm} | ` +
        `${d.measuredAxis.x} | ${d.measuredAxis.y} | ${d.worstDeviationPct}% | ${statusText(d.status)} |`,
      );
    }
    lines.push('');
    if (fails.length > 0) {
      lines.push('### 超差明细与处理建议');
      lines.push('');
      for (const d of fails) {
        lines.push(`- **${d.instanceId}（模块 ${d.moduleId}）**：${mdCell(d.cause)}`);
        lines.push(`  - 建议：${mdCell(d.suggestion)}`);
      }
      lines.push('');
    } else {
      lines.push('所有实例密度均在容差内。');
      lines.push('');
    }
  }

  // 6. 未排下
  lines.push('## 6. 未排下图块');
  lines.push('');
  if (result.unplaced.length === 0) {
    lines.push('所有有效实例均在图幅张数上限内排下。');
  } else {
    lines.push('| 实例 ID | 模块 | 原因代码 | 说明 | 建议 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const u of result.unplaced) {
      const suggestion = u.reason === 'sheet-capacity'
        ? '提高 maxSheets 或 atlasWidth/Height、降低 texelsPerMeter、或拆分该批次后重新检查'
        : '该图块内容盒本身超过单张图幅可用区：增大图幅或降低该模块密度';
      lines.push(`| ${mdCell(u.instanceId)} | ${mdCell(u.moduleId)} | \`${u.reason}\` | ${mdCell(u.detail)} | ${mdCell(suggestion)} |`);
    }
  }
  lines.push('');

  // 7. 输入问题
  lines.push('## 7. 输入校验问题');
  lines.push('');
  if (result.issues.length === 0) {
    lines.push('输入数据未发现问题。');
  } else {
    lines.push('| 级别 | 代码 | 对象 | 问题与原因 | 建议 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const i of result.issues) {
      const advice = i.suggestion ?? (i.reason ?? '');
      const detail = i.reason && i.reason !== i.message ? `${i.message}（原因：${i.reason}）` : i.message;
      lines.push(`| ${issueLevelText(i.level)} | \`${i.code}\` | ${mdCell(i.target)} | ${mdCell(detail)} | ${mdCell(advice)} |`);
    }
  }
  lines.push('');

  // 8. 顶点 UV 明细
  lines.push('## 8. 顶点新 UV 明细（导出留档）');
  lines.push('');
  lines.push('以下每个实例独立列出；同源的两个实例（如 `inst-twin-south` / `inst-twin-north`）');
  lines.push('拥有各自的图幅编号与新 UV，可分别送入光照烘焙；`originalUv` 与输入完全一致，角色材质继续读取。');
  lines.push('');
  for (const rec of result.instances) {
    lines.push(renderVertexTable(rec));
  }

  // 9. 交付文件
  lines.push('## 9. 交付文件与预览操作');
  lines.push('');
  lines.push('- `preview.html`：自包含交互预览（数据已内嵌，可直接双击用浏览器打开，无需服务器/网络）。');
  lines.push('  - 滚轮缩放、拖拽平移；按钮缩放/复位；勾选显示轮廓、间隔带、像素格。');
  lines.push('  - 放大到每个纹素 ≥ 数像素时显示逐纹素网格；点击图块或密度表行可定位。');
  lines.push('- `lightmap-uv.json`：机器可读导出（图幅编号 + 每顶点新 UV + 原始 UV + 密度）。');
  lines.push('- `lightmap-uv.csv`：逐顶点扁平表，可用表格软件打开。');
  lines.push('- `pack-result.json`：检查器完整结果（预览数据源）。');
  lines.push('- `report.md`：本报告。');
  lines.push('');
  return lines.join('\n');
}

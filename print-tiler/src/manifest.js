/**
 * 物理尺寸清单：打印前预检用的结构化报告，同时输出 JSON 与人类可读文本。
 * 所有长度单位均为毫米（mm），像素单独标注。
 */

export function buildManifest(layout, options = {}) {
  const rows = layout.pages.map((page) => ({
    page: page.id,
    col: page.col + 1,
    row: page.row + 1,
    muralOriginMm: { x: page.mural.x, y: page.mural.y },
    contentBoxMm: {
      x: page.contentBox.x,
      y: page.contentBox.y,
      width: page.contentBox.width,
      height: page.contentBox.height,
    },
    cropPx: {
      x: page.crop.x.start,
      y: page.crop.y.start,
      width: page.crop.x.size,
      height: page.crop.y.size,
    },
    shortEdge: { x: page.shortX, y: page.shortY },
    seams: page.seams,
  }));

  const seams = [
    ...layout.gridX.seams.map((s) => ({
      id: `V${s.index + 1}`, axis: 'x',
      positionMm: s.position,
      trimFromPage: s.index,
      overlapMm: layout.overlap,
    })),
    ...layout.gridY.seams.map((s) => ({
      id: `H${s.index + 1}`, axis: 'y',
      positionMm: s.position,
      trimFromPage: s.index,
      overlapMm: layout.overlap,
    })),
  ];

  return {
    tool: 'gsb2-print-tiler',
    generatedAt: options.generatedAt ?? null,
    orientation: layout.orientation,
    sourceImage: {
      widthPx: layout.image.width,
      heightPx: layout.image.height,
      fileName: options.fileName ?? null,
    },
    mural: {
      requestedMm: layout.muralRequested,
      actualMm: layout.mural,
      fitMode: layout.fitMode,
      scalePxPerMm: layout.scalePxPerMm,
      effectiveDpi: layout.effectiveDpi,
      roundingResidual: layout.residuals,
    },
    paper: {
      sizeMm: layout.paper,
      printableMm: layout.printable,
      printableOffsetMm: layout.printableOffset,
      markBandMm: layout.markBand,
      contentTileLimitMm: layout.tileLimit,
    },
    tiling: {
      overlapMm: layout.overlap,
      columns: layout.gridX.count,
      rows: layout.gridY.count,
      stepMmX: layout.gridX.step,
      stepMmY: layout.gridY.step,
      pageCount: layout.pageCount,
    },
    seams,
    pages: rows,
  };
}

export function manifestToText(manifest) {
  const lines = [];
  lines.push('=== 壁画分幅打印 · 物理尺寸清单 ===');
  lines.push(`生成时间: ${manifest.generatedAt ?? '（未记录）'}`);
  lines.push(`纸张方向: ${manifest.orientation === 'portrait' ? '竖向 portrait' : '横向 landscape'}`);
  lines.push('');
  lines.push('-- 源图像 --');
  lines.push(`  ${manifest.sourceImage.widthPx} × ${manifest.sourceImage.heightPx} px`
    + (manifest.sourceImage.fileName ? `  文件: ${manifest.sourceImage.fileName}` : ''));
  lines.push('');
  lines.push('-- 成品尺寸 (mm) --');
  const req = manifest.mural.requestedMm;
  lines.push(`  请求: ${fmt(req.width)} × ${fmt(req.height)}`);
  const act = manifest.mural.actualMm;
  lines.push(`  实际: ${fmt(act.width)} × ${fmt(act.height)}  (适配方式: ${manifest.mural.fitMode})`);
  lines.push(`  比例: ${manifest.mural.scalePxPerMm.toFixed(6)} px/mm，等效 ${manifest.mural.effectiveDpi.toFixed(2)} DPI`);
  const r = manifest.mural.roundingResidual;
  lines.push(`  取整残差: ${r.widthPx} px / ${r.heightPx} px（${fmt(r.widthMm)} / ${fmt(r.heightMm)} mm）`);
  lines.push('');
  lines.push('-- 纸张与可打印区 (mm) --');
  lines.push(`  纸张: ${fmt(manifest.paper.sizeMm.width)} × ${fmt(manifest.paper.sizeMm.height)}`);
  lines.push(`  可打印区: ${fmt(manifest.paper.printableMm.width)} × ${fmt(manifest.paper.printableMm.height)}`
    + `，偏移 (${fmt(manifest.paper.printableOffsetMm.x)}, ${fmt(manifest.paper.printableOffsetMm.y)})`);
  lines.push(`  标记带: ${fmt(manifest.paper.markBandMm)}，内容框上限: `
    + `${fmt(manifest.paper.contentTileLimitMm.width)} × ${fmt(manifest.paper.contentTileLimitMm.height)}`);
  lines.push('');
  lines.push('-- 分幅 --');
  lines.push(`  网格: ${manifest.tiling.columns} 列 × ${manifest.tiling.rows} 行 = ${manifest.tiling.pageCount} 页`);
  lines.push(`  重叠: ${fmt(manifest.tiling.overlapMm)} mm，步长 X=${fmt(manifest.tiling.stepMmX)} Y=${fmt(manifest.tiling.stepMmY)} mm`);
  lines.push('');
  lines.push('-- 接缝 --');
  for (const s of manifest.seams) {
    lines.push(`  ${s.id} (${s.axis === 'x' ? '竖缝' : '横缝'}) 位置 ${fmt(s.positionMm)} mm，重叠 ${fmt(s.overlapMm)} mm`);
  }
  lines.push('');
  lines.push('-- 逐页清单（物理坐标 mm / 裁剪像素 px）--');
  lines.push('页号      壁画起点(x,y)      内容框(w×h)          裁剪px(x,y,w×h)          短边  接缝');
  for (const p of manifest.pages) {
    const o = p.muralOriginMm;
    const c = p.contentBoxMm;
    const px = p.cropPx;
    const short = [p.shortEdge.x ? 'X' : '', p.shortEdge.y ? 'Y' : ''].filter(Boolean).join('') || '-';
    const seamList = [p.seams.left, p.seams.right, p.seams.top, p.seams.bottom]
      .filter(Boolean).join(',');
    lines.push(
      `${p.page.padEnd(8)} `
      + `(${fmt(o.x, 4)},${fmt(o.y, 4)})       `
      + `${fmt(c.width, 7)}×${fmt(c.height, 7)}    `
      + `(${String(px.x).padStart(4)},${String(px.y).padStart(4)},${String(px.width).padStart(4)}×${String(px.height).padStart(4)})  `
      + `${short.padEnd(4)} ${seamList}`,
    );
  }
  return lines.join('\n');
}

function fmt(value, digits = 2) {
  if (value === undefined || value === null) return '—';
  return Number(value).toFixed(digits);
}

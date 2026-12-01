/**
 * 分幅版面：把输入图像、成品尺寸、纸张可打印区、重叠量组装成完整版面描述。
 * 纯数据计算，不做任何绘制，方便在浏览器与 Node、测试之间共享。
 */
import { axisGrid, roundMm, mmToPx, pixelCrop, overlapPixels } from './geometry.js';

function positive(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} 必须是正数，收到 ${value}`);
  }
  return value;
}

function nonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} 必须是非负数，收到 ${value}`);
  }
  return value;
}

/**
 * @param {object} input
 * @param {number} input.imageWidth  输入 PNG 像素宽
 * @param {number} input.imageHeight 输入 PNG 像素高
 * @param {object} input.mural       成品尺寸 mm：{width, height}，至少给一个
 * @param {object} input.paper       纸张 mm：{width, height}
 * @param {object} input.printable   可打印区 mm：{width, height}（须不大于纸张）
 * @param {number} input.overlap     相邻页重叠 mm
 * @param {number} [input.markBand]  内容框外侧留给标记的带宽 mm（默认 8）
 * @param {'portrait'|'landscape'} [input.orientation] 纸张方向，默认 portrait
 */
export function computeLayout(input) {
  const {
    imageWidth, imageHeight, mural, paper, printable,
    overlap, markBand = 8, orientation = 'portrait',
  } = input;

  positive(imageWidth, 'imageWidth');
  positive(imageHeight, 'imageHeight');
  positive(paper.width, 'paper.width');
  positive(paper.height, 'paper.height');
  positive(printable.width, 'printable.width');
  positive(printable.height, 'printable.height');
  nonNegative(overlap, 'overlap');
  nonNegative(markBand, 'markBand');
  if (!['portrait', 'landscape'].includes(orientation)) {
    throw new RangeError('orientation 只能是 portrait 或 landscape');
  }
  if (printable.width > paper.width + 1e-9 || printable.height > paper.height + 1e-9) {
    throw new RangeError('可打印区域不能大于纸张尺寸');
  }
  if (mural.width === undefined && mural.height === undefined) {
    throw new TypeError('成品尺寸 mural.width / mural.height 至少要给一个');
  }
  if (mural.width !== undefined) positive(mural.width, 'mural.width');
  if (mural.height !== undefined) positive(mural.height, 'mural.height');

  // 横竖纸张方向：交换纸张与可打印区的宽高，同一组分幅参数直接可比。
  const paperMm = orientation === 'landscape'
    ? { width: paper.height, height: paper.width }
    : { width: paper.width, height: paper.height };
  const printableMm = orientation === 'landscape'
    ? { width: printable.height, height: printable.width }
    : { width: printable.width, height: printable.height };

  if (markBand * 2 >= printableMm.width || markBand * 2 >= printableMm.height) {
    throw new RangeError(`标记带 ${markBand}mm 过大，可打印区 ${printableMm.width}×${printableMm.height}mm 放不下内容框`);
  }

  // ---- 成品尺寸：保持宽高比，只允许等比收缩，绝不拉伸填满 ----
  const imageAspect = imageWidth / imageHeight;
  let muralWidth = mural.width;
  let muralHeight = mural.height;
  let fitMode;
  if (muralWidth === undefined) {
    muralWidth = muralHeight * imageAspect;
    fitMode = 'height-derived-width';
  } else if (muralHeight === undefined) {
    muralHeight = muralWidth / imageAspect;
    fitMode = 'width-derived-height';
  } else {
    // 比较宽高比。容差取「一个源像素」级别的相对误差：小于该值视为比例一致，
    // 直接采用请求尺寸；真正的比例不符（远超 1px）仍会触发等比收缩而非拉伸。
    const requestedAspect = muralWidth / muralHeight;
    const aspectTolerance = 1 / Math.min(imageWidth, imageHeight);
    if (Math.abs(requestedAspect - imageAspect) / imageAspect > aspectTolerance) {
      // 两个尺寸都给了但比例不符：取更小比例（等比收缩），另一维留白，报告实际值。
      const scaleW = muralWidth / imageWidth;
      const scaleH = muralHeight / imageHeight;
      fitMode = scaleW <= scaleH ? 'fit-width' : 'fit-height';
      const s = Math.min(scaleW, scaleH);
      muralWidth = imageWidth * s;
      muralHeight = imageHeight * s;
    } else {
      // 比例一致（亚像素级）：采用请求的物理尺寸，不重算、不拉伸。
      fitMode = 'exact';
    }
  }

  // 内容框可占用的最大物理尺寸（可打印区扣除四边标记带）。
  const tileLimit = {
    width: printableMm.width - markBand * 2,
    height: printableMm.height - markBand * 2,
  };
  if (overlap >= Math.min(tileLimit.width, tileLimit.height)) {
    throw new RangeError(`重叠量 ${overlap}mm 必须小于内容框短边 ${Math.min(tileLimit.width, tileLimit.height)}mm`);
  }

  const gridX = axisGrid(muralWidth, tileLimit.width, overlap);
  const gridY = axisGrid(muralHeight, tileLimit.height, overlap);

  // 统一比例：整个壁画只有一个 mm→px 比例，保证跨页坐标一致。
  // 像素是离散的，宽高两个方向的理想比例可能相差亚像素级；以宽度比例为唯一
  // 比例，高度方向的亚像素差异通过最近邻采样吸收，并计入残差报告。
  const scale = imageWidth / muralWidth;
  const scaleY = imageHeight / muralHeight;
  const scaleRelDiff = Math.abs(scale - scaleY) / scale;

  // 内容框在纸张上的位置（可打印区内居中）。
  const contentOffset = {
    x: roundMm((printableMm.width - tileLimit.width) / 2),
    y: roundMm((printableMm.height - tileLimit.height) / 2),
  };
  const printableOffset = {
    x: roundMm((paperMm.width - printableMm.width) / 2),
    y: roundMm((paperMm.height - printableMm.height) / 2),
  };

  // 每个方向的物理残差：取整后像素覆盖与理论位置的偏差（mm），供预检报告。
  const residuals = {
    widthMm: roundMm(imageWidth / scale - muralWidth),
    heightMm: roundMm(imageHeight / scale - muralHeight),
    widthPx: imageWidth - mmToPx(muralWidth, scale),
    heightPx: imageHeight - mmToPx(muralHeight, scale),
    scaleRelativeDiff: scaleRelDiff,
  };

  const pages = [];
  for (let row = 0; row < gridY.count; row += 1) {
    for (let col = 0; col < gridX.count; col += 1) {
      const gx = gridX.pages[col];
      const gy = gridY.pages[row];
      const crop = {
        x: pixelCrop(gx.start, gx.span, muralWidth, imageWidth, scale),
        y: pixelCrop(gy.start, gy.span, muralHeight, imageHeight, scale),
      };
      pages.push({
        id: `P${col + 1}-${row + 1}`,
        index: pages.length,
        col, row,
        mural: {
          x: gx.start, y: gy.start,
          width: gx.span, height: gy.span,
        },
        contentBox: {
          x: contentOffset.x,
          y: contentOffset.y,
          width: roundMm(Math.min(gx.span, tileLimit.width)),
          height: roundMm(Math.min(gy.span, tileLimit.height)),
        },
        crop,
        shortX: gx.short,
        shortY: gy.short,
        seams: {
          left: col > 0 ? `V${col}` : null,
          right: col < gridX.count - 1 ? `V${col + 1}` : null,
          top: row > 0 ? `H${row}` : null,
          bottom: row < gridY.count - 1 ? `H${row + 1}` : null,
        },
      });
    }
  }

  return {
    orientation,
    image: { width: imageWidth, height: imageHeight },
    muralRequested: { width: mural.width, height: mural.height },
    mural: { width: roundMm(muralWidth), height: roundMm(muralHeight) },
    fitMode,
    paper: paperMm,
    printable: printableMm,
    printableOffset,
    markBand,
    overlap,
    tileLimit,
    contentOffset,
    scalePxPerMm: scale,
    effectiveDpi: scale * 25.4,
    gridX, gridY,
    overlapX: overlapPixels(gridX, 'x', muralWidth, imageWidth, scale),
    overlapY: overlapPixels(gridY, 'y', muralHeight, imageHeight, scale),
    residuals,
    pageCount: pages.length,
    pages,
  };
}

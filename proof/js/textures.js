/*!
 * ProofTextures —— 确定性、可重建的内置样张（无外部资源、无随机数）。
 * 浏览器全局 ProofTextures；Node 中 require('../js/textures.js')。
 *
 * 所有“透明”像素的 RGB 都故意写成洋红 (255,0,255)：
 * 这是颜色降采样染边测试的“污染源”——预乘安全管线必须让它永不进入网丝边缘。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ProofTextures = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const BLEED = [255, 0, 255]; // 透明区任意 RGB（洋红），用于染边检测

  function blankRGBA(width, height) {
    const data = new Uint8Array(width * height * 4);
    // 全部像素先填成“带脏 RGB 的全透明”
    for (let i = 0; i < data.length; i += 4) {
      data[i] = BLEED[0];
      data[i + 1] = BLEED[1];
      data[i + 2] = BLEED[2];
      data[i + 3] = 0;
    }
    return { width, height, data };
  }

  function put(img, x, y, color, alpha) {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
    const i = (y * img.width + x) * 4;
    img.data[i] = color[0];
    img.data[i + 1] = color[1];
    img.data[i + 2] = color[2];
    img.data[i + 3] = alpha === undefined ? 255 : alpha;
  }

  /**
   * 细条 + 圆孔贴图（默认 512×128，4:1）。
   *
   * 构图：
   *  - 一条横贯全宽的薄铁条（高 40px，中性铁灰），上面一排 16 个硬边圆孔
   *    （半径 10，间距 30）——圆孔是透明通孔；
   *  - 三根 4px 宽、贯穿全高的竖直细条（x≈10 / 254 / 503），模拟更细的铁丝；
   *  - 左上角 10×10 橙色定位块，方便在屏幕上辨认贴图朝向与缩放。
   * 全部几何由参数确定性生成，改参数即可重建变体。
   */
  function makeStripHoleTexture(options) {
    const o = Object.assign(
      {
        width: 512,
        height: 128,
        stripColor: [104, 112, 124], // 铁灰蓝
        markColor: [232, 140, 58], // 橙色定位块
        stripY: 44,
        stripH: 40,
        holeRadius: 10,
        holeCy: 64,
        holeStart: 30,
        holeStep: 30,
        holeCount: 16,
        vBars: [
          { x: 10, w: 4 },
          { x: 254, w: 4 },
          { x: 503, w: 4 }
        ],
        mark: { x: 4, y: 4, w: 10, h: 10 }
      },
      options || {}
    );

    const img = blankRGBA(o.width, o.height);
    const transparentHole = (x, y) => {
      const i = (y * o.width + x) * 4;
      img.data[i] = BLEED[0];
      img.data[i + 1] = BLEED[1];
      img.data[i + 2] = BLEED[2];
      img.data[i + 3] = 0;
    };

    // 贯穿全高的竖直细条
    for (const bar of o.vBars) {
      for (let y = 0; y < o.height; y++) {
        for (let x = bar.x; x < bar.x + bar.w; x++) put(img, x, y, o.stripColor);
      }
    }

    // 横向主细条
    for (let y = o.stripY; y < o.stripY + o.stripH; y++) {
      for (let x = 0; x < o.width; x++) put(img, x, y, o.stripColor);
    }

    // 左上角定位块
    if (o.mark) {
      for (let y = o.mark.y; y < o.mark.y + o.mark.h; y++) {
        for (let x = o.mark.x; x < o.mark.x + o.mark.w; x++) put(img, x, y, o.markColor);
      }
    }

    // 一排圆形透明通孔（硬边，像素中心距离判定）
    for (let h = 0; h < o.holeCount; h++) {
      const cx = o.holeStart + h * o.holeStep;
      const cy = o.holeCy;
      const R = o.holeRadius;
      const r2 = R * R;
      for (let y = cy - R; y <= cy + R; y++) {
        for (let x = cx - R; x <= cx + R; x++) {
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy <= r2 && x >= 0 && y >= 0 && x < o.width && y < o.height) {
            transparentHole(x, y);
          }
        }
      }
    }

    img.name = 'strip-holes-' + o.width + 'x' + o.height + '.png';
    return img;
  }

  /**
   * 9×5 验收样张：最后一列（x=8，5 个像素）是唯一达到阈值的区域，
   * 其余 40 个像素全透明且带洋红脏 RGB。默认阈值 128 下参照比例 = 5/45。
   * 专门用于验证“最后一列参与降采样覆盖率”和“最小级 1×1 与报告一致”。
   */
  function makeLastColumnSample() {
    const w = 9;
    const h = 5;
    const img = blankRGBA(w, h);
    for (let y = 0; y < h; y++) {
      put(img, w - 1, y, [255, 255, 255], 255); // 最后一列：唯一通过区
    }
    img.name = 'last-column-9x5.png';
    return img;
  }

  /** 5×9 变体：最后一行是唯一通过区（验证尾行保留）。 */
  function makeLastRowSample() {
    const w = 5;
    const h = 9;
    const img = blankRGBA(w, h);
    for (let x = 0; x < w; x++) {
      put(img, x, h - 1, [255, 255, 255], 255); // 最后一行：唯一通过区
    }
    img.name = 'last-row-5x9.png';
    return img;
  }

  return {
    BLEED,
    makeStripHoleTexture,
    makeLastColumnSample,
    makeLastRowSample
  };
});

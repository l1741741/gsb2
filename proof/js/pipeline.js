/*!
 * AlphaProof —— 透明通孔贴图的多级降采样 / 覆盖率校正 / 清单统计
 *
 * 纯逻辑、无 DOM、无依赖：浏览器以经典 <script> 加载为全局 AlphaProof，
 * Node 中可直接 require（UMD）。所有图像均为
 *   { width:number, height:number, data:Uint8Array }  // RGBA, 8bit, 行优先
 *
 * 约定：
 *  - 阈值 T 为 alpha 字节（0..255），“通过阈值”= alpha >= T（与 GPU alpha test 一致）。
 *  - 级别链用 ceil(w/2)、ceil(h/2) 逐级缩小；奇数尺寸的最后一列/行作为
 *    独立输出像素参与平均，绝不丢弃；某边到 1 后保持 1，直到两边都是 1。
 *  - 颜色按预乘 alpha 平均：完全透明像素的任意 RGB 权重为 0，不会染到边。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AlphaProof = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.0';

  function createImage(width, height, data) {
    return { width: width | 0, height: height | 0, data: data || new Uint8Array((width | 0) * (height | 0) * 4) };
  }

  /** 把 ImageData / 任意 {width,height,data} 归一化为自有 Uint8Array。 */
  function normalizeImage(img) {
    const w = img.width | 0;
    const h = img.height | 0;
    const src = img.data;
    const out = new Uint8Array(w * h * 4);
    if (src && src.length >= out.length) {
      out.set(src instanceof Uint8Array ? src.subarray(0, out.length) : src.slice(0, out.length));
    }
    return { width: w, height: h, data: out };
  }

  /** 各级尺寸：从原尺寸逐级 ceil 对半，直到 1×1。 */
  function levelSizes(width, height) {
    const sizes = [{ width: width | 0, height: height | 0 }];
    let w = width | 0;
    let h = height | 0;
    while (w > 1 || h > 1) {
      w = Math.max(1, Math.ceil(w / 2));
      h = Math.max(1, Math.ceil(h / 2));
      sizes.push({ width: w, height: h });
    }
    return sizes;
  }

  /** 原图在阈值下的通过像素统计（参照值来源）。 */
  function referenceStats(img, threshold) {
    const T = clampByte(threshold);
    const total = img.width * img.height;
    let passCount = 0;
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] >= T) passCount++;
    }
    return { threshold: T, passCount, total, ratio: total === 0 ? 0 : passCount / total };
  }

  function countPass(img, threshold) {
    return referenceStats(img, threshold).passCount;
  }

  function clampByte(v) {
    if (!Number.isFinite(v)) return 128;
    return v < 0 ? 0 : v > 255 ? 255 : v | 0;
  }

  /**
   * 单级降采样（成对盒式平均 + 奇数尾行/尾列 solo 保留）。
   *
   * 输出尺寸 ow=ceil(W/2), oh=ceil(H/2)。每个输出像素覆盖源中的一个
   * 至多 2×2 区块；W 为奇数时最后一个输出列只覆盖最后一列，H 同理。
   * 因此每个源像素恰好被一个区块统计，最后一列/行不会被 floor 对半丢掉。
   *
   * 颜色使用预乘 alpha：sum(R*A)/sum(A)，透明区 RGB 不参与；
   * 区块全透明时输出 RGB=0（而不是保留透明像素里的脏 RGB）。
   */
  function downsampleStep(src) {
    const W = src.width;
    const H = src.height;
    const s = src.data;
    const ow = Math.max(1, Math.ceil(W / 2));
    const oh = Math.max(1, Math.ceil(H / 2));
    const out = new Uint8Array(ow * oh * 4);

    for (let oy = 0; oy < oh; oy++) {
      const sy0 = oy * 2;
      const sy1 = Math.min(H, sy0 + 2); // 排他
      for (let ox = 0; ox < ow; ox++) {
        const sx0 = ox * 2;
        const sx1 = Math.min(W, sx0 + 2);
        let sumA = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let n = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          let si = (sy * W + sx0) * 4;
          for (let sx = sx0; sx < sx1; sx++, si += 4) {
            const a = s[si + 3];
            sumA += a;
            sumR += s[si] * a;
            sumG += s[si + 1] * a;
            sumB += s[si + 2] * a;
            n++;
          }
        }
        const oi = (oy * ow + ox) * 4;
        out[oi + 3] = Math.round(sumA / n); // 半值向上取整（如 127.5 -> 128）
        if (sumA > 0) {
          out[oi] = Math.round(sumR / sumA);
          out[oi + 1] = Math.round(sumG / sumA);
          out[oi + 2] = Math.round(sumB / sumA);
        }
        // sumA === 0 时 RGB 保持 0
      }
    }
    return { width: ow, height: oh, data: out };
  }

  /** 普通缩小链：L0 为原图副本，其后逐级 downsampleStep，直到 1×1。 */
  function buildPlainChain(source) {
    const chain = [normalizeImage(source)];
    let cur = chain[0];
    while (cur.width > 1 || cur.height > 1) {
      cur = downsampleStep(cur);
      chain.push(cur);
    }
    return chain;
  }

  /** 把分数目标计数夹到 [0,n] 并四舍五入（0.5 向上），得到“最接近的通过像素数”。 */
  function nearestCount(value, n) {
    const c = Math.round(value); // JS Math.round 对正数 .5 向上
    return Math.max(0, Math.min(n, c));
  }

  /** 某一级在固定阈值下的完整统计报告。 */
  function levelReport(img, threshold, refRatio, level) {
    const T = clampByte(threshold);
    const N = img.width * img.height;
    let passCount = 0;
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] >= T) passCount++;
    }
    const targetCount = refRatio * N; // 参照比例缩放到本级的“理论通过数”（可为小数）
    const closestCount = nearestCount(targetCount, N);
    const ratio = N === 0 ? 0 : passCount / N;
    return {
      level: level | 0,
      width: img.width,
      height: img.height,
      pixels: N,
      threshold: T,
      passCount,
      ratio,
      targetCount,
      closestCount,
      errorPixels: Math.abs(passCount - targetCount),
      errorRatio: Math.abs(ratio - refRatio),
      // 量化极限：最近整数与理论值的残差（校正版应等于此值）
      quantizationErrorPixels: Math.abs(closestCount - targetCount)
    };
  }

  /**
   * 覆盖率校正（烘焙进导出 PNG 的 alpha 重映射）。
   *
   * 目标：在【同一个显示阈值 T】下，让本级通过像素数等于参照比例对应的
   * 最近整数 C = round(r0 * N)。做法是把本级普通 alpha 整体平移
   * delta = T - k，其中 k 是第 C 大的 alpha 值——平移后边界值 k 恰好落在
   * 阈值 T 上，alpha 梯度形状完全保留（只改阈值跨越位置）。
   * 直方图中落在 k 上的并列像素可能使通过数略多于 C，再把多出的边界
   * 并列像素确定性地降到 T-1，保证最终 8bit 纹理的实际通过数严格等于 C。
   *
   * 颜色通道原样保留（普通链已是预乘安全的颜色），只改 alpha。
   */
  function correctLevel(plain, refRatio, threshold) {
    const T = clampByte(threshold);
    const w = plain.width;
    const h = plain.height;
    const N = w * h;
    const src = plain.data;
    const out = new Uint8Array(src); // 复制：RGB 不动，alpha 稍后重写

    const C = nearestCount(refRatio * N, N);

    // alpha 直方图（0..255）
    const hist = new Uint32Array(256);
    for (let i = 3; i < src.length; i += 4) hist[src[i]]++;

    let k; // 第 C 大的 alpha；C=0 时取 255 作为上界锚点
    if (C === 0) {
      k = 255;
    } else {
      let cum = 0;
      k = 0;
      for (let a = 255; a >= 0; a--) {
        cum += hist[a];
        if (cum >= C) {
          k = a;
          break;
        }
      }
    }

    const delta = T - k;
    for (let i = 3; i < out.length; i += 4) {
      let v = src[i] + delta;
      if (v < 0) v = 0;
      else if (v > 255) v = 255;
      out[i] = v;
    }

    // 精确计数对齐：平移后 pass 集合为 alpha' >= T。
    // 理论上边界并列会让 count >= C；把超出的边界像素降到 T-1。
    let pass = 0;
    for (let i = 3; i < out.length; i += 4) if (out[i] >= T) pass++;
    if (pass > C && T > 0) {
      let demote = pass - C;
      // 优先降最贴近阈值的通过像素（alpha' 最小者），保证只动边界
      for (let boundary = T; boundary <= 255 && demote > 0; boundary++) {
        for (let p = 0; p < N && demote > 0; p++) {
          const ai = p * 4 + 3;
          if (out[ai] === boundary) {
            out[ai] = T - 1; // 必定 < T
            demote--;
          }
        }
      }
    } else if (pass < C) {
      // 理论上不会发生（平移锚点保证 >= C），保留兜底提升
      let promote = C - pass;
      for (let boundary = T - 1; boundary >= 0 && promote > 0; boundary--) {
        for (let p = 0; p < N && promote > 0; p++) {
          const ai = p * 4 + 3;
          if (out[ai] === boundary) {
            out[ai] = T;
            promote--;
          }
        }
      }
    }

    return { width: w, height: h, data: out };
  }

  /** 生成完整校样：参照 + 普通链 + 校正链 + 两级统计表。 */
  function buildProof(source, threshold) {
    const T = clampByte(threshold);
    const src = normalizeImage(source);
    const reference = referenceStats(src, T);
    const plain = buildPlainChain(src); // L0 即 src 的副本
    const corrected = plain.map((img, i) =>
      i === 0 ? img : correctLevel(img, reference.ratio, T)
    );
    const stats = {
      plain: plain.map((img, i) => levelReport(img, T, reference.ratio, i)),
      corrected: corrected.map((img, i) => levelReport(img, T, reference.ratio, i))
    };
    return {
      version: VERSION,
      source: src,
      threshold: T,
      reference,
      sizes: plain.map((img) => ({ width: img.width, height: img.height })),
      plain,
      corrected,
      stats
    };
  }

  const REDUCTION_NOTE =
    'ceil(w/2)×ceil(h/2) 成对盒式平均；奇数尾列/尾行作为 solo 输出像素参与；' +
    '颜色按预乘 alpha 平均，透明区 RGB 不污染边缘；级别链终止于 1×1。';

  /** 生成导出清单（尺寸、阈值、参照比例、每级通过比例/误差、PNG 文件名）。 */
  function buildManifest(proof, meta) {
    meta = meta || {};
    const T = proof.threshold;
    const chainReport = (reports, chainName) =>
      reports.map((r) => ({
        level: r.level,
        width: r.width,
        height: r.height,
        pixels: r.pixels,
        threshold: T,
        passCount: r.passCount,
        ratio: r.ratio,
        targetCount: r.targetCount,
        closestCount: r.closestCount,
        errorPixels: r.errorPixels,
        errorRatio: r.errorRatio,
        quantizationErrorPixels: r.quantizationErrorPixels,
        png: chainName + '_L' + r.level + '_' + r.width + 'x' + r.height + '.png'
      }));
    const plain = chainReport(proof.stats.plain, 'plain');
    const corrected = chainReport(proof.stats.corrected, 'corrected');
    const assets = []
      .concat(plain.map((r) => ({ chain: 'plain', ...r })))
      .concat(corrected.map((r) => ({ chain: 'corrected', ...r })));
    return {
      tool: 'alpha-mip-proof',
      format: 'alpha-coverage-mip-manifest/1',
      version: VERSION,
      exportedAt: meta.exportedAt || new Date().toISOString(),
      source: {
        name: meta.name || (proof.source && proof.source.name) || 'untitled.png',
        kind: meta.kind || 'local-png',
        width: proof.source.width,
        height: proof.source.height
      },
      threshold: T,
      thresholdRule: 'pass iff alpha >= threshold; threshold is an alpha byte in [0,255]',
      reference: {
        passCount: proof.reference.passCount,
        pixelCount: proof.reference.total,
        ratio: proof.reference.ratio
      },
      reduction: {
        method: 'ceil-half pairwise box with retained odd tail',
        color: 'premultiplied-alpha averaging; RGB of fully transparent texels is discarded',
        note: REDUCTION_NOTE
      },
      levelCount: proof.plain.length,
      chains: { plain, corrected },
      assets
    };
  }

  /**
   * 从导出包重建 proof：decodedByName 为 Map<png文件名, Image>。
   * 重新计算统计并与清单逐项核对，返回 issues（空数组表示完全一致）。
   */
  function proofFromExport(manifest, decodedByName) {
    const T = clampByte(manifest.threshold);
    const issues = [];
    const loadEntry = (entry) => {
      const img = decodedByName.get(entry.png);
      if (!img) throw new Error('导出包缺少 PNG：' + entry.png);
      return normalizeImage(img);
    };
    const plain = manifest.chains.plain.map(loadEntry);
    const corrected = manifest.chains.corrected.map(loadEntry);

    const checkChain = (entries, images, chainName) => {
      entries.forEach((e, i) => {
        const img = images[i];
        if (img.width !== e.width || img.height !== e.height) {
          issues.push(
            chainName + ' L' + i + ' 尺寸不一致：PNG 为 ' + img.width + '×' + img.height +
            '，清单为 ' + e.width + '×' + e.height
          );
        }
        const r = levelReport(img, T, manifest.reference.ratio, i);
        if (r.passCount !== e.passCount) {
          issues.push(
            chainName + ' L' + i + ' 通过数不一致：从 PNG 重算为 ' + r.passCount +
            '，清单记录为 ' + e.passCount
          );
        }
        if (Math.abs(r.ratio - e.ratio) > 1e-12) {
          issues.push(chainName + ' L' + i + ' 比例与清单不符');
        }
      });
    };
    checkChain(manifest.chains.plain, plain, 'plain');
    checkChain(manifest.chains.corrected, corrected, 'corrected');

    const reference = referenceStats(plain[0], T);
    if (Math.abs(reference.ratio - manifest.reference.ratio) > 1e-12) {
      issues.push('参照比例与 plain L0 重算结果不符');
    }

    const proof = {
      version: VERSION,
      source: plain[0], // plain L0 即原图的无损重编码
      threshold: T,
      reference,
      sizes: plain.map((img) => ({ width: img.width, height: img.height })),
      plain,
      corrected,
      stats: {
        plain: plain.map((img, i) => levelReport(img, T, reference.ratio, i)),
        corrected: corrected.map((img, i) => levelReport(img, T, reference.ratio, i))
      },
      manifest
    };
    return { proof, issues };
  }

  return {
    VERSION,
    createImage,
    normalizeImage,
    levelSizes,
    referenceStats,
    countPass,
    downsampleStep,
    buildPlainChain,
    nearestCount,
    levelReport,
    correctLevel,
    buildProof,
    buildManifest,
    proofFromExport,
    REDUCTION_NOTE
  };
});

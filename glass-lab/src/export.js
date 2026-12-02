// 对照图导出：把选定镜头下两种材质的离屏渲染帧读出，
// 用 2D Canvas 合成一张带标注的并排 PNG。
// 全程只使用渲染管线产出的像素，不截取页面 / 工具界面。

// readPixels 行序为左下原点，ImageData 为左上原点 → 逐行翻转
export function rgbaToCanvas(rgba, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = new ImageData(w, h);
  const rowBytes = w * 4;
  for (let y = 0; y < h; y++) {
    const srcStart = (h - 1 - y) * rowBytes;
    img.data.set(rgba.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function renderFrameCanvas(pipeline, camera, material, w, h, scale = 1) {
  pipeline.render({ camera, material, width: w, height: h, output: 'fbo', scale });
  const rgba = pipeline.readComposite();
  return rgbaToCanvas(rgba, w, h);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 合成 A/B 对照图，返回 canvas
export function buildComparisonCanvas({
  frameA, frameB, matA, matB, shotName, width: W, height: H,
  generatedAt = new Date(),
}) {
  const PAD = 48;
  const GAP = 28;
  const HEADER_H = 128;
  const LABEL_H = 70;
  const FOOT_H = 76;
  const CW = PAD * 2 + W * 2 + GAP;
  const CH = PAD + HEADER_H + LABEL_H + H + FOOT_H + PAD * 0.6;

  const out = document.createElement('canvas');
  out.width = CW;
  out.height = CH;
  const ctx = out.getContext('2d');

  // 背景
  const bg = ctx.createLinearGradient(0, 0, 0, CH);
  bg.addColorStop(0, '#0d1626');
  bg.addColorStop(1, '#080d18');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CW, CH);

  // 标题区
  ctx.fillStyle = '#f2f7ff';
  ctx.font = '700 36px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('展柜磨砂玻璃 · 双材质对照图', PAD, 62);
  ctx.fillStyle = '#9fb4cc';
  ctx.font = '20px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `镜头：${shotName}　|　同一相机 · 同一灯光 · 同一测试图案　|　输出 ${W}×${H}`,
    PAD, 98,
  );

  const panelY = PAD + HEADER_H;
  const panels = [
    { x: PAD, frame: frameA, mat: matA, badge: 'A' },
    { x: PAD + W + GAP, frame: frameB, mat: matB, badge: 'B' },
  ];

  for (const p of panels) {
    // 标签芯片
    const chipW = 64;
    ctx.fillStyle = p.badge === 'A' ? '#2f6fed' : '#d97706';
    roundRect(ctx, p.x, panelY, chipW, 44, 10);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 26px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.badge, p.x + chipW / 2, panelY + 23);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#eef4ff';
    ctx.font = '700 26px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(p.mat.name, p.x + chipW + 16, panelY + 30);
    ctx.fillStyle = '#8fa6c2';
    ctx.font = '18px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    const param = p.mat.kind === 'none'
      ? '无玻璃基线'
      : `模糊半径 ${p.mat.radiusCss} CSSpx · 散射混合 ${Math.round(p.mat.scatter * 100)}% · 粗糙 ${p.mat.rough}`;
    ctx.fillText(param, p.x + chipW + 16, panelY + 56);

    // 帧 + 边框
    const fy = panelY + LABEL_H;
    ctx.save();
    roundRect(ctx, p.x - 2, fy - 2, W + 4, H + 4, 12);
    ctx.strokeStyle = '#2c3d58';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();
    ctx.drawImage(p.frame, p.x, fy, W, H);
  }

  // 脚注
  const footY = panelY + LABEL_H + H + 44;
  ctx.fillStyle = '#7d93ad';
  ctx.font = '17px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(
    `由离线 WebGL2 渲染管线直接合成（覆盖掩码 + 深度门控采样），导出内容不含工具界面。生成时间：${generatedAt.toLocaleString()}`,
    PAD, footY,
  );

  return out;
}

export function downloadDataURL(dataURL, filename) {
  const a = document.createElement('a');
  a.href = dataURL;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

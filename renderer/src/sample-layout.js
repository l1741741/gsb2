// 程序生成的「图书馆馆藏页」示例版面（设计坐标基准 1000×1400）。
// 同一份绘制描述被三处复用：
//   - Node 验证/CLI 产物：SoftwareCanvas（点阵字体 + 字形样块），可按 scale 放大；
//   - 浏览器工具「生成示例图」：Canvas2D 适配器（真实中文字体）；
//   - Swift 真实中文样张：scripts/make-realistic-fixture.swift 按相同布局手工对齐。
// 版面刻意包含：黑字白纸、淡色小字、浅底灰字表格、照片色块、白字色块、
// 透明边距，以及多处区域交叉（含三方重叠）。

export const BASE_WIDTH = 1000;
export const BASE_HEIGHT = 1400;

/** 示例标注区域（设计坐标；buildSampleRegions(scale) 会整体缩放）。 */
export function buildSampleRegionDefs() {
  return [
    { id: 'r-masthead', type: 'keep', x: 56, y: 56, width: 888, height: 112, feather: 8, label: '顶部深蓝白字条' },
    { id: 'r-title', type: 'text', x: 56, y: 228, width: 888, height: 230, feather: 10, label: '标题、正文与淡色小字' },
    { id: 'r-table', type: 'text', x: 56, y: 472, width: 888, height: 372, feather: 8, label: '浅底表格' },
    { id: 'r-photo', type: 'photo', x: 64, y: 900, width: 420, height: 360, feather: 10, label: '书库照片色块' },
    { id: 'r-caption', type: 'text', x: 110, y: 1220, width: 300, height: 44, feather: 6, label: '照片内说明文字' },
    { id: 'r-banner', type: 'keep', x: 520, y: 900, width: 376, height: 120, feather: 8, label: '青绿白字色块' },
    { id: 'r-righttext', type: 'text', x: 520, y: 900, width: 376, height: 360, feather: 10, label: '右栏说明文字' },
    { id: 'r-stamp', type: 'keep', x: 372, y: 1176, width: 128, height: 88, feather: 6, label: '红色馆藏章' },
  ];
}

export function buildSampleRegions(scale = 1) {
  const s = scale;
  return buildSampleRegionDefs().map((r) => ({
    ...r,
    x: r.x * s,
    y: r.y * s,
    width: r.width * s,
    height: r.height * s,
    feather: r.feather * s,
  }));
}

/** 验证用探针：设计坐标点或框（使用时乘以 scale）。 */
export const SAMPLE_PROBES = {
  transparentCorner: { x: 8, y: 8 },
  paperFlatInTitle: { x: 500, y: 240 },
  blackTitleBox: { box: { x: 64, y: 250, width: 380, height: 48 } },
  paleNoteBand: { box: { x: 60, y: 420, width: 640, height: 26 } },
  paleTableRowBand: { box: { x: 84, y: 660, width: 280, height: 46 } },
  mediumGrayRowBand: { box: { x: 84, y: 720, width: 280, height: 40 } },
  overlapPhotoText: { x: 250, y: 1240 },
  tripleOverlapKeep: { x: 392, y: 1232 },
  overlapKeepText: { x: 700, y: 960 },
  textOnlyBody: { x: 200, y: 360 },
  rightColumnText: { x: 600, y: 1090 },
  bannerFlatTeal: { x: 860, y: 960 },
  stampRed: { x: 436, y: 1212 },
};

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * 在 painter 上绘制整张示例页。painter 需实现
 * fillRect/strokeRect/line/text/measureText（坐标为最终像素坐标）。
 */
export function paintLibraryPage(painter, scale = 1) {
  const s = scale;
  const rect = (x, y, w, h, color) => painter.fillRect(x * s, y * s, w * s, h * s, color);
  const stroke = (x, y, w, h, color, lw = 1) => painter.strokeRect(x * s, y * s, w * s, h * s, color, lw * s);
  const line = (x1, y1, x2, y2, color, lw = 1) =>
    painter.line(x1 * s, y1 * s, x2 * s, y2 * s, color, lw * s);
  const text = (str, x, y, opts = {}) => painter.text(str, x * s, y * s, { ...opts, size: (opts.size ?? 14) * s });

  // ---- 透明边距 + 白纸页面（页面之外保持 alpha=0） ----
  rect(24, 24, 952, 1352, '#ffffff');

  // ---- 顶部深蓝白字色块（不转换区 r-masthead） ----
  rect(64, 64, 872, 96, '#1f4e8c');
  rect(64, 64, 12, 96, '#7fb2ff');
  text('图书馆馆藏目录', 96, 86, { size: 40, color: '#ffffff', weight: 'bold' });
  text('LIBRARY COLLECTION CATALOG', 98, 132, { size: 15, color: '#cfe0ff' });

  // ---- 刊头元信息 + 分隔线 ----
  text('NO. 2026-0451   图书馆特藏部   深色预览样张', 64, 190, { size: 18, color: '#22262e' });
  line(64, 216, 936, 216, '#14181f', 2);

  // ---- 标题（黑字白纸，r-title） ----
  text('馆藏目录 · 新书到馆', 64, 250, { size: 46, color: '#11141a', weight: 'bold' });
  text('本页为图书馆馆藏页深色预览测试图（程序生成，无文字识别）', 64, 322, { size: 17, color: '#2a2f3a' });
  text('黑字白纸、浅底表格、照片与白字色块同处一张图，分区处理。', 64, 354, { size: 16, color: '#333a47' });
  text('文字区经过分位拉伸与局部补偿，照片与不转换区保持原像素。', 64, 384, { size: 16, color: '#333a47' });
  // 淡色小字（低对比硬样本：#9aa0a6 on #ffffff，对比度约 2.8）
  text('淡色小字样本 PALE SMALL TEXT 0123456789', 64, 424, { size: 15, color: '#9aa0a6' });

  // ---- 浅底表格（r-table） ----
  rect(64, 480, 872, 56, '#e9ecef');
  const rowYs = [536, 596, 656, 716, 776];
  const rowBgs = ['#f6f7f9', '#eceef2', '#f6f7f9', '#eceef2', '#f6f7f9'];
  rowYs.forEach((ry, i) => rect(64, ry, 872, 60, rowBgs[i]));
  stroke(64, 480, 872, 356, '#c3c9d4', 2);
  [596, 656, 716, 776].forEach((ly) => line(64, ly, 936, ly, '#d4d8e0', 1.5));
  [330, 530, 730].forEach((vx) => line(vx, 480, vx, 836, '#cfd4dc', 2));

  text('题名 TITLE', 88, 498, { size: 20, color: '#1a1f2b', weight: 'bold' });
  text('作者 AUTHOR', 352, 498, { size: 20, color: '#1a1f2b', weight: 'bold' });
  text('出版社 PRESS', 540, 498, { size: 20, color: '#1a1f2b', weight: 'bold' });
  text('年份 YEAR', 760, 498, { size: 20, color: '#1a1f2b', weight: 'bold' });

  const rows = [
    { y: 536, title: '中国图书馆史', author: '李明', press: '商务印书馆', year: '2024', color: '#2b2f3a' },
    { y: 596, title: '目录学概论', author: '王芳', press: '中华书局', year: '2023', color: '#2b2f3a' },
    { y: 656, title: '古籍版本研究', author: '张维', press: '上海古籍', year: '2022', color: '#a8abb2' }, // 淡灰字 on 浅灰底
    { y: 716, title: '数字馆藏建设', author: '陈静', press: '国家图书馆', year: '2025', color: '#5b6170' },
    { y: 776, title: '馆藏目录新编', author: '赵澜', press: '人民出版社', year: '2026', color: '#2b2f3a' },
  ];
  for (const row of rows) {
    text(row.title, 88, row.y + 20, { size: 17, color: row.color });
    text(row.author, 352, row.y + 20, { size: 17, color: row.color });
    text(row.press, 540, row.y + 20, { size: 17, color: row.color });
    text(row.year, 760, row.y + 20, { size: 17, color: row.color });
  }

  // ---- 照片色块：程序化书架照片（r-photo 保护区） ----
  rect(64, 900, 420, 360, '#3b2f24');
  rect(64, 900, 420, 360, '#4a3a2c');
  rect(64, 900, 420, 70, 'rgba(255,255,255,0.10)');
  const rnd = seededRandom(20261203);
  const bookColors = ['#b5483f', '#3f6d9e', '#5a8a5f', '#c9a24b', '#d8c9a8', '#8a5a8c', '#c07a3d', '#4f8a8b'];
  const shelves = [
    { plankY: 990, bookTop: 916 },
    { plankY: 1110, bookTop: 1036 },
    { plankY: 1220, bookTop: 1156 },
  ];
  for (const shelf of shelves) {
    let bx = 78;
    while (bx < 460) {
      const bw = 16 + Math.floor(rnd() * 18);
      const bh = (shelf.plankY - 6) - shelf.bookTop - Math.floor(rnd() * 14);
      const color = bookColors[Math.floor(rnd() * bookColors.length)];
      rect(bx, shelf.bookTop + (shelf.plankY - 6 - shelf.bookTop - bh), bw, bh, color);
      if (rnd() > 0.45) rect(bx + 3, shelf.bookTop + 10, Math.max(4, bw - 6), 9, 'rgba(255,255,255,0.72)');
      bx += bw + 4 + Math.floor(rnd() * 3);
    }
    rect(64, shelf.plankY, 420, 12, '#7a5636');
    rect(64, shelf.plankY, 420, 3, '#9c744d');
  }
  // 照片说明条（同时被 r-caption 文字区覆盖，交叉时照片优先）
  rect(64, 1226, 420, 34, 'rgba(0,0,0,0.52)');
  text('书库实景 PHOTO', 80, 1235, { size: 15, color: '#ffffff' });

  // ---- 青绿白字色块（r-banner 不转换；与 r-righttext 交叉） ----
  rect(520, 900, 376, 120, '#0f766e');
  rect(520, 900, 10, 120, '#2dd4bf');
  text('新书推荐', 556, 928, { size: 38, color: '#ffffff', weight: 'bold' });
  text('NEW ARRIVALS', 558, 984, { size: 15, color: '#d7fff8' });

  // ---- 右栏文字（r-righttext，与 banner 交叉） ----
  text('深色预览说明', 548, 1042, { size: 22, color: '#14181f', weight: 'bold' });
  text('标注文字区可增强淡色小字', 548, 1082, { size: 15, color: '#3a4150' });
  text('照片与色块设为保护/不转换', 548, 1110, { size: 15, color: '#3a4150' });
  text('交叉区域按优先级合成并羽化边缘', 548, 1138, { size: 15, color: '#3a4150' });
  text('浅灰说明文字 GRAY NOTE 0123', 548, 1172, { size: 13, color: '#9aa0a6' });

  // ---- 红色馆藏章（r-stamp 不转换；与照片/说明文字三方重叠） ----
  rect(372, 1176, 128, 88, '#b03a2e');
  stroke(382, 1186, 108, 68, 'rgba(255,255,255,0.85)', 3);
  text('馆藏章', 436, 1206, { size: 30, color: '#ffffff', align: 'center', weight: 'bold' });

  // ---- 页脚（未标注，走默认转换） ----
  text('图书馆数字馆藏 · 深色预览本地转换样张 · 无文字识别 LOCAL PNG', 64, 1310, { size: 14, color: '#6b7484' });
}

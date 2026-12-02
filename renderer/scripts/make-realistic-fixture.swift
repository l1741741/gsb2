// 可选的 macOS 开发辅助脚本（不属于零依赖工具本体）：
// 用 AppKit/CoreText 渲染一张带真实中文文字、透明圆角、照片色块与重叠保护区的
// 馆藏页 PNG，并写出与绘制坐标严格一致的 regions.json，用于人工目视调优与
// CLI 解码器的外部编码器兼容性检查。跨平台/CI 的权威示例由 src/sample-layout.js
// （npm run generate / npm run verify）生成，不依赖本脚本。
//
// 运行：swift scripts/make-realistic-fixture.swift <输出目录绝对路径>
import AppKit
import Foundation

let args = CommandLine.arguments
let outDir = args.count > 1 ? args[1] : NSTemporaryDirectory()
try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

let W = 1200, H = 1600

let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: W, pixelsHigh: H,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
let ctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = ctx
ctx.cgContext.clear(CGRect(x: 0, y: 0, width: W, height: H))

// 所有布局坐标使用「左上角原点」的设计坐标；AppKit 位图上下文是左下原点，
// 因此矩形统一做 y 翻转，文字基线按字号近似换算。
func rect(_ x: CGFloat, _ yTop: CGFloat, _ w: CGFloat, _ h: CGFloat, _ color: NSColor, radius: CGFloat = 0) {
  let r = NSRect(x: x, y: CGFloat(H) - yTop - h, width: w, height: h)
  color.setFill()
  if radius > 0 {
    NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius).fill()
  } else {
    r.fill()
  }
}

func strokeRect(_ x: CGFloat, _ yTop: CGFloat, _ w: CGFloat, _ h: CGFloat, _ color: NSColor, lineWidth: CGFloat = 2) {
  let r = NSRect(x: x, y: CGFloat(H) - yTop - h, width: w, height: h)
  let path = NSBezierPath(rect: r)
  path.lineWidth = lineWidth
  color.setStroke()
  path.stroke()
}

func line(_ x1: CGFloat, _ y1Top: CGFloat, _ x2: CGFloat, _ y2Top: CGFloat, _ color: NSColor, width: CGFloat = 1.5) {
  let path = NSBezierPath()
  path.lineWidth = width
  color.setStroke()
  path.move(to: NSPoint(x: x1, y: CGFloat(H) - y1Top))
  path.line(to: NSPoint(x: x2, y: CGFloat(H) - y2Top))
  path.stroke()
}

func font(_ size: CGFloat, bold: Bool) -> NSFont {
  let names = ["PingFang SC", "Hiragino Sans GB", "STHeiti Medium", "Songti SC"]
  for name in names {
    if let f = NSFont(name: name, size: size) {
      return bold ? NSFontManager.shared.convert(f, toHaveTrait: .boldFontMask) : f
    }
  }
  return bold ? NSFont.boldSystemFont(ofSize: size) : NSFont.systemFont(ofSize: size)
}

func text(_ s: String, _ x: CGFloat, _ yTop: CGFloat, _ size: CGFloat, _ color: NSColor,
          bold: Bool = false, align: NSTextAlignment = .left) {
  let attrs: [NSAttributedString.Key: Any] = [.font: font(size, bold: bold), .foregroundColor: color]
  let str = NSAttributedString(string: s, attributes: attrs)
  var drawX = x
  if align == .center { drawX = x - str.size().width / 2 }
  if align == .right { drawX = x - str.size().width }
  let baselineY = CGFloat(H) - yTop - size * 0.82
  str.draw(at: NSPoint(x: drawX, y: baselineY))
}

func textWidth(_ s: String, _ size: CGFloat, bold: Bool = false) -> CGFloat {
  NSAttributedString(string: s, attributes: [.font: font(size, bold: bold)]).size().width
}

let white = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
let ink = NSColor(srgbRed: 0.07, green: 0.09, blue: 0.13, alpha: 1)
let grayText = NSColor(srgbRed: 0.6, green: 0.63, blue: 0.68, alpha: 1)   // #99a1ad 淡色小字
let paleCell = NSColor(srgbRed: 0.66, green: 0.67, blue: 0.72, alpha: 1) // #a8abb8 淡灰表格字
let tableBg = NSColor(srgbRed: 0.965, green: 0.969, blue: 0.976, alpha: 1)
let headerBg = NSColor(srgbRed: 0.91, green: 0.925, blue: 0.945, alpha: 1)
let grid = NSColor(srgbRed: 0.80, green: 0.83, blue: 0.87, alpha: 1)

// 透明圆角页面（四角 alpha=0）
rect(0, 0, CGFloat(W), CGFloat(H), white, radius: 56)

// 刊头
rect(64, 56, 56, 56, NSColor(srgbRed: 0.11, green: 0.31, blue: 0.75, alpha: 1), radius: 12)
text("图", 92, 64, 30, white, bold: true, align: .center)
text("市立图书馆 · 馆藏目录", 140, 60, 30, ink, bold: true)
text("CITY LIBRARY COLLECTION CATALOGUE", 142, 98, 15, NSColor(srgbRed: 0.45, green: 0.52, blue: 0.62, alpha: 1))
text("2026 年 12 月 · 第 45 期", 1136, 74, 17, NSColor(srgbRed: 0.35, green: 0.4, blue: 0.48, alpha: 1), align: .right)
line(64, 140, 1136, 140, ink, width: 2)

// 深蓝白字色块（keep）
rect(64, 168, 1072, 128, NSColor(srgbRed: 0.11, green: 0.30, blue: 0.72, alpha: 1), radius: 14)
rect(64, 168, 12, 128, NSColor(srgbRed: 0.5, green: 0.72, blue: 1.0, alpha: 1), radius: 6)
text("馆藏资源目录 · 深色预览样张", 104, 200, 46, white, bold: true)
text("BLACK TEXT ON PAPER  ·  PHOTOS  ·  LIGHT TABLES  ·  WHITE-ON-COLOR BLOCKS", 106, 262, 17,
     NSColor(srgbRed: 0.82, green: 0.88, blue: 1.0, alpha: 1))

// 章节标题与正文（text）
text("一、新书到馆", 64, 336, 34, ink, bold: true)
let bodyColor = NSColor(srgbRed: 0.16, green: 0.18, blue: 0.23, alpha: 1)
text("本页由程序生成，用于验证本地深色转换工具：同一张图上同时存在黑字白纸、", 64, 404, 19, bodyColor)
text("照片色块、浅底灰线表格与白字彩色块。工具不做文字识别，只按用户标注的", 64, 440, 19, bodyColor)
text("区域执行色调映射与优先级合成；淡色小字与灰阶底经对比度拉伸后保持可读。", 64, 476, 19, bodyColor)
text("注：本行是淡色小字样本（#9aa1ad），在白底上对比度约 2.8，转换后应明显提亮。", 64, 524, 15, grayText)

// 浅底表格（text）
let tx: CGFloat = 64, ty: CGFloat = 580, tw: CGFloat = 1072
let cols: [CGFloat] = [0, 300, 520, 760, 940] // 列起点相对 tx
rect(tx, ty, tw, 64, headerBg)
let headers = ["书名", "作者", "出版社", "年份", "馆藏号"]
for (i, h) in headers.enumerated() {
  text(h, tx + cols[i] + 20, ty + 20, 20, ink, bold: true)
}
let rowH: CGFloat = 62
let rows: [[String]] = [
  ["中国图书馆史", "李明远", "商务印书馆", "2024", "K203.1/12"],
  ["目录学概论", "王 芳", "中华书局", "2023", "G257/88"],
  ["古籍版本研究", "张维山", "上海古籍出版社", "2022", "G256.2/07"], // 淡灰字行
  ["数字馆藏建设", "陈 静", "国家图书馆出版社", "2025", "G250.7/31"],
  ["馆藏目录新编", "赵 澜", "人民出版社", "2026", "Z88/2026"],
]
for (r, row) in rows.enumerated() {
  let ry = ty + 64 + CGFloat(r) * rowH
  rect(tx, ry, tw, rowH, r % 2 == 0 ? tableBg : NSColor(srgbRed: 0.93, green: 0.94, blue: 0.96, alpha: 1))
  let isPale = r == 2
  let c = isPale ? paleCell : bodyColor
  for (i, cell) in row.enumerated() {
    text(cell, tx + cols[i] + 20, ry + 20, 17, c)
  }
}
let tableBottom = ty + 64 + CGFloat(rows.count) * rowH
strokeRect(tx, ty, tw, tableBottom - ty, grid, lineWidth: 2)
for c in cols.dropFirst() { line(tx + c, ty, tx + c, tableBottom, grid, width: 1.5) }
for r in 1..<rows.count { line(tx, ty + 64 + CGFloat(r) * rowH, tx + tw, ty + 64 + CGFloat(r) * rowH, grid, width: 1.5) }
line(tx, ty + 64, tx + tw, ty + 64, grid, width: 2)

// 照片色块（photo）：程序化「书架照片」
let px: CGFloat = 64, py: CGFloat = 1040, pw: CGFloat = 520, ph: CGFloat = 420
let photoRect = NSRect(x: px, y: CGFloat(H) - py - ph, width: pw, height: ph)
NSGraphicsContext.saveGraphicsState()
NSBezierPath(roundedRect: photoRect, xRadius: 14, yRadius: 14).addClip()
let grad = NSGradient(colors: [
  NSColor(srgbRed: 0.20, green: 0.15, blue: 0.11, alpha: 1),
  NSColor(srgbRed: 0.34, green: 0.25, blue: 0.18, alpha: 1),
])!
grad.draw(in: photoRect, angle: 90)
let bookColors: [NSColor] = [
  NSColor(srgbRed: 0.71, green: 0.27, blue: 0.24, alpha: 1),
  NSColor(srgbRed: 0.25, green: 0.44, blue: 0.62, alpha: 1),
  NSColor(srgbRed: 0.35, green: 0.54, blue: 0.37, alpha: 1),
  NSColor(srgbRed: 0.79, green: 0.63, blue: 0.30, alpha: 1),
  NSColor(srgbRed: 0.85, green: 0.79, blue: 0.66, alpha: 1),
  NSColor(srgbRed: 0.54, green: 0.35, blue: 0.55, alpha: 1),
]
let shelfTops: [CGFloat] = [1120, 1250, 1380]
for (si, shelfY) in shelfTops.enumerated() {
  var bx = px + 18
  var bi = 0
  while bx < px + pw - 30 {
    let bw: CGFloat = 20 + CGFloat((bi * 7 + si * 3) % 16)
    let bh: CGFloat = 78 + CGFloat((bi * 13 + si * 5) % 26)
    let top = shelfY - bh
    rect(bx, top, bw, bh, bookColors[(bi + si) % bookColors.count], radius: 2)
    if bi % 3 == 0 { rect(bx + 4, top + 12, bw - 8, 10, NSColor(white: 1, alpha: 0.75)) }
    bx += bw + 5
    bi += 1
  }
  rect(px, shelfY, pw, 14, NSColor(srgbRed: 0.48, green: 0.34, blue: 0.21, alpha: 1))
  rect(px, shelfY, pw, 4, NSColor(srgbRed: 0.61, green: 0.45, blue: 0.29, alpha: 1))
}
// 灯光晕（暖色叠层）
let glowRect = NSRect(x: px, y: CGFloat(H) - py - ph, width: pw, height: ph)
let glowGrad = NSGradient(colors: [NSColor(srgbRed: 1, green: 0.85, blue: 0.6, alpha: 0.18),
                                  NSColor(white: 1, alpha: 0)])!
glowGrad.draw(in: glowRect, relativeCenterPosition: NSPoint(x: 0.3, y: 0.8))
NSGraphicsContext.restoreGraphicsState()
strokeRect(px, py, pw, ph, NSColor(srgbRed: 0.7, green: 0.72, blue: 0.78, alpha: 1), lineWidth: 2)
// 照片说明条（与 r-caption 文字区交叉，照片优先）
rect(px, py + ph - 44, pw, 44, NSColor(white: 0, alpha: 0.55), radius: 0)
text("书库实景 · PHOTO（程序绘制照片色块）", px + 18, py + ph - 34, 16, white)

// 青绿白字色块（keep），与右栏文字区交叉
let bx2: CGFloat = 624, by2: CGFloat = 1040, bw2: CGFloat = 456, bh2: CGFloat = 150
rect(bx2, by2, bw2, bh2, NSColor(srgbRed: 0.06, green: 0.47, blue: 0.43, alpha: 1), radius: 14)
rect(bx2, by2, 12, bh2, NSColor(srgbRed: 0.18, green: 0.83, blue: 0.75, alpha: 1), radius: 6)
text("新书推荐", bx2 + 36, by2 + 34, 44, white, bold: true)
text("NEW ARRIVALS", bx2 + 38, by2 + 100, 17, NSColor(srgbRed: 0.84, green: 1, blue: 0.96, alpha: 1))

// 右栏说明文字（text，区域从 banner 同一起点开始以制造交叉）
text("深色预览使用说明", bx2, 1236, 24, ink, bold: true)
text("① 在图上框选文字区、照片保护区与不转换区；", bx2, 1284, 17, bodyColor)
text("② 区域格式可保存为 JSON，下次直接导入；", bx2, 1318, 17, bodyColor)
text("③ 交叉时 KEEP > PHO > TXT，边缘羽化；", bx2, 1352, 17, bodyColor)
text("④ 输出与原图同尺寸，鼠标悬停可回溯原坐标。", bx2, 1386, 17, bodyColor)
text("浅灰注释 GRAY NOTE：低对比区域会在提示图中标出。", bx2, 1430, 14, grayText)

// 红色馆藏章（keep）：压在照片右下角，与照片/说明文字三方重叠
let sx: CGFloat = 470, sy: CGFloat = 1386, sw: CGFloat = 132, sh: CGFloat = 96
rect(sx, sy, sw, sh, NSColor(srgbRed: 0.69, green: 0.22, blue: 0.18, alpha: 1), radius: 10)
strokeRect(sx + 10, sy + 10, sw - 20, sh - 20, NSColor(white: 1, alpha: 0.85), lineWidth: 3)
text("馆藏章", sx + sw / 2, sy + 30, 34, white, bold: true, align: .center)

// 页脚
text("市立图书馆数字馆藏 · 深色版预览本地转换样张 · 无文字识别 · LOCAL PNG TOOL",
     64, 1540, 15, NSColor(srgbRed: 0.42, green: 0.47, blue: 0.55, alpha: 1))

// ---- 写出 PNG ----
let pngURL = URL(fileURLWithPath: outDir).appendingPathComponent("page.png")
let pngData = rep.representation(using: .png, properties: [:])!
try pngData.write(to: pngURL)

// ---- 写出与绘制坐标一致的区域 JSON（schema 与 src/regions.js 对齐） ----
let regions: [[String: Any]] = [
  ["id": "r-masthead", "type": "keep", "x": 56, "y": 160, "width": 1088, "height": 144, "feather": 10, "priority": 3, "label": "顶部深蓝白字条"],
  ["id": "r-title", "type": "text", "x": 56, "y": 326, "width": 1088, "height": 228, "feather": 10, "priority": 1, "label": "章节标题正文与淡色小字"],
  ["id": "r-table", "type": "text", "x": 56, "y": 572, "width": 1088, "height": 392, "feather": 10, "priority": 1, "label": "浅底表格"],
  ["id": "r-photo", "type": "photo", "x": 64, "y": 1040, "width": 520, "height": 420, "feather": 12, "priority": 2, "label": "书库照片"],
  ["id": "r-caption", "type": "text", "x": 90, "y": 1396, "width": 420, "height": 52, "feather": 8, "priority": 1, "label": "照片说明条"],
  ["id": "r-banner", "type": "keep", "x": 616, "y": 1032, "width": 472, "height": 166, "feather": 10, "priority": 3, "label": "青绿白字色块"],
  ["id": "r-right", "type": "text", "x": 616, "y": 1040, "width": 472, "height": 430, "feather": 12, "priority": 1, "label": "右栏说明（与色块交叉）"],
  ["id": "r-stamp", "type": "keep", "x": 462, "y": 1378, "width": 148, "height": 112, "feather": 8, "priority": 3, "label": "红色馆藏章"],
]
let doc: [String: Any] = [
  "schema": "library-darkify/regions@1",
  "version": 1,
  "image": ["name": "page.png", "width": W, "height": H],
  "settings": ["featherDefault": 8, "localRadius": 3, "boost": 0.55, "gamma": 0.85],
  "regions": regions,
]
let jsonURL = URL(fileURLWithPath: outDir).appendingPathComponent("regions.json")
let jsonData = try JSONSerialization.data(withJSONObject: doc, options: [.prettyPrinted])
try jsonData.write(to: jsonURL)

print("realistic fixture written: \(pngURL.path)")
print("regions written: \(jsonURL.path)")

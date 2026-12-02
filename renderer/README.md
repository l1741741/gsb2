# 馆藏页深色预览转换工具（Library Darkify）

给图书馆馆藏页做**深色版预览**的本地 PNG 转换工具。一张图上同时有黑字白纸、照片、
浅底表格、白字色块和透明区域；工具**不做文字识别**，由用户标注三类区域，再按显式
优先级与羽化边缘做像素级转换。全程本地运行，零运行时第三方依赖（Node 内置模块 +
浏览器原生 Canvas API）。

- 网页工具：`npm run serve` 后打开 <http://localhost:4173/app/>（首次打开自动载入程序生成示例）
- 命令行：`node scripts/convert-cli.mjs ...`（见下文）
- 自动化验证：`npm test`（31 项）、`npm run verify`（多缩放级别证据）

> 本目录同时保留任务起点的独立 Canvas 2D 场景基线：`demo/` 与 `tests/renderer.test.js`
> （`src/scene.js`、`src/renderer.js`），与本工具互不依赖。

## 需求对照

| 需求 | 实现 | 证据 |
| --- | --- | --- |
| 1. 标注文字区/照片保护区/不转换区，格式可保存 | 网页拖拽框选、列表编辑、保存/导入 `library-darkify/regions@1` JSON；CLI 消费同一格式 | `src/regions.js`、`app/app.js`、`examples/regions.json`、`tests/regions.test.js` |
| 2. 淡色小字与灰阶底可读；透明区不填黑；原文件不改 | 区域分位拉伸 + 局部细节补偿 + WCAG 对比度度量；Alpha 逐像素保留、透明像素逐字节恢复；只读写新文件 | `src/darkify.js`、`src/color.js`；`tests/darkify.test.js`、`tests/verification.test.js` |
| 3. 交叉有明确优先关系；边缘无清楚矩形色块 | 规则 `keep(3) > photo(2) > text(1)`，同级按标注顺序；内羽化 smoothstep 权重合成；交叉报告胜者 | `src/regions.js` `resolvePoint/findOverlaps/coverageContinuous`；`verify-properties.js` 边缘剖面断言 |
| 4. 并排预览、低对比提示、处理区域图、输出回原坐标 | 左右并排同步缩放/滚动；琥珀瓦片提示 + 列表；区域图（编号/交叉斜线/坐标网格）；悬停坐标与像素回溯；输出与输入同尺寸 1:1 | `app/`、`src/region-map.js`、`probePixel`；`examples/library-page-compare.png`、`examples/library-page-map.png` |
| 5. 程序生成文本样块/照片色块/重叠保护区并验证多缩放 | 共享版面 `src/sample-layout.js` + 软件光栅 `src/software-canvas.js`，scale=1/2/3 同一组 13 项断言 | `npm test` 中 `tests/verification.test.js`；`npm run verify`；`examples/scales/` |

## 快速开始

环境：Node.js ≥ 20（测试与 CLI），现代浏览器（网页工具）。无需 `npm install`。

```sh
cd renderer

npm test            # node --test：31 项单元/集成/多缩放测试
npm run verify      # 运行 scale 1/2/3 属性断言，生成 examples/ 证据图与报告
npm run generate    # 生成示例 PNG 与区域 JSON（examples/、examples/scales/）
npm run smoke:app   # 用 DOM/Canvas 桩在 Node 中冒烟加载 app/app.js
npm run serve       # 启动静态服务（python3 -m http.server 4173）
```

浏览器打开 <http://localhost:4173/app/>。若 4173 被占用，可自行换端口：

```sh
python3 -m http.server 8000        # 然后访问 http://localhost:8000/app/
```

macOS 上还可以运行可选脚本，用 AppKit/CoreText 生成带**真实中文**的样张
（需要 `swift`，仅用于人工目视调优；权威跨平台示例是 JS 生成的那套）：

```sh
swift scripts/make-realistic-fixture.swift "$PWD/examples/realistic"
node scripts/convert-cli.mjs \
  --input examples/realistic/page.png \
  --regions examples/realistic/regions.json \
  --output examples/realistic/page-dark.png \
  --map examples/realistic/page-map.png \
  --report examples/realistic/report.json
```

## 网页工具

1. **载入图像**：「打开 PNG」选择本地图片（浏览器原生解码，支持 PNG/JPEG/WebP 等），
   或点「生成示例图」载入程序生成的馆藏页；打开页面时也会自动载入示例。
   文件只在本机内存中处理，不会上传，也不会改写原文件。
2. **标注区域**：左侧工具选择
   - `文字区`（快捷键 `T`，蓝色，默认优先级 1）：黑字白纸、正文、浅底表格；
   - `照片保护`（`P`，绿色，优先级 2）：照片/图片色块，原像素保留；
   - `不转换区`（`K`，橙色，优先级 3）：白字色块、标识、印章等，完全保留；
   - `选择/移动`（`V`）：点选区域、拖动移动；`Delete/Backspace` 删除选中；`Esc` 取消。
   在任一预览上拖拽即可框选；新区域羽化取「新区域羽化」滑块（默认 8px）。
3. **编辑**：右侧面板可改类型（类型切换会重置为该类型默认优先级）、
   X/Y/宽/高（自动限制在图像内）、羽化（0–60）、优先级数字（0–99，可覆盖默认）、备注。
   「文字对比增强」滑块控制局部细节补偿强度（0–1，默认 0.55）。
4. **预览与分析**：
   - 左右两张画布为**原图 / 深色预览**，缩放与滚动同步；缩放按钮、`Ctrl/⌘+滚轮` 缩放；
     透明区域以棋盘格表示，不会被填成黑底。
   - 底部状态栏随鼠标显示**原图像素坐标**（输出同坐标，1:1 回溯）、
     源 RGBA → 输出 RGBA、以及该点生效的区域与优先级覆盖链。
   - 「低对比提示」面板列出源对比度不足的瓦片（含坐标、源/输出 WCAG 对比度），
     点击可在图上高亮；地图与预览上的琥珀虚线瓦片对应这些区域。
   - 「处理区域图」按原图像素坐标绘制全部区域、编号徽标（`id 类型 P优先级`）、
     交叉重叠斜线与低对比瓦片，带坐标网格；可勾选图层。
5. **保存与导出**：
   - 「保存区域 JSON」下载 `<图像名>.regions.json`；「导入区域 JSON」回读并校验
     schema 与图像尺寸（坐标必须对应同一张图）。
   - 「导出深色 PNG」导出与原图同尺寸、Alpha 保留的结果；
     「导出区域图」导出带图例的地图 PNG；「导出报告」导出完整 JSON 分析报告。

## 区域文件格式

```json
{
  "schema": "library-darkify/regions@1",
  "version": 1,
  "image": { "name": "library-page.png", "width": 1000, "height": 1400 },
  "settings": { "featherDefault": 8, "localRadius": 3, "boost": 0.55, "gamma": 0.85 },
  "regions": [
    { "id": "r-table", "type": "text", "label": "浅底表格",
      "x": 56, "y": 472, "width": 888, "height": 372,
      "feather": 8, "priority": 1 }
  ]
}
```

- 坐标全部是**原图像素坐标**，原点在左上角；输出与输入同尺寸，像素一一对应。
- `type` 仅允许 `text | photo | keep`；`feather` 0–200（保存时按 0–60 由 UI 给出，
  解析时收敛到合法范围）；`priority` 可省略（取类型默认）或为 0–99 整数。
- 交叉优先关系：**`keep`(3) > `photo`(2) > `text`(1)**；同优先级按数组顺序，
  后者在合成时后画、覆盖前者。地图、报告与状态栏都会显式给出每个交叉的胜者。
- 羽化采用**内羽化**：权重在矩形内部距边 `feather` 像素内以 smoothstep 从 0 过渡到 1，
  框外权重恒为 0——处理不会泄漏到标注框外，边缘是渐变而非硬矩形。

## 命令行

```sh
node scripts/convert-cli.mjs \
  --input examples/library-page.png \
  --regions examples/regions.json \
  --output examples/library-page-dark.png \
  --map examples/library-page-map.png \
  --report examples/library-page-report.json \
  --probe 700,960
```

参数：`--input`（必填）、`--regions`、`--output`（默认 `<input>-dark.png`）、
`--map`（区域图 PNG）、`--report`（报告 JSON）、`--probe x,y`（打印该坐标的
源/输出 RGBA 与覆盖链）、`--boost 0..1`、`--radius <px>`（局部模糊半径，
默认按短边自适应 2–8）、`-h`。CLI 只读输入文件，绝不写回原路径。

也可以用 npm 透传参数：`npm run convert -- --input page.png --regions regions.json`。

## 处理算法（`src/darkify.js`）

1. **Alpha 优先**：全程 RGBA 直处理；Alpha 通道原样复制；完全透明像素在基础缓冲、
   区域合成后两次逐字节恢复，任何混合路径都不可能把透明区填成黑底。
2. **亮度场与局部背景**：计算 WCAG 相对亮度 `Y`，并用可分离盒式模糊得到局部背景
   亮度 `Yb`（半径按图像短边自适应）。
3. **文档深色映射**：对文字区取区内亮度 3%/97% 分位作为墨/纸锚点（未标注区域用
   全图 2%/98%），把源亮度坐标拉伸到 `u∈[0,1]`，再沿「暗纸面 `#171920` → 亮字
   `#edf0f7`」双端色板按 `pow(u, gamma)` 映射。淡色小字/灰阶底因此被拉开到输出
   对比区间。
4. **局部细节补偿**：对 `Y - Yb < 0`（比局部背景暗的笔画/网格线）按强度 `boost`
   额外把 `u` 推向亮端；平坦底色 `Y≈Yb` 不受影响，不会把灰底误提亮。
5. **分区变换与优先级合成**：每个区域生成自己的变换层（`text` 用上述映射；
   `photo/keep` 为原像素恒等层），按优先级升序，用羽化覆盖权重把层混合到结果上；
   `mask=1` 处直接取层颜色，高优先级区域在交叉内部完全生效。
6. **低对比分析**：文字区内按约 `短边/20`（32–96px）网格切瓦片，要求与区域重合
   过半且亮度跨度足够（排除空白瓦片），用 q8/q92 亮度计算源/输出 WCAG 对比度；
   源 < 4.5 或输出仍 < 4.5 的瓦片进入提示与报告。
7. **报告与回溯**：报告含每个区域的源/输出对比度、提示瓦片（坐标+指标）、
   两两交叉与胜者、汇总计数；`probePixel` 给出任意坐标的完整回溯信息。

### PNG 编解码（`src/png-codec.js`，仅 Node/CLI/测试使用）

零依赖实现，基于 `node:zlib` 与手写 CRC32：编码器支持 8 位 RGBA，逐行在
None/Sub/Up/Average/Paeth 中按绝对字节和选最优滤波器；解码器支持 8 位
RGB/RGBA/灰度/灰度+Alpha、调色板（1/2/4/8 位）、子字节灰度展开与 16 位取高字节，
还原全部 5 种滤波器，并校验块 CRC。**不支持 Adam7 隔行 PNG**（会给出明确错误；
网页版走浏览器原生解码，不受此限制）。该解码器有针对 CoreGraphics/ffmpeg 真实
编码器输出的兼容测试（`tests/png-codec.test.js` 中真实样张断言）。

## 目录结构

```
renderer/
├── app/                         网页工具
│   ├── index.html               布局与全部控件（中文）
│   ├── styles.css               深色 UI / 响应式 / 棋盘格透明背景
│   └── app.js                   状态、指针坐标换算、画布绘制、文件与导出
├── src/
│   ├── darkify.js               转换引擎、提示分析、报告、probePixel
│   ├── regions.js               区域模型、schema 校验、优先级、羽化掩码、交叉
│   ├── color.js                 相对亮度/WCAG 对比/分位数/盒式模糊
│   ├── geometry.js              矩形与坐标工具、颜色解析
│   ├── png-codec.js             Node 零依赖 PNG 编解码
│   ├── region-map.js            处理区域图绘制（面向 Painter 接口）
│   ├── sample-layout.js         程序示例版面/区域/探针（浏览器与 Node 共用）
│   ├── software-canvas.js      软件 RGBA Canvas + 5×7 点阵字体（Node 出图）
│   ├── sample.js                Node 示例构建（scale 因子）
│   └── verify-properties.js     多缩放属性断言（测试与 verify 脚本共用）
├── scripts/
│   ├── convert-cli.mjs          命令行转换
│   ├── generate-examples.mjs    生成 examples/ 示例
│   ├── verify.mjs               多缩放验证 + 证据图 + 报告
│   ├── app-smoke.mjs            DOM 桩冒烟（npm run smoke:app）
│   └── make-realistic-fixture.swift  macOS 真实中文样张（可选开发辅助）
├── tests/                       node:test（31 项；含原 Canvas 基线 6 项）
├── demo/                        任务起点的 Canvas 2D 场景基线（保留可运行）
└── examples/                    生成的示例与验证证据（可随时重新生成）
    ├── library-page.png / -dark.png / -map.png / -compare.png
    ├── regions.json
    ├── verification-report.json
    ├── scales/                  scale 1/2/3 输入 PNG 与区域 JSON
    └── realistic/               Swift 真实中文样张及其转换/地图/报告
```

## 验证结果（本次交付时）

- `npm test`：**31 / 31 通过**（约 11 s）。其中 `tests/verification.test.js`
  对 scale = 1/2/3 各跑 13 项断言：尺寸一致、Alpha 逐像素保留、透明像素不变、
  输入缓冲不被修改、三处交叉的精确优先级像素、白纸变暗、黑字变亮、
  淡色小字与灰阶表格对比度达标、提示瓦片检出、交叉报告、边缘羽化平滑剖面。
- `npm run verify`：三个缩放级别全部 `13/13`；关键可读性指标跨缩放一致：

  | 样块 | 源 WCAG 对比度 | 输出对比度（scale 1/2/3 相同量级） |
  | --- | --- | --- |
  | 淡色小字 `#9aa0a6` / 白纸 | 2.64 | 15.39 |
  | 浅底灰字表格行 `#a8abb2` / `#f6f7f9` | 2.15 | 11.55 |

  边缘平滑度（合成白场 + keep 矩形，羽化 12·scale）：最大相邻亮度跳变
  0.056 / 0.031 / 0.020（随缩放减小），过渡渐变步数 23 / 47 / 69，无单点硬台阶。
- 解码器兼容：`npm run verify` 调用本机 ffmpeg 生成 testsrc PNG（libpng 编码）
  并解码转换；`tests/png-codec.test.js` 直接断言 Swift/AppKit（CoreGraphics）
  写出的 `examples/realistic/page.png` 关键像素颜色与透明角。
- 目视证据：`examples/library-page-compare.png`（原图｜深色预览｜区域图三联）、
  `examples/realistic/page-dark.png`（真实中文样张的深色结果）。

## 边界与说明

- 本工具**不做 OCR/版面识别**：文字区由用户标注（或导入保存的区域 JSON）；
  未标注区域走全图默认文档深色化。
- 所有处理在本机完成，无网络请求、无遥测、无第三方依赖；输入文件只读，
  输出始终是新文件或浏览器下载。
- 网页版可打开浏览器能解码的任意图片格式并导出 PNG；CLI 的 PNG 编解码器聚焦
  常见 8 位非隔行 PNG，隔行或特殊位深请用网页版。
- 区域坐标与图像像素一一对应，缩放预览只改变显示尺寸；状态栏与报告中的坐标
  始终是原图像素坐标。

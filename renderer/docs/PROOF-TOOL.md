# 视差展签 · 三层校样台（Parallax Proofing Tool）

给交互展签主图拆层（远景 / 中景 / 前景）做本地校样的零依赖工具：
读入分层透明 PNG 与矩形取景框清单，拖动视点同时移动水平/竖直，
实时预览每层偏移与最终合成；自动找出视点路径上**第一个露空采样位置**，
输出位置、露空像素数与「合成 + 诊断」两张 PNG。浏览器预览与 Node/CLI
导出共用同一套坐标映射和像素缓冲，不存在「预览一套、导出一套」。

- 网页校样台：`proof/`（原生 ES Module + Canvas 2D，无构建、无第三方依赖）
- 同构核心：`src/parallax/`（浏览器与 Node 共用，纯 JS）
- 命令行：`tools/proof-cli.mjs`（路径检测 / 定点渲染 / PNG 导出）
- 样片与坐标核对：`samples/parallax/`、[`samples/parallax/PATH-NOTES.md`](../samples/parallax/PATH-NOTES.md)
- 测试：`tests/parallax.test.js`（17 个测试含 CLI 端到端坐标锁定）

## 快速开始

```sh
cd renderer
npm install        # 本工具零依赖；仅基线 package 元数据，Node 20+ 即可
npm run sample     # 生成内置三层样片 PNG 与 project.json（npm test 会自动生成）
npm test           # 跑全部测试（含核心分类、路径首漏、PNG 编解码、CLI 端到端）
npm run demo       # 启动静态服务器 http://localhost:4173
```

浏览器打开 **<http://localhost:4173/proof/>** 即自动加载内置样片。
（`npm run demo` 的服务器根目录是 `renderer/`，同时保留基线 demo：
<http://localhost:4173/demo/>。若 4173 被占用，可自行
`python3 -m http.server 4188` 后访问 <http://localhost:4188/proof/>。）

命令行直接出检测结果：

```sh
npm run proof
# 产物：out/proof/first-gap-composite.png、first-gap-diagnostic.png、
#       report.json、trace.csv
```

## 网页校样台功能

| 需求 | 实现 |
|---|---|
| 读分层图 + 矩形取景框，每层位置/有效画布/视差系数 | 启动自动载入内置样片；「打开本地工程文件夹」选择含 `project.json` 与 `images/` 的目录（`webkitdirectory`，按相对路径匹配 PNG）；也可经静态服务器放自己的工程后改 URL |
| 水平、竖直同时移动视点 | 两个滑块 + 数字输入（范围来自清单 `viewRange`），舞台上直接拖动（右/下为正），方向键 1px、Shift+方向键 10px |
| 给定移动范围，预览每层偏移与最终合成 | 滑块上下限即 `viewRange`；图层卡片显示 p、画布、位置、实时 `Δ` 与框内矩形，并给出该层当前视点下的**真实像素缩略图**；舞台叠加各层画布框、静止→当前偏移虚线向量与名称标签 |
| 冻结任意位置对照静止状态 | 「📌 冻结当前位置」生成冻结点，侧栏并排渲染**静止 (0,0)** 与**冻结点**合成缩略图及各自露空数，可一键把主预览定位到冻结点 |
| 露空单独标记 + 坐标归因 | 「露空诊断」模式把露空像素着色：红 = 映射回底层画布后越出底层有效画布（`outside-bottom-canvas`），橙 = 在底层画布内但底层 PNG 该像素 alpha 不足（`bottom-transparent`）；底部统计实时计数与包围盒；悬停像素的检查器给出框内坐标、设计坐标、分类、映射回底层的源坐标，以及三层各自采样到的源坐标/RGBA/alpha 链 |
| 前景透明孔透下层不算露空 | 覆盖判定是所有层 alpha>0 的并集；样片 near 的大框孔与两个圆孔下有 mid/far，静止检测 0 露空 |
| 路径首漏 + 步长用户设置 + 两张 PNG | 路径卡片设置弧长步长（px）、可编辑 waypoint JSON；运行后给出首漏采样序号/视点/弧长/露空数/分类/包围盒，绘制全程轨迹图（绿=安全、红=露空、白圈=首漏），并排显示首漏合成/诊断缩略图（即导出源），可定位主预览、下载两张 PNG 与轨迹 CSV |
| 移动范围安全图 | 「扫描范围」按网格统计 `viewRange` 内露空数，热力图叠加路径，点击格子跳转视点 |
| 预览与导出同坐标 | 网页与 CLI 都调用 `renderFrame` / `findFirstGap`；网页缩略图与下载文件是同一 RGBA 缓冲经 `putImageData`/`toBlob` 或同一 `encodePng` 产出 |

导出的 PNG 都是取景框原始像素尺寸（样片 1280×720），诊断图含分类色与
取景框/各层画布框/露空包围盒；颜色图例：**红 `rgb(255,59,48)` 出底层画布**，
**橙 `rgb(255,149,0)` 底层自身空像素**，青框为取景框，黄/绿/紫框依次为
远/中/近层有效画布映射框。

## 工程清单 schema（`project.json`）

```jsonc
{
  "version": 1,
  "name": "我的三层校样工程",
  "frame": { "x": 0, "y": 0, "width": 1280, "height": 720 }, // 矩形取景框（设计坐标）
  "backdrop": "#050b14",        // 合成时所有层之下的不透明底色（露空处在合成图上显示它）
  "coverageAlpha": 1,           // alpha >= 该值算「有效覆盖」，默认 1（任何非全透明）
  "viewRange": { "x": [-260, 340], "y": [-200, 240] },        // 滑块/扫描范围（可省略，省略取框 1/4）
  "layers": [                   // 顺序必须是 远景(底层) → 中景 → 前景(顶层)
    {
      "id": "far",              // 唯一 id，图片 Map 与诊断分类都用它
      "name": "远景·背景",
      "src": "images/far.png",  // 相对 project.json 的 PNG 路径（文件夹载入时按后缀/文件名匹配）
      "position": { "x": -60, "y": -40 },       // 有效画布左上角在设计坐标中的位置
      "canvas": { "x": 0, "y": 0, "width": 1400, "height": 800 }, // PNG 源像素有效矩形；省略=整图
      "parallax": { "x": 0.25, "y": 0.25 },     // 视差系数，非负；0=锁死在框上，1=与视点 1:1 反向移动
      "visible": true,           // 可选，false 不参与合成与覆盖判定
      "guideColor": "#ffd23f"    // 可选，标注框颜色
    }
    // …mid、near
  ],
  "path": {                     // 示例检测路径（可选；CLI analyze 默认用它）
    "name": "水平安全 + 斜移露边",
    "step": 2,                  // 弧长采样步长（设计像素），网页里可临时改
    "points": [ { "x": 0, "y": 0 }, { "x": 160, "y": 0 }, { "x": 300, "y": 180 } ]
  }
}
```

素材要求：PNG（建议 8-bit RGBA、非隔行），画在带留边的透明画布上；
留边要按 `parallax × 最大视点位移` 预留。PNG 内透明像素会透出下层，
PNG/`canvas` 矩形之外则是「素材外」，在诊断中按露空归因处理。

### 坐标与采样模型（权威定义）

1. 设计坐标与 PNG 像素 1:1，y 向下；框缓冲像素 `(px,py)` ↔ 框内坐标。
2. 视点 `v` 下，层有效画布在框内的目标矩形：
   `R = { x: position.x - frame.x - parallax.x*v.x, y: position.y - frame.y - parallax.y*v.y, w: canvas.width, h: canvas.height }`。
3. 框像素格 `(px,py)` 采样源像素
   `sx = floor(canvas.x + px - R.x)`、`sy = floor(canvas.y + py - R.y)`；
   源索引越界或 alpha < `coverageAlpha` 视为该层未覆盖。
4. 露空 = 所有可见层都未覆盖该框像素。归因时把该点映回**最底层 `layers[0]`**：
   落在其 `canvas` 矩形外 → 类型 1 `outside-bottom`；在内但底层 alpha 不足 →
   类型 2 `bottom-empty`。
5. 合成：从远到近对每层做 source-over；底衬为不透明 `backdrop`。
6. 路径采样：折线按累计弧长在 `0, step, 2step, …` 处取点，并强制包含终点；
   每点跑覆盖分析，记录全程轨迹；第一个 `gapCount>0` 的样点即首漏，
   并在该精确 `view` 上渲染合成/诊断。

## 命令行用法

```sh
# 路径检测（默认读清单里的 path；--step 可覆盖步长）
node tools/proof-cli.mjs analyze --project samples/parallax/project.json \
  [--step 2] [--out out/proof]

# 任意视点定点导出（合成 + 诊断 + 统计 JSON）
node tools/proof-cli.mjs render --project samples/parallax/project.json \
  --vx 244.72 --vy 108.93 --out out/frame
```

`analyze` 的 `report.json` 含首漏 `sampleIndex / view / pathDistance /
gapPixelCount / outsideBottomCanvas / bottomTransparentPixels / gapBounds`
与完整 `trace`；`trace.csv` 每个采样点一行坐标与计数，方便美术逐点核对。
CLI 自带零依赖 PNG 编解码（`src/parallax/png-codec.js`）：
编码 8-bit RGBA；解码支持非隔行 color type 0/2/3/4/6 与位深 1/2/4/8/16
（含 PLTE/tRNS）；Adam7 隔行会给出明确报错，导出时选非隔行即可。

## 自己的工程怎么校

1. 建一个目录，放 `project.json` 和 `images/*.png`（结构同上）。
2. 方式 A（推荐，功能完整）：在 `renderer/` 下起静态服务器
   （`npm run demo` 或 `python3 -m http.server 4188`），把工程目录放到
   `renderer/` 下（例如 `renderer/my-proof/`），浏览器开
   `http://localhost:4173/proof/` 后点「加载内置样片」旁的流程……
   更直接的是点「打开本地工程文件夹」选择你的目录（File API 读取，无需上传）。
3. 方式 B：命令行直接 `node tools/proof-cli.mjs analyze --project /path/to/project.json --out /path/to/out`。
4. 在网页里拖到可疑位置用检查器归因；或先跑路径检测拿首漏与两张 PNG，
   对照 `PATH-NOTES.md` 的算法核对留边。

## 代码结构

```
renderer/
  proof/                  网页校样台（index.html + styles.css + app.js，原生 ESM）
  src/parallax/
    geometry.js           清单校验/归一化、坐标映射、路径弧长采样
    raster.js             RGBA 缓冲与图元（生成样片、诊断描边共用）
    composite.js          覆盖分析、露空分类、source-over 合成、诊断图、像素检查、范围扫描
    path.js               findFirstGap / tracePath / 底层余量几何
    png-codec.js          Node 侧 PNG 编码/解码（不被浏览器导入）
  tools/
    generate-sample.mjs   确定性生成三层样片 PNG + project.json
    proof-cli.mjs         analyze / render 命令行
  samples/parallax/       内置样片 + PATH-NOTES.md（像素坐标核对）
  tests/parallax.test.js  核心/编解码/CLI 端到端测试
```

既有 `src/scene.js`、`src/renderer.js` 与 `demo/` 基线保持不变，
校样台是并列的新能力，不依赖也不修改场景渲染器。

## 验证情况

- `npm test`：17/17 通过（原 CanvasRenderer 6 个 + 校样核心 11 个）。
  其中 CLI 端到端测试锁定样片首漏 `#149 @ (244.7238, 108.9306)`、
  720 露空像素、诊断图右缘红色值，以及静止点 0 露空。
- 已实际运行生成器与 CLI，产物见 `out/proof/`（gitignore 的运行期目录），
  并人工核对过三张样片与首漏合成/诊断 PNG 的像素内容。
- 页面所有 DOM 引用 id 与模块导入导出做过静态一致性校验；全部 JS 通过
  `node --check`；静态服务器对 `/proof/`、模块与 PNG 的响应和 MIME 已验证。
- 本会话的命令沙箱禁止启动图形浏览器（Chromium 的 Mach 端口注册被
  Seatbelt 拒绝），因此网页的人工目视验证请在你本机执行
  `npm run demo` 后打开 `/proof/`；核心渲染与浏览器调用的是同一份模块代码。

# board-clean · 旧展板扫描件排版清稿工具

把不均匀灰底的旧展板扫描件交给排版前，用本工具完成：

- **明暗不匀纠正**（暗角、渐变、阴影斑）——以配置中标注的**空白采样处**为依据做空间平场校正，不是整图统一减亮度；
- **处理例外保留**——图章（彩色印泥）、照片（连续调彩色）、淡铅笔线（细弱笔画）按原图坐标标注为保护区域，清稿时分层处理；
- **重叠规则确定**——多块保护区重叠时按类型优先级 + id 确定性叠绘，边缘高斯羽化，不产生新色带；
- **三类产物 + 并排定位**——排版清稿、亮度修正图、未确信区域图（同尺寸同坐标），外加一张四图并排定位页和 `report.json` / `warnings.txt`；
- **可生成验证样本**——内置确定性样本生成器，产出带网格、弱线、图章（含压在照片上的重叠）、照片和暗阴影的合成扫描件与配套配置，并有 49 项自动化测试覆盖边缘、多保护区重叠、原图不被覆盖等验收点。

零第三方依赖（PNG 编解码只用 Node 内置 `zlib`/`fs`），Node.js 20+。核心处理模块是同构 ESM，CLI 与浏览器标注台共用同一套代码。

---

## 快速开始

```sh
cd board-clean

npm run gen-samples     # 生成 samples/board.png、board-gray.png、edge.png 与 4 份配置
npm test                # 49 项 node:test 测试（编解码/几何/明暗/流水线/CLI/静态服务器）

npm run process         # 处理 samples/sample.config.json（空白采样覆盖暗阴影，无警告）
npm run process-darkgap # 处理 sample-darkgap.config.json（故意删掉阴影内采样 → 产出 W1 警告）
npm run serve           # 浏览器标注台：http://127.0.0.1:4180/web/
```

也可以直接用 node 调用 CLI：

```sh
node src/cli.js gen-samples --out samples
node src/cli.js process --config /path/to/your.config.json
node src/cli.js process --config cfg.json --out /path/to/out --strict-warnings
node src/cli.js serve --port 4180
```

`process` 成功后在输出目录（配置的 `outputDir`，或 `--out`，默认配置文件旁的 `out/`）写出：

| 文件 | 内容 |
|---|---|
| `clean-master.png` | **排版清稿**：纸底洗白、墨线/网格/文字清晰；图章红色与照片彩色按规则保留 |
| `brightness-corrected.png` | **亮度修正图**：平场校正后的全图（未做黑白化），可对比明暗纠正效果 |
| `uncertainty-map.png` | **未确信区域图**：置信热力 + 暗区警告框（W1…）+ 全部保护区/采样区编号框 |
| `compare-side-by-side.png` | **并排定位页**：原图/修正/清稿/未确信四面板，等比例、同坐标网格、同套框与编号 |
| `report.json` | 机器可读报告：配置回显、采样测量、增益参数、重叠明细、警告、输入 SHA-256、输出路径 |
| `warnings.txt` | 中文提示清单（含警告位置、最近采样、处理建议） |

存在 `warning` 级提示时默认退出码仍为 0（产物照常写出）；加 `--strict-warnings` 则退出码 2，便于脚本/CI 校验。配置或图片错误退出码 1。

---

## 配置文件（全部使用原图坐标）

配置是一个 JSON。所有形状坐标都是**输入 PNG 的原始像素坐标**，原点左上角，与输出图像素一一对应，工具不做任何缩放换算。

```json
{
  "image": "board.png",
  "outputDir": "out",
  "coordinateSpace": "original",
  "feather": 5,
  "processing": {
    "paperTarget": 246,
    "minGain": 0.6,
    "maxGain": 2.2,
    "darkPaperLevel": 160,
    "basisRadius": 260,
    "gridCell": 48,
    "sampleScale": 240,
    "line": { "whitePoint": 242, "blackPoint": 118, "knee0": 0.30, "knee1": 0.72,
              "signalStrength": 24, "localSigma": 1.8, "denoiseSigma": 0.8 },
    "stamp": { "chromaLow": 16, "chromaHigh": 64 }
  },
  "regions": [
    { "id": "stamp-1", "kind": "stamp", "label": "右上红色图章",
      "shape": "rect", "x": 928, "y": 66, "width": 168, "height": 192, "feather": 6 },
    { "id": "photo-1", "kind": "photo", "label": "左侧照片",
      "shape": "rect", "x": 172, "y": 162, "width": 386, "height": 286, "feather": 5 },
    { "id": "pencil-1", "kind": "pencil", "label": "中部淡铅笔线草图",
      "shape": "rect", "x": 596, "y": 498, "width": 338, "height": 226, "feather": 4 }
  ],
  "blankSamples": [
    { "id": "b1", "label": "左上空白", "shape": "rect", "x": 36, "y": 36, "width": 130, "height": 86 }
  ]
}
```

### 形状写法

- 矩形：`{ "shape": "rect", "x", "y", "width", "height" }`（也接受 `x1/y1/x2/y2`）；
- 椭圆：`{ "shape": "ellipse", "cx", "cy", "rx", "ry" }`；
- 多边形：`{ "shape": "polygon", "points": [[x, y], ...] }`（≥3 点）。

`shape` 字段也可写成 `type`；省略时按 rect 处理。坐标允许略微超出图像，光栅化时自动裁剪。

### 保护区 `regions[]`

| `kind` | 含义 | 默认处理 `treatment` | 优先级 | 清稿中的行为 |
|---|---|---|---|---|
| `stamp` | 图章（红/蓝等彩色印泥） | `stamp-ink` | 30 | 用通道色度/红度显著性提取彩色印泥，只把印泥叠到清白纸底上；纸底仍清成白色 |
| `photo` | 照片/连续调图片 | `photo-full` | 20 | 整区保留亮度修正后的彩色像素（不做黑白化、不做阈值） |
| `pencil`（或 `line`） | 淡铅笔线区域 | `line-enhance` | 10 | 区内用更灵敏但更严格的局部线信号增强，把细弱笔画稳定留下、不放大纸纹 |
| `region` | 其它处理例外 | `keep-color` | 15 | 整区保留修正后彩色 |

可选字段：

- `treatment`：`auto`（按 kind 默认）/ `stamp-ink` / `photo-full` / `line-enhance` / `keep-color` / `keep-clean`（仅标注框与报告，不改变像素）；
- `priority`：数字，越大越在上层；不填用 kind 默认；
- `feather`：边缘羽化过渡宽度（原图像素，默认用顶层 `feather`=5；`0` 为硬边）。

### 空白采样 `blankSamples[]`

标注**确定是空白纸**的矩形/形状（可以压到很淡的网格，但不要压到文字/图章/照片）。每个采样区会提取稳健纸色（通道 P80 分位，抗淡线/网格干扰）与质心。建议在画面四角、明暗不同的区域各放一处；**暗阴影/暗角里若也是空白纸，应在暗区内再放一个采样**，否则该暗区会被标记为「缺少空白依据」。

### 重叠规则（确定、可复现）

1. 每个区域先光栅化为二值掩码，再按 `feather` 做高斯羽化得到软 alpha；
2. 清稿底色是全局灰度清稿层（纸白软膝曲线 + 局部细线信号）；
3. 保护区按 `paintOrder` 逐层 `source-over` 合成：**优先级升序绘制（低优先级在底），同优先级按 `id` 字典序**；因此高优先级区域后画、位于上层。图章的印泥层还会乘色度显著性 alpha，所以**图章压在照片上时红印泥仍在最上层**；
4. 所有混合在 Float32 中按羽化 alpha 完成，边界是连续过渡；报告 `overlaps[]` 给出每对重叠的面积、上层 id 与规则说明。

---

## 处理原理（对应题目要求）

1. **读取**：自带 PNG 解码器支持灰度（color type 0，位深 1/2/4/8/16）、RGB、RGBA、灰度+alpha、调色板 PNG 与全部五种行滤波；带 alpha 的扫描件按白纸合成。CLI 与浏览器都能读灰度/彩色 PNG。
2. **明暗场（有依据的纠正）**：
   - 每个空白采样区给出 per-channel 稳健纸色（P80）、质心、面积与污染提示；
   - 用采样测量拟合全局趋势面（归一化坐标最小二乘），再用距离加权残差插值得到**样本锚定场**；
   - 同时把图像分成 `gridCell` 网格，取每格 P85 通道背景并平滑上采样，得到**图像局部背景场**（能反映阴影/污渍的真实形状）；
   - 两场按「到采样形状的距离」融合：采样区内近邻以样本测量为硬依据，远离采样时信任局部背景；
   - 校正增益 `g(x,y)=paperTarget / L_luma(x,y)` 钳制在 `[minGain, maxGain]`，**三通道同乘的中性增益**——空间上暗处增益大、亮处≈1，是平场校正而非统一减亮度，且不改变图章/照片的色彩比例。
3. **未确信判定**：逐像素计算置信度（默认高基线；暗度风险按有无采样依据加权；极端增益轻度惩罚）。当**局部纸色低于 `darkPaperLevel` 且像素距任何空白采样形状超过 `basisRadius`** 时标记暗像素，4 邻接连通域聚成警告框（过滤小面积），写入 `warnings`/`report` 并在未确信图上画红框与红色置信核心；没有任何采样时给出 `no-blank-samples` 全局警告；采样过小/疑似污染给出 info 提示。
4. **清稿曲线与淡线保留**：修正图亮度经「软膝 levels 曲线 + 局部背景差细线信号」映射为灰阶——高亮度纸区清成纯白并经轻度去噪抑制颗粒；浓墨/网格/文字接近黑；1px 淡铅笔线靠 `局部背景(σ≈1.8) − 原始亮度` 的暗差信号保留为可见灰线；`pencil` 区域使用更灵敏且更严格的线膝，只强化真实笔画。
5. **保护合成与防色带**：见上节重叠规则；羽化掩码 + Float32 混合 + 中性增益保证区域边缘无硬切、无新色带。
6. **定位与追溯**：三张正式输出与输入同尺寸；`compare-side-by-side.png` 用统一缩放、每 100px 坐标网格（每 500px 标注坐标）和同一套 S/P/L/R/B/W 编号框把四个面板对齐；浏览器台还提供鼠标坐标读数与 JSON 双向编辑。`report.json` 记录输入 SHA-256，CLI 全程只读原图。

---

## 浏览器标注台

```sh
npm run serve        # 或 node web/server.js --port 4180
# 打开 http://127.0.0.1:4180/web/
```

- 「打开 PNG」选择本地灰度/彩色 PNG（文件只在浏览器内处理，不上传）；
- 或「载入示例展板 / 边缘样本」直接拉取 `samples/` 下生成的样本与配套配置；
- 选择工具（空白采样 B / 图章 S / 照片 P / 淡线 L）后在图上拖矩形即可标注；右侧清单可删除，JSON 编辑器可直接改配置并「应用 JSON」；
- 「运行处理」在浏览器内用**同一个 `core/pipeline.js`** 跑出四张图，可逐张下载 PNG 与 `report.json`；鼠标移到结果图上显示原图像素坐标。

静态服务器只提供本包内文件，不接收上传、不联网。

---

## 样本与测试（要求 5 的验证手段）

`npm run gen-samples` 确定性生成（固定随机种子，可复现）：

- `samples/board.png`（1400×1000 彩色）：暖灰纸底 + 线性渐变 + 暗角 + 底部中央深色阴影斑；50/250px 疏密网格；多组低 alpha（0.10–0.20）Wu 抗锯齿细铅笔线（房子草图、箭头、 hatch、区外长弱线）；5×7 位图字体标题与印刷字条；连续调合成照片（天空/太阳/山峦/颗粒）；两枚红色图章（S1 独立、S2 压在照片上形成重叠）；6 处空白采样坐标（b4 位于阴影内）。
- `samples/board-gray.png`：同一画面的 Rec.601 灰度版本，配 `sample-gray.config.json` 验证灰度输入。
- `samples/edge.png`（960×720）：边缘/重叠专项——24px 细网格、横穿照片边界的弱线、跨照片边缘的图章、淡线保护区、3 处采样，配 `edge.config.json`。
- 配置中坐标与绘制元素严格一致；`sample-darkgap.config.json` 移除阴影内的 b4，用于验证「过暗且缺少空白依据」提示。

测试（`npm test`，49 项）覆盖：

- PNG 编解码 3 通道模式 × 5 种滤波 + 自适应的无损往返、非法签名/通道错误、灰度路径；
- 矩形/多边形/椭圆掩码、羽化平滑度与相邻跳变上界、连通域；
- 配置默认值/校验/优先级与 id 排序/编号稳定性/重叠归属；
- 明暗场：增益空间变化（暗侧增益大、非统一减亮度）、校正后梯度拉平、暗斑无依据警告与低置信度、暗斑内有采样则不警告、无采样兜底；
- 端到端流水线：四输出同尺寸、对比页尺寸、报告重叠、**图章红色（含重叠章）保留**、**照片彩色不被黑白化**、**保护区内外淡线保留且纸区清白**、darkgap W1 位置、edge 重叠、羽化混合无硬跳变、**输入光栅不被修改**；
- CLI：样本生成、处理产物齐全、**原图 SHA-256 前后不变**、strict 退出码 2、灰度配置、缺配置退出 1；
- Web 静态服务器对页面/前端/核心模块的 200 与 404。

手工目检建议：运行 `npm run verify` 后打开 `samples/out/compare-side-by-side.png` 与 `samples/out-darkgap/uncertainty-map.png`，对照本 README 的规则检查同一坐标区。

---

## 目录结构

```
board-clean/
├── package.json            # 脚本：test / gen-samples / process / serve / verify
├── README.md
├── src/
│   ├── cli.js              # 命令行入口（gen-samples / process / serve）
│   ├── core/               # 同构核心（无 Node 内置依赖，浏览器可直接 import）
│   │   ├── raster.js       # 光栅类型、Float32 RGB 转换、颜色/数学工具、确定性随机
│   │   ├── filter.js       # 可分离高斯模糊
│   │   ├── geometry.js     # 形状归一化、掩码光栅化、羽化、连通域、点/形状距离
│   │   ├── config.js       # 配置 schema、校验、kind 默认、重叠/排序规则
│   │   ├── illumination.js # 空白采样测量、样本场+局部场融合、增益、置信度、警告
│   │   ├── tone.js         # 清稿曲线、局部细线信号、图章色度显著性
│   │   ├── compose.js      # 掩码集、编号、保护区分层合成
│   │   ├── uncertainty.js  # 未确信区域图渲染
│   │   ├── compare.js      # 四图并排定位页渲染
│   │   ├── draw.js         # 光栅绘图原语 + 5x7 位图字体 + 缩放/拼接
│   │   └── pipeline.js     # 主编排 runPipeline(decoded, config)
│   ├── io/png.js           # 零依赖 PNG 编解码（Node zlib）
│   └── sample/generate.js  # 确定性样本生成器（board / edge / 灰度）
├── web/                    # 浏览器标注台（index.html / app.js / styles.css / server.js）
├── test/                   # node:test 测试
└── samples/                # gen-samples 产物（PNG 与配置；out* 为处理产物）
```

## 调参与使用建议

- 空白采样宁多勿少：四角 + 明暗差异区 + 阴影/污渍内部；采样框避开字迹线条。
- 弱线仍被清掉：把对应区域标为 `pencil`，或调小 `processing.line.signalStrength`、降低 `lineKnee0`（pencil 层默认 0.45）；背景颗粒变多则反向调整并增大 `denoiseSigma`。
- 区域边缘出现可见接缝：增大该区域 `feather`（建议 4–10，约为线宽/扫描分辨率的 3–8 倍）；标注框尽量比实际图章/照片边缘大几像素，让羽化带落在纸面上。
- 暗区被误报：在暗区内补空白采样；暗区是有意保留的深色内容时，可忽略 W 提示或把该区域标为 `region`/`keep-clean`。
- 输出 PNG 为 8bit；处理全程 Float32 运算，仅在写出时量化。

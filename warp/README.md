# 海报弯曲校正工具（warp-corrector）

面向“手机近距离拍摄宣传册/海报，纸面鼓起导致印刷直线明显弯曲”的本地变形校正工具。
用户只需给出几条**本该是直线**的横/纵辅助线（沿照片里的弯曲印线拖拽标注），
工具拟合平滑变形网格把它们拉直；横纵同时约束时通过共享交点锚点与折叠校验保证不折叠图面；
约束不足的边缘会在有效区域图中标出，并提供裁切选择；所有结果与参数可用同一个工程文件复现。

- 零第三方依赖：纯 ESM JavaScript（Node ≥ 20）+ 浏览器 Canvas 2D。
- 全部计算在本机完成，图片不上传。
- 不做自动找线：辅助线由用户标注（题目明确不要求自动检测）。

## 快速开始

```sh
cd warp

npm test          # 31 个 Node 单元/端到端测试（node --test）
npm run samples  # 生成弯曲网格样例到 samples/（4 个用例，含 PNG + project.json）
npm run verify   # 生成样例并跑端到端验收：精度指标、冲突检测、CLI 导出与逐字节复现
npm run web      # 启动静态服务 http://localhost:4189 ，浏览器打开 http://localhost:4189/web/
```

浏览器也可以直接打开 `web/index.html`（文件选择/导出可用；“载入样例”需要经 `npm run web`
的 http 服务，因为要 fetch `samples/` 下的文件）。

## 界面使用流程

1. **打开 PNG**（或把图片拖进窗口）。也可从右上角下拉直接载入内置样例。
2. 选择 **「— 画横线」**，沿海报上本该水平的印刷线（栏线、表格线、边框等）拖出一条曲线；
   选 **「│ 画竖线」** 同理。可连续绘制多条；`Esc` 取消当前绘制/选择，`Delete` 删除选中线。
3. 在右侧**辅助线列表**核对每条线的**目标位置**（0–1 归一化坐标：横线是校正后的 v、竖线是 u；
   新增线默认按空间相邻目标自动分配，可手动修改），可反转绘制方向、删除。
   线的原始像素坐标原样保存在工程 JSON 的 `guides[].points` 中，求解只读不改。
4. 选择**裁切方式**与网格细分/平滑参数，点 **「② 求解校正」**（标注变动后会自动重算）。
5. 左图显示源图、标注线（与右图同色）、拟合网格和裁切框；右图显示校正结果、
   拉直后的同色目标线与目标网格，两图可逐线对照。
6. 导出：
   - **校正图 PNG**（`corrected.png`）：无来源/折叠像素 alpha=0，不把无来源区域当真实像素；
   - **有效区域图**（`valid-mask.png`）：白=可信、琥珀=约束间插值/边缘推测、黑=无来源/折叠；
   - **工程/参数 JSON**（`*.warp.json`）：含全部标注坐标、设置、求解网格、诊断，并内嵌源 PNG，
     单个文件即可在网页「打开工程 JSON」或命令行复现。

冲突时诊断面板红色列出原因（同族线相交/重叠、方向标反、残差过大、网格折叠），
底部弹出报警；折叠单元对应的输出像素进入黑色无效掩膜，不会静默产出折叠图面。

## 命令行

```sh
# 生成样例
node cli.js samples --out samples

# 用工程文件复现校正，输出到目录（默认工程旁 corrected-out/）
node cli.js correct samples/curved/project.json --out /tmp/warp-out
#   产物：corrected.png、valid-mask.png、params.json（含 mesh 与诊断，且内嵌源图）
node cli.js correct /tmp/warp-out/params.json --out /tmp/warp-repro   # 逐字节复现
node cli.js correct conflict/project.json --strict                     # 硬冲突时退出码 3
node cli.js correct project.json --resolve                             # 忽略已存 mesh，从标注重解
```

`correct` 默认复用工程内保存的 `mesh`（精确复现）；`--resolve` 强制重新求解。
CLI 自带零依赖 PNG 编解码器（`src/png.js`，支持 8-bit 非隔行 RGB/RGBA/灰度；
浏览器侧图片解码走 Canvas，支持任意浏览器可解码的 PNG）。

## 工程文件格式（schema `warp-corrector-project/1`）

```jsonc
{
  "schema": "warp-corrector-project/1",
  "source": { "path": "input.png", "width": 960, "height": 720, "embedded": null },
  "output": { "width": 840, "height": 630 },
  "crop": "none",                 // none | frame | valid
  "settings": { "guideSubdiv": 5, "smoothness": 0.06, "anchorWeight": 2, "crossWeight": 8,
                 "trustRadius": 0.035, "trustBand": 0.12, "foldGuard": true /* ... */ },
  "guides": [
    { "id": "H1", "orientation": "h",          // h=校正后水平线(固定 v=target)
      "points": [ {"x": 12.3, "y": 200.1} ],   // 用户标注的源图像素坐标，原样保留
      "target": 0.2, "span": [0, 1], "color": "#ff5d5d" }
  ],
  "mesh": null,                  // 求解后写入：{ cols, rows, uCoords, vCoords, nodes:[[x,y],...] }
  "diagnostics": null
}
```

`source.embedded` 为 `data:image/png;base64,...` 时单文件自包含；否则按工程文件相对路径找图。

## 算法概要

1. **引导对齐的非均匀结构化网格**（`src/guide-mesh.js`）：网格规范坐标 `uCoords/vCoords`
   包含每条辅助线的目标位置，相邻目标间细分 `guideSubdiv` 段。每条辅助线对应网格的一行/一列，
   其上节点是直接锚点：目标点沿标注折线、在相邻“反向辅助线交点”区间内按弧长定位
   （避免整条弧长参数与海报参数在强非均匀弯曲下的尺度偏差）。
2. **共享交点强锚点**：横、纵标注折线的实际交点（`firstPolylineIntersection`）对应同一个网格节点，
   以高权重（`crossWeight=8`）锚定到同一照片坐标——横纵双向约束在交点处天然一致，
   这是“同时约束两个方向也不折叠”的结构基础。
3. **最小二乘求解**（`src/solve.js`）：未知量为全部网格顶点的源图坐标（x/y 交错）。
   行系统 = 直接锚点行 + 索引域二阶差分曲率正则（对仿射映射精确为 0，只惩罚弯曲不拽偏边界）
   + 弱单位映射先验（无标注区域退化为恒等）。用正规方程 + Jacobi 预条件共轭梯度求解，确定性、无随机。
4. **折叠校验与防护**：对每个网格单元计算有向四边形面积与中心雅可比；若初解存在翻转单元，
   追加单元面积下界屏障行做少量 Gauss-Newton 精修；最终仍折叠的单元在渲染时整单元掩膜为无效。
   标注层面还有方向走向、同族线相交/重叠、相同目标等预检（`src/guides.js`）。
5. **反向采样渲染**（`src/warp.js`）：对每个输出像素求规范坐标 → 双线性查网格得源图坐标 →
   双线性取源像素；同时计算到标注目标线段的覆盖距离场，生成三级有效区域掩膜。
   裁切模式：`none` 全画布；`frame` 最外横/纵目标围成的框架（可加 margin）；
   `valid` 掩膜中最大的全可用轴对齐矩形（单调栈）。

## 可生成的弯曲网格样例与验收结果

`node scripts/verify.mjs` 会重新生成 `samples/` 并跑全部断言，报告写入
`samples/verify-report.json`。当前结果（确定性，本机 Node v22）：

| 用例 | 说明 | 网格对真值 RMSE | 标注贴合 RMS | 折叠单元 | 冲突判定 |
|---|---|---:|---:|---:|---|
| `straight` | 平直输入 + 直线标注（对照，不应损伤笔直输入） | 1.00 px | 0.01 px | 0 | 通过 |
| `curved` | 多频率非均匀鼓起弯曲 + 6 竖 5 横完整标注 | **1.76 px** | **0.06 px** | **0** | 通过 |
| `sparse-h` | 同一弯曲但只给 5 条横线 | —（二维欠约束） | 0.03 px | 0 | 通过；边缘 53% 标记为推测、12% 无效 |
| `conflict` | H3 标注被换成 H4 的轨迹（同族重叠冲突） | — | 10.85 px | 12 | **检出硬冲突**，6260 个折叠像素进入掩膜，`--strict` 退出码 3 |

验收还覆盖：CLI 导出 `corrected.png / valid-mask.png / params.json`；
用导出的 `params.json`（含网格与内嵌图）再次校正，`corrected.png` 的 SHA-256 逐字节一致；
`frame` 裁切高度 = 630×(0.84−0.20)≈403；`valid` 裁切得到 `{x:0,y:50,w:839,h:555}`。

样例生成器（`src/samplegen.js`）用已知弯曲映射 B（照片归一化坐标→海报归一化坐标，
边界归零包络的多频平滑位移）合成带网格与海报内容的 PNG；标注轨迹由 B 的 Newton 逆映射
在同一形变下求出，因此样例同时提供“已知真值形变”，可量化验证恢复精度，而不是只看肉眼效果。

## 目录结构

```
warp/
  cli.js                  命令行（samples / correct）
  package.json            test / samples / verify / web 脚本
  src/
    png.js                零依赖 PNG 编解码（Node/CLI）
    image.js              ImageBuffer 与软件绘图/双线性采样
    geometry.js           折线重采样、弧长、线段/折线相交、距离
    project.js            工程 schema、默认参数、网格序列化
    guides.js             辅助线模型、目标分配、校验、外框、约束采样
    guide-mesh.js         引导对齐非均匀网格系统与锚点行构造
    solve.js              CG 最小二乘、网格分析、冲突评估、折叠屏障 GN
    warp.js               覆盖场、校正渲染、三级掩膜、最大有效矩形
    pipeline.js           求解→诊断→裁切→渲染编排（浏览器/CLI 共用）
    samplegen.js          弯曲网格样例生成（海报 + 形变 + 真值标注）
  web/
    index.html styles.css app.js   本地浏览器工具
  scripts/verify.mjs      端到端验收脚本
  test/*.test.js          31 个 node:test 用例
  samples/                生成的样例（4 用例 PNG + project.json + verify-report.json）
```

## 已知边界

- 工具校正的是“由几条直线引导的平滑二维形变”；严重褶皱、局部撕裂或超出平滑模型的变形
  会被残差/折叠检测标出，而不是被强行拉直。
- 沿辅助线方向的间距恢复依赖“用户绘制顺序 + 交点区间弧长”假设；交点共享锚点保证横纵一致，
  但线间的精确印刷间距仍以用户设置的目标位置为准（可在列表中调整 target）。
- CLI 的 PNG 解码器仅支持 8-bit 非隔行 RGB/RGBA/灰度（本工具产物均为此格式）；
  浏览器界面可读取浏览器能解码的任意 PNG（含手机导出的常见格式）。
- 沙箱/无头环境限制：在受限 Seatbelt 沙箱内无法启动 headless Chrome（ProcessSingleton
  socket 被拒），因此 Web 界面的自动化验证以“31 个核心测试 + verify 端到端（同一管线）
  + 导入/DOM 接线校验”替代；请在本机终端执行 `npm run web` 后用浏览器实际操作确认。

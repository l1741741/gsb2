# 展柜磨砂玻璃材质比较台（Glass Material Lab）

一个**零依赖、可完全离线运行**的 WebGL2 三维材质比较小场景：在同一组相机与灯光下，于
「关闭玻璃 / 透明 / 四档磨砂」之间切换，比对玻璃背后的彩色格测试图案、彩色 3D 物体与高度标尺，
重点观察玻璃边缘附近的失真；并提供多设备分辨率对比度统计与双材质对照图导出。

- 纯原生 WebGL2 + ES Modules，**没有任何 npm 运行时依赖、CDN 或远程资源**。
- 与仓库里的 `renderer/`（Canvas 2D 基线）互不影响；根目录 `package.json` 提供统一脚本。

## 运行

在仓库根目录（`tasks/45199/repo`）任选一种：

```sh
npm run serve                 # 等价于 node glass-lab/tools/serve.mjs 8123
# 或
python3 -m http.server 8123
```

浏览器打开 <http://127.0.0.1:8123/glass-lab/> （需要支持 WebGL2 的现代浏览器：
Chrome/Edge/Firefox/Safari 15+；无 GPU 时会回退 SwiftShader 软件渲染）。

> 直接双击 `index.html`（`file://`）时，ES Module 会被浏览器 CORS 策略阻止，请使用上面的本地服务器。

其他脚本：

```sh
npm test                     # Node 测试：基线 Canvas 渲染器 + 本应用指标/参考模型/PNG 编码器（12 项）
npm run pattern              # 重新生成 assets/color-grid.png、occlusion-card.png、pattern-manifest.json
npm run sim                  # 运行 Node 参考对比度模型，写出 assets/contrast-reference.json 并打印矩阵
npm run check:browser        # 可选：CDP 驱动本机 Chrome 做端到端验收（见下文「浏览器自查」）
```

## 界面与五项需求的对应

| 需求 | 实现位置 | 说明 |
| --- | --- | --- |
| 1. 同相机/灯光切换材质，保留背景、遮挡、前后关系 | `src/app.js` 材质按钮（快捷键 1–6）、`src/pipeline.js`、`src/spec.js` 的 `MATERIALS`/`LIGHTS` | 材质状态与相机/灯光状态完全分离；切换只替换玻璃合成 pass，场景 pass 每帧重绘同一组几何与灯光。镜头预设：主视角 / 测量正拍 / 边缘特写 / 遮挡示例 / 高度标尺；支持拖拽旋转、滚轮缩放、右键或 Shift 平移、双指捏合。 |
| 2. 玻璃只作用于覆盖范围，移动相机边缘不采画面另一边 | `src/shaders.js` 的 `GLASS_FS`、`src/pipeline.js` 的覆盖掩码/深度 pass | 见下文「边缘正确性机制」。页面上「边缘一致性自检」会量化验证：覆盖掩码外像素与「关玻璃」帧逐像素一致。「显示覆盖边界」可画出玻璃四边形轮廓。 |
| 3. 不同设备分辨率统计同一图案对比度，档位可区分 | `src/metrics.js`、`src/contrast-model.js`、页面测量面板 | 5 个设备档位（手机 SE/Pro、平板、桌面 1x、Retina 2x）× 6 材质 = 30 次离屏渲染回读；表格 + 折线图 + CSV；Node 参考模型与单元测试保证单调分离。 |
| 4. 选定镜头两种材质输出对照图，不录界面 | `src/export.js`、`app.js` 导出面板 | A/B 材质与镜头可选；两帧由管线离屏渲染，再用 2D Canvas 合成带标注的并排 PNG 下载；导出内容不含任何 DOM/工具界面。也可调用 `window.GlassLab.exportComparisonDataURL()`。 |
| 5. 本地可复现彩色格与遮挡例子，说明近似与无法显示的情况 | `src/pattern-data.js`、`assets/*.png`、`tools/*`、本文件「技术近似与已知限制」、页面内说明折叠区 | 图案像素由纯函数生成，浏览器纹理与 Node PNG 同源；场景内置右侧「遮挡示例」rig（小测试卡 + 部分遮挡片）与玻璃前方立柱。 |

## 场景内容

- **展柜**：地台 + 金属框玻璃（覆盖范围 `3.7 × 2.34` 世界单位），玻璃为单片平面 + 金属框；
  框体在不透明场景 pass 中绘制，会通过深度门控正确遮挡玻璃片元。
- **标准测试板**：1600×1200 程序化图案 = 12×6 十二色相 × 六档明度彩色格、16 级灰阶 ramp、
  12×2 黑白棋盘（对比度主取样区）。图案同时是浏览器纹理和 `assets/color-grid.png`。
- **高度标记**：玻璃左侧 0–190 cm 标尺纹理（Canvas 绘制刻度与数字）。
- **彩色物体**：红球、绿立方体、蓝圆柱、黄锥、紫圆环，位于玻璃与测试板之间，共用固定两灯。
- **遮挡例子**：右侧 rig = 迷你棋盘卡片 + 前方不透明遮挡片（部分覆盖）；另有一根玻璃前方的深色立柱，
  环绕相机时可观察「玻璃被前方物体遮挡」与「玻璃边缘与前景的前后关系」。

## 渲染管线

每帧（或每次离屏测量/导出）执行三个 pass：

1. **场景 pass（WebGL2 → `sceneColor` RGBA8 + `sceneDepth` DEPTH_COMPONENT24）**：
   绘制全部不透明几何（环境、地台、测试板、标尺、彩色物体、框、遮挡 rig、前景柱）。
   测试板/标尺/遮挡卡使用无光照贴图 shader（自发光口径，保证测量颜色稳定）；其余使用
   Blinn-Phong 光照（固定主光 + 补光 + 环境/半球项 + 地板网格 + 墙面辉光）。
2. **覆盖 pass（→ `maskColor` + `glassDepth`）**：用同一相机/视口把玻璃四边形画成纯白掩码，
   同时得到玻璃片元的窗口深度。
3. **合成 pass**：先把 `sceneColor` blit 到目标（屏幕 canvas 或离屏 `outFBO`），
   再绘制玻璃四边形，片元着色器完成折射偏移、黄金螺旋高斯加权卷积、乳白散射混合与解析反射。

测量扫描使用独立的**干净测光 rig**（`buildMeasurementScene`：同一图案纹理 + 同一玻璃 shader/参数，
只有图案板、背景与玻璃），避免主展厅里的三维物体落在棋盘取样区；扫描结束后自动恢复主场景。

### 边缘正确性机制（需求 2 的核心）

- 玻璃效果只在玻璃四边形光栅化的片元上执行；四边形之外没有任何玻璃绘制，blit 出的场景像素原样保留。
- 当前玻璃片元先用 `sceneDepth` 与 `glassDepth` 比较：若场景最近表面比玻璃更近（如前景立柱、金属框），
  `discard`，保留场景原色。
- 卷积的每个采样 tap 都查当帧 `maskColor`（该屏幕位置的射线是否穿过玻璃覆盖区）与 `glassDepth`
  （落点是否在玻璃之后），只有 `coverage=1 且 sceneDepth ≥ glassDepth` 的 tap 参与加权；
  权重按有效 tap 重新归一化。于是玻璃边缘处卷积被覆盖范围**自然截断**，不会把覆盖外的画面混进来。
- 所有采样 UV 先 `clamp` 到 `[0,1]`，所有纹理 `CLAMP_TO_EDGE`：即使大半径 + 相机移动使偏移越界，
  也只会钳到边缘像素，**不会 wrap 到画面另一边**。
- 掩码与深度每帧按当前相机重建，轨道移动后约束依然成立。
- 应用内「边缘一致性自检」用 960×600 边缘镜头分别渲染 `frost4` 与 `none`，回读掩码逐像素比对：
  覆盖外像素最大通道差与泄漏计数应约为 0（脚本断言 `leakPixels === 0`）。
  `tools/browser-check.mjs` 会自动执行该检查。

## 对比度测量口径

- 设备档位（`src/spec.js` 的 `DEVICE_PROFILES`）：缓冲 = `cssW × dpr`：
  手机 SE 375×667@2x（750×1334）、手机 Pro 390×844@3x（1170×2532）、
  平板 820×1180@2x（1640×2360）、桌面 1440×900@1x（1440×900）、Retina 1440×900@2x（2880×1800）。
- 正交测量相机把 4:3 图案板 contain 进缓冲；按图案几何映射到黑白棋盘 24 个单元，
  每单元取中心周围、半边长 = 单元短边 × 0.30 的方形补丁平均 RGBA（`MEASURE_PATCH.checker`）。
- 主指标 **bw**：每一行相邻黑白单元亮度对的 Michelson 对比度
  `(Lmax−Lmin)/(Lmax+Lmin)` 再对 22 对取平均；亮度用 sRGB 字节
  `Y = 0.2126R + 0.7152G + 0.0722B`。
- 辅助指标：16 级灰阶 `grayRange`、彩色格相邻亮度对比 `colorLuma`、相邻色差 `colorDist`、
  以及 `none` 帧棋盘单元与理论黑白的平均映射误差 `checkerExpectedError`。
- 材质档位参数（`radiusCss` 为 CSS 像素尺度的卷积支撑半径，渲染时乘 dpr；`scatter` 为乳白混合量）：

  | 档位 | radiusCss | taps | scatter | 设计目标（桌面参考模型 bw） |
  | --- | --- | --- | --- | --- |
  | 关玻璃 none | 0 | 0 | 0 | ≈ 1.00 |
  | 透明 clear | 1.2 | 16 | 0.02 | ≈ 0.96（近基线，仅有轻微折射/反射） |
  | 细砂 frost1 | 4.5 | 20 | 0.03 | ≈ 0.94 |
  | 中砂 frost2 | 11 | 24 | 0.06 | ≈ 0.89 |
  | 粗砂 frost3 | 22 | 28 | 0.10 | ≈ 0.81 |
  | 浓雾 frost4 | 40 | 32 | 0.16 | ≈ 0.59（桌面）；小屏档位可低至 ≈ 0.03 |

  完整 5×6 参考矩阵见 `assets/contrast-reference.json`（由 `npm run sim` 生成）。
  趋势解读：同一 CSS 半径在小屏设备上相对图案单元更大（测量机位把图案 contain 到视口，
  手机档图案 CSS 尺寸约为桌面档的 1/3），因此重磨砂在低分辨率/小屏上对比度下降更明显；
  Retina 2x 与桌面 1x 的 CSS 布局相同、半径按 dpr 缩放，数值应接近——这是「按 CSS 像素标定」的预期。
  GPU 实测含纹理过滤与驱动差异，数值与 Node 模型有几个百分点偏差，**单调排序与档位分离是测试/检查的保证目标**。

## 对照图导出

- 面板选择 A/B 材质（默认 透明 vs 粗砂）、镜头（当前舞台视角或五个预设）、
  输出分辨率（1280×720 / 1920×1080 / 2560×1440，均 16:9）。
- 导出时用同一相机分别离屏渲染两帧（`Pipeline` 的 `outFBO` + `readPixels`，行序翻转后写入 2D canvas），
  再合成深色版式：标题、镜头/分辨率说明、A/B 标签、材质参数、两幅画面与脚注，
  `canvas.toDataURL('image/png')` 触发下载。合成图里的文字是**我们有意绘制的标注**，
  不是页面截图；DOM 面板、按钮、提示条均不会出现在图中。
- 导出模糊半径按 `输出宽 / 960` 同比缩放（960 为舞台设计参考宽），保证高分辨率导出与舞台上的材质强弱一致；
  A/B 两帧使用完全相同的相机与缩放。
- 自动化可用 `window.GlassLab.exportComparisonDataURL({ materialA, materialB, shotId, width, height })`
  得到 PNG dataURL；`renderShotDataURL(...)` 可导出单帧。

## 可复现产物与测试

```
glass-lab/
├── index.html            # 页面结构（中文 UI）
├── styles.css            # 深色响应式界面
├── README.md             # 本文件
├── assets/
│   ├── color-grid.png        # 标准彩色格（1600×1200，脚本生成，可直接打开/打印）
│   ├── occlusion-card.png    # 遮挡示例卡片（512×512）
│   ├── pattern-manifest.json # 图案/材质/设备档位规格清单
│   └── contrast-reference.json # Node 参考模型 5×6 对比度矩阵
├── src/
│   ├── spec.js           # 所有参数的唯一事实来源（图案几何/材质/设备/镜头/布局数学）
│   ├── pattern-data.js   # 纯 RGBA 图案生成（浏览器纹理与 Node PNG 同源）
│   ├── math.js           # mat4/vec3、轨道相机、正交测量相机
│   ├── gl-utils.js       # 程序/几何/纹理/FBO 与几何构建
│   ├── shaders.js        # 全部 GLSL ES 3.00
│   ├── scene.js          # 主展厅 + 测光 rig + 标尺纹理
│   ├── pipeline.js       # 三 pass 渲染管线与回读
│   ├── metrics.js        # 指标、30 组扫描、边缘一致性自检
│   ├── contrast-model.js # 与 shader 同核的 CPU 参考模型
│   ├── export.js         # 帧翻转与对照图合成
│   └── app.js            # UI 装配、交互、GlassLab 自动化 API
├── tools/
│   ├── png.js                 # 零依赖 PNG 编码器
│   ├── generate-patterns.mjs  # 生成 assets 图样
│   ├── contrast-sim.mjs       # 生成参考矩阵 JSON
│   ├── serve.mjs              # 零依赖静态服务器（仓库根为根）
│   └── browser-check.mjs      # CDP 端到端自查（需 Chrome，Node ≥ 22）
└── tests/metrics.test.js      # node:test：指标/补丁坐标/图案/PNG/布局/参考矩阵
```

`npm test` 会同时运行 `renderer/tests/renderer.test.js`（既有 Canvas 2D 基线，6 项）
与 `glass-lab/tests/metrics.test.js`（6 项）。

### 浏览器自查

`npm run check:browser`（或 `node glass-lab/tools/browser-check.mjs`）会：
启动内置静态服务器 → 拉起本机 Chrome（可用 `CHROME_BIN` 指定）→ CDP 打开页面 →
等待 `window.GlassLab.ready` → 运行完整扫描、边缘自检、对照图导出与若干镜头帧，
把截图/PNG/`check-report.json` 写到 `$TMPDIR/glass-lab-check/`，并断言：

- 扫描恰为 30 行；桌面档 `none` bw > 0.95（映射正确）；
- 材质排序不被破坏（容差 0.08）；细砂→浓雾桌面分离 > 0.25；
- 边缘自检 `pass === true`（覆盖外零泄漏）；
- 导出数据是合法 PNG。

> 注：在受限的 macOS Seatbelt 沙箱内，Chromium 会因 Mach 注册 / ProcessSingleton
> 被拒（`bootstrap_check_in ... Permission denied (1100)`、`Failed to create socket directory`）
> 而无法启动；这是沙箱限制而非应用问题。在你自己的终端（沙箱外）运行该脚本即可。
> 应用本身在浏览器里也有「运行分辨率扫描」「边缘一致性自检」按钮可人工/自动核对。

## 技术近似与已知无法显示的情况

1. **磨砂不是物理 BSDF 透射**。它是屏幕空间黄金螺旋高斯加权卷积（半径/σ/ tap 数按档位）
   + 乳白颜色混合 + 解析高光；没有微表面粗糙度分布、真实散射角、多次散射、波长相关或体积散射。
   档位参数是设计标定值，目标是可区分的对比度梯度，而不是某款真实磨砂玻璃的测量数据。
2. **折射是屏幕空间近似**。透明档用平面平行板折射方向的投影位移 + 经验强度（入射角/边缘带调制），
   不做逐光线 Snell 求交、厚度平移、色散；玻璃几何是单平面 + 框，未建模实体侧边与厚度。
   大角度、厚玻璃、强折射位移下的正确光路、全反射、焦散无法正确显示。
3. **边缘策略是题设驱动的刻意近似**。掩码 + 深度门控保证「不采覆盖外内容」，
   但真实玻璃边缘的折射/散射光路可能包含来自玻璃覆盖范围之外的光线；本工具按要求刻意截断，
   因此边缘处的模糊/失真与物理玻璃有可观察差异。边缘附近的「失真」主要由覆盖截断、
   掠射折射偏移与边缘高光表达。
4. **光照/色彩简化**。Blinn-Phong + 固定两灯 + 环境项；无阴影贴图、无 GI、无反射探针，
   玻璃不反射场景（只有解析高光/Fresnel/柔光带）。色彩为 sRGB 字节域直出，
   没有线性工作流、ICC 管理或色调映射；对比度是 sRGB 亮度指标，不是线性光对比度。
5. **不支持 / 无法显示**：WebGL1 与无 WebGL2 的环境；玻璃焦散、真实阴影（仅深度遮挡）、
   磨砂后的真实散景/景深、HDR/广色域输出、多层玻璃叠加；软件渲染下高分辨率 30 组扫描较慢。
6. **数值口径**。GPU 回读数值随驱动、纹理过滤、DPR 略有差异；`assets/contrast-reference.json`
   是独立 CPU 参考模型的趋势数据，不替代真机测量。若要做产品级材料选型，应在目标设备上用
   实测磨砂样板 + 标准透射图（如 ISO 12233 / 灰阶卡）配合分光/透射密度计标定。

## 许可与来源

本目录所有代码与图案均为本任务新写，无第三方代码/资源；`renderer/` 为任务初始基线，保持原样。

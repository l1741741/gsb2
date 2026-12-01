# 浅浮雕展签 · 离线高度场工作台

一个零第三方依赖、可完全离线运行的高度场（height-field）评审工作台：输入 16 位高度图与实物宽高，
用**独立的相机旋转**和**独立的灯光方向**渲染浅浮雕，重点展示斜向入射时的**自遮挡文字阴影**；
可导出同一视角的明暗图、阴影遮罩与参数，以及一页可独立打开的对照 HTML。

- 纯 JavaScript（ESM），核心计算可在 Node 20+ 与现代浏览器中运行，无 npm 依赖、无网络请求。
- 内置三组确定性自生成数据：**台阶**、**细脊**、**低角度文字（LABEL）**，并已导出为 `samples/*.png`（16 位灰阶）。
- 仓库同时保留最初的 Canvas 2D 场景基线（`src/scene.js`、`src/renderer.js`、`demo/`）及其测试。

## 快速开始

```sh
cd renderer
npm install        # 本项目没有依赖，这一步可跳过
npm run samples    # （重新）生成 samples/ 下的三组 16 位样本 PNG
npm run serve      # 等价于 python3 -m http.server 4173
```

浏览器打开：

- 工作台：<http://localhost:4173/app/>
- 原 Canvas 场景基线演示：<http://localhost:4173/demo/>

> 直接双击 `app/index.html`（`file://`）时，浏览器可能阻止 ES 模块与样本 fetch；请用上面的本地服务器。

## 验证

```sh
npm test     # node --test：19 个测试（PNG 编解码、阴影方向、可重复性、相机/标尺、导出包、DOM 接线冒烟）
npm run verify
```

`npm run verify` 会对三组数据跑完整管线并做 55 项断言（16 位 PNG 往返、边缘/无数据/负高度分类计数、
阴影方向探针、低角度 vs 高角度阴影量、逐字节可重复性、相机旋转不改变对象空间阴影、
标尺在高度比例 ×0.25/×1/×4 下校准恒成立、ZIP 可被 python zipfile 读取等），
证据输出到 `renderer/.verify/<dataset>/`（已 gitignore）：

- `shade.png` / `shadow-mask.png`：当前相机视角的明暗与阴影遮罩（1280×800）
- `front-shade.png` / `front-shadow-mask.png`：正面（相机仰角 90°）对照
- `category.png`：分类诊断（正常灰 / 负高度蓝 / 无数据品红 / 边缘琥珀）
- `shadow-object.png`：网格分辨率的对象空间阴影
- `comparison.html`：内嵌全部图片的自包含对照页；`review.zip`：整套导出
- `../.verify/report.md`：逐项断言报告

工作台页面底部的「⑤ 三组数据自检」按钮会在浏览器内执行同一批关键不变量并显示通过数。

## 功能与需求对照

1. **16 位输入 + 实物尺寸 + 独立相机/灯光**
   - `src/hf/png.js`：零依赖 PNG 编解码（基于内置 `CompressionStream`/`DecompressionStream`），
     支持 8/16 位灰阶、RGB、灰+Alpha、RGBA；16 位样本按大端读入 `Uint16Array`。
   - 支持文件选择与拖放；透明像素自动视为无数据；可配置无数据 raw 哨兵（默认 65535）。
   - 实物宽高（mm）决定横向栅格距；相机方位/仰角/缩放与灯光方位/入射角是两组完全独立的参数，
     各有滑块与预设（正面 / 斜视 / 侧视；顶光 / 右低角 / 左低角 / 文字掠射）。
2. **斜向自遮挡，阴影不随相机转，三类位置可区分**
   - `src/hf/shadow.js`：在**对象/板面坐标**中对每个样本向灯光做毫米级光线步进，
     地形高于光线即遮挡；步进为半个最小栅格距，细脊也会被穿过；射线到图像矩形边界即止，不臆造图外数据。
   - 阴影图只依赖高度场、高度映射与灯光；`renderFrame` 接受同一个 shadow map，相机模块从不参与阴影计算。
   - 负高度：`z = (raw/65535 − zeroNorm) × spanMm × heightScale`，低于参考面的区域用冷色材质按深度加权着色；
     无数据：品红标记 + 叠加斜线；图像边缘：琥珀色虚线框 + 分类图琥珀环；悬停读数显示 `(i,j)`、raw16、z(mm) 与类别。
3. **高度比例与横向尺度解耦，标尺始终有效**
   - `heightScale` 只乘 Z；`camera.js` 的正交投影中横向像素尺度 `ppm` 由实物毫米决定，
     `niceScaleBar(ppm)` 选择整十/二/五的毫米长度，绘制长度严格等于 `mm × ppm`。
   - 自动取景会把 Z 范围计入包围盒（避免夸张比例下裁切），因此改高度比例时 `ppm` 可能变化，
     但标尺标签与实际横向尺寸始终一致；`params.json` 记录 `pixelsPerMm` 与标尺 mm/像素。
4. **同视角导出组 + 参数**
   - `src/hf/review.js` 的 `buildReviewBundle()` 一次渲染产出同一视口（默认 1600×1000）的
     `shade.png`（含阴影的明暗）、`shadow-mask.png`（255=阴影），以及正面 pair、分类图、
     对象空间阴影、`params.json` 和图片 base64 内嵌的 `comparison.html`。
   - 浏览器端 `app/main.js` 用 `src/hf/zip.js`（STORE + CRC32）打包为 `relief-review-*.zip` 下载；
     明暗图在导出前经 `src/hf/annotate.js` 烘焙标尺、边缘框与无数据斜线。
     另有单张明暗/遮罩/参数 JSON 下载与独立对照页下载。
5. **三组自生成数据检验边缘与可重复性**
   - `src/hf/generate.js` 纯函数、确定性哈希、无随机数：
     - `steps`：六级沿 +X 抬升的台阶（锐利踢面）、左侧负高度沟槽、顶部台阶上的无数据补丁；
     - `ridges`：13 条 1–5 样本截面的细脊 + 负向浅槽 + 跨越脊线的无数据区；
     - `lowangle`：5×7 点阵 `LABEL` 凸起字 + 凹线 + 角部无数据，推荐 9° 掠射光产生长文字阴影。
   - 单元测试与 `scripts/verify.mjs` 覆盖方向（右光→阴影重心在块左）、重复逐字节一致、
     边缘计数 `2nx+2ny−4`、无数据/负高度计数、相机旋转后对象阴影不变等。

## 代码结构

```
renderer/
  app/                     # 工作台页面（index.html / styles.css / main.js 控制器）
  src/hf/                  # 工作台核心（浏览器与 Node 共用，无 DOM 依赖）
    crc32.js               # CRC-32（PNG/ZIP）
    png.js                 # 8/16 位 PNG 解码/编码（Web Streams zlib）
    zip.js                 # 最小 ZIP(STORE) 写入器
    field.js               # 高度场模型、符号高度映射、分类、降采样、PNG 载入
    generate.js            # 三组确定性示例数据 + 推荐参数
    shadow.js              # 对象空间自遮挡阴影图（与相机无关）
    camera.js              # 正交轨道相机、反投影拾取、比例尺
    raster.js              # 软件三角形光栅器 + z-buffer（明暗/遮罩/分类三缓冲）
    annotate.js            # Canvas 2D 叠加：标尺 / 边缘框 / 无数据斜线
    review.js              # 对照集构建、params.json、自包含 comparison.html
  src/scene.js, src/renderer.js   # 保留的 Canvas 2D 场景基线
  scripts/generate-samples.mjs     # 生成 samples/*.png
  scripts/verify.mjs               # 端到端断言与证据输出
  tests/                           # node:test 测试（含 app 控制器 DOM 桩冒烟）
  samples/                         # 自生成 16 位样本 PNG + params.json
  demo/                            # 原静态场景演示
```

## 渲染约定

- 坐标：网格 `k = j*nx + i`，i 向右、j 向下；世界 X 向右（列）、Y 指向图像上方（行 0 为 +Y）、Z 为起伏高度（mm）。
- 灯光向量指向光源：`L = (cos el·cos az, cos el·sin az, sin el)`，az=0 为图像右侧、az=90 为图像上方。
- 相机为正交轨道投影；`camEl=90, camAz=0` 即与输入图像同向的正面俯视。
- 遮罩约定：8 位灰度 PNG 中 255 表示投射阴影，0 表示受光/背景。
- 大图（任一维 > 1024）会先做保持物理尺寸的块平均降采样再计算阴影与渲染，状态条会显示工作分辨率。

## 基线说明

`src/scene.js` 导出 `group/rectangle/circle/sprite` 场景工厂，`src/renderer.js` 提供
`CanvasRenderer`（z 序、变换、透明度）；`demo/` 是静态夜色海湾场景，`tests/renderer.test.js`
用录制式 Canvas 上下文验证其命令契约。该基线与工作台互不依赖，`npm test` 会一并运行。

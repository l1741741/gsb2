# Canvas Scene Renderer + 远景替身校样

这个目录原来是一个零依赖的 Canvas 2D 场景渲染示例。本任务在它的基础上新增了一套
**远景替身（imposter）校样**：把同一件展品在多个角度拍下的透明图拼成远处的替身，
镜头绕过去时外形保持稳定、落脚点不跳、透明区不漏黑边。

## 需求

- Node.js 20+（跑测试和素材生成）。
- 一个现代浏览器（看离线校样页）。
- 无第三方包、无远程素材、页面不联网。

## 快速开始

在本目录下：

```sh
npm test          # 单元测试 + 页面逻辑测试（Node，含 DOM/Canvas 替身）
npm run demo      # 起本地静态服务器（端口 4173）
```

浏览器打开：

- `http://localhost:4173/demo/proof.html` — **远景替身校样台**（本任务主体）
- `http://localhost:4173/demo/` — 原有静态场景示例（未改动）

如果 4173 被占用，换端口即可：`python3 -m http.server 4917`，再访问
`http://127.0.0.1:4917/demo/proof.html`。

## 校样页怎么用

页面左侧是主场景（900×560 画布，地面脚点固定为 `(450, 430)`），右侧是控制面板。

1. **视角**：拖动画面绕物（Shift+拖动为 0.04°/px 微调），或直接输入角度。
   角度按一圈归一，`-10` 与 `350` 是同一个朝向。
2. **采样模式**：`最近角度` 取距离最近的一张照片；`相邻过渡` 在顺时针方向相邻的两张
   照片间线性插值。素材表是环形的：最后一张 `305°` 与第一张 `10°` 能跨接缝过渡，
   且不要求间隔均匀。
3. **素材表校验**：页面上半部读 `manifest.json`，逐条指出缺角度、重号、
   图片加载失败、可见框越界、锚点不在可见框内等问题。「载入含错表」按钮
   切到 `manifest-broken.json`，可以实地看到这些报错。
4. **幕上图层**：列出两层各自的原图文件、画框、裁边记录、原图用区、
   缩放倍率、幕上矩形、源锚点与幕上锚点，以及权重百分比。
5. **两种采样模式并排** / **透明区拼接对比**：前者对比最近与过渡，后者把两张相邻
   照片按同样权重叠在棋盘格上；左图是直混（透明区的黑会混进物体），右图是预乘。
6. **导出**：点「导出一帧 PNG」会同时下载一张 PNG 和一份同名 `.json`。JSON 记录
   脚点、朝向、采样区间、每层权重、锚点换算，以及 `calibration` 核对结果
   （`anchorsOnFoot`、`maxAnchorFootDelta`）。
7. **自动来回 350↔10**：12 秒一个来回，用来观察跨接缝过渡时外形与脚点是否稳定。

## 素材表格式

`demo/assets/turntable/manifest.json` 是一个 `{ views: [...] }` 对象；每一行：

| 字段 | 含义 |
| --- | --- |
| `id` | 该视角的唯一标识 |
| `angle` | 相机朝向，度；按一圈归一 |
| `image` | 相对 `demo/assets/turntable/` 的 PNG 文件名 |
| `frame` | PNG 像素尺寸（可选，但会与实际尺寸核对） |
| `visible` | 透明图内部的不透明包围框 `{x, y, width, height}` |
| `anchor` | 与地面的接触点，PNG 像素坐标；必须落在 `visible` 内 |
| `crop` | 裁边来源记录（`null` 表示未裁边） |
| `note` | 人类可读备注 |

合成时用的缩放比例只由 **可见高度** 决定（`objectHeight / visible.height`），
因此两张照片画框大小、裁边范围不同也不会改变物体的实际大小；每层的
`anchor` 都映射到同一个幕上脚点 `(450, 430)`，所以裁边不会让物件“跳离底座”。

## 素材来源

`demo/assets/turntable/*.png` 由 `tools/generate-fixtures.mjs` 程序生成：

```sh
node tools/generate-fixtures.mjs
```

它把同一件不对称道具（锥形桅杆、朝向 +X 的旗板、+X 侧舱、-X 配重）分别渲染到
`10° / 72° / 118° / 196° / 250° / 305°`，间隔刻意不均匀（62°、46°、78°、54°、55°、65°）。
其中 `72°` 与 `250°` 用偏移裁边、`118°` 与 `305°` 用收紧裁边，故意让画框和锚点不一致。脚本同时生成
`manifest.json`（正常表）和 `manifest-broken.json`（故意含缺角度、重号、坏图片路径、
锚点越界，供页面演示报错）。生成的 PNG 是 8-bit RGBA、非压缩滤镜 0。

## 合成与黑边

`src/imposter.js` 的 `compositeImposter` 把 1–2 层先各自栅格化到同一并集矩形，
再在 **预乘 alpha** 空间按权重相加，最后才转回直 alpha。透明像素（通常 RGB=0）
因此对颜色没有任何贡献；如果直接按直 alpha 平均，透明区的黑会把物体边缘拖暗，
这正是页面右图想展示的问题。合成结果是一张“干净的”贴片，在场景里只画一次，
不会因为透明度叠加而二次变暗。`decontaminateTransparentColors` 还会把完全透明
像素的 RGB 填成邻近颜色，避免缩放采样时把黑边带进来。

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/angles.js` | 角度归一圈、环形最近/过渡采样 |
| `src/manifest.js` | 素材表结构校验、图片元数据交叉核对 |
| `src/placement.js` | 按可见框缩放、按锚点落到同一脚点 |
| `src/blend.js` | 预乘混合、透明 RGB 去污染、透明包围框 |
| `src/imposter.js` | 多层合成（含直混诊断模式） |
| `demo/proof.html` / `demo/proof.js` | 离线校样页 |
| `demo/assets/turntable/` | 生成的透明图与素材表 |
| `tools/generate-fixtures.mjs` | 程序生成转台素材 |
| `tools/png.mjs` | 生成/解码用的小 PNG 编解码 |
| `tools/preview-page.mjs` | 用 Node 替身渲染页面并输出 PNG 预览（`demo/previews/`） |
| `tools/smoke.mjs` | 真浏览器无头冒烟检查（需在沙盒外运行） |
| `tests/` | 单元、页面逻辑与素材一致性测试 |

## 验证

```sh
npm test
node tools/preview-page.mjs   # 生成 demo/previews/*.png 供离线查看
```

`demo/previews/` 里是沙盒内能生成的证据图：`blend-350.png`（跨 305°→10° 接缝，
两张照片权重 30.8% / 69.2%，脚点 450,430）、`blend-118-cropped.png`（只有收紧
裁边的 118°，脚点仍在 450,430）、以及每张对应的 `-nearest` / `-blend` 模式并排图
和 `-compare` / `-compare-premultiplied` 黑边对比图。

`npm test` 覆盖：

- 角度归一、环接缝、非均匀间隔、重号与空表；
- 素材表校验（缺角度、重号、锚点越界、加载失败）；
- 缩放与锚点换算（不同裁边、不同画框仍落到同一脚点）；
- 预乘混合 vs 直混的像素级差异（透明区不参与颜色）；
- 页面在 DOM/Canvas 替身下真实跑通：读表、采样、图层面板、模式对比、导出与
  含错表报错。

无头浏览器冒烟（可选）：

```sh
node tools/smoke.mjs
```

它直接用 CDP 驱动 Chromium headless shell，校验真实浏览器里的导出 PNG、
跨接缝权重、脚点固定与含错表报错。**当前执行环境（macOS Seatbelt 沙盒）
会拦住 Chromium 的 Mach 端口注册**，因此这个脚本需要在沙盒外运行；
`tools/preview-page.mjs` 是在沙盒内也能跑的替代证据。

## 原有场景示例

`src/scene.js` / `src/renderer.js` 的 API 未改动：`group`、`rectangle`、`circle`、
`sprite` 节点，以及 `CanvasRenderer.render(root, { clear, width, height })`。
`demo/index.html` 的夜色海湾场景保持原样，测试里也保留原有命令契约用例。

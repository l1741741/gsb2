# Ink Proof · 压感线稿校样页

给电子签名 / 手绘草稿做的本地 TypeScript 校样工具：读取带归一化坐标、毫秒时间、
压力与提落笔分段的笔迹文件，回放定位「小尺寸顺滑、放大后慢转弯冒尖角」一类的
边缘问题，并直接导出高分辨率透明 PNG 与可重放笔迹数据。

纯本地运行，无运行时第三方依赖（浏览器端只有 TypeScript 编译出的原生 ESM）。

## 快速开始

```sh
cd ink-proof
npm install        # 仅安装开发依赖（typescript；校验脚本另用 @napi-rs/canvas / jsdom）
npm run build      # tsc 编译 src/ → dist/
npm start          # node serve.mjs，打开 http://127.0.0.1:4180/
```

也可以直接用任意静态服务器指向本目录（入口 `index.html`，脚本加载 `./dist/app.js`，
所以请先 `npm run build`）。

## 功能对照

| 需求 | 实现 |
| --- | --- |
| 读取本地笔迹文件 | 「打开笔迹文件」/ 拖拽 JSON；支持规范格式与 `strokes`/`points`/`segments`、`[x,y,t,p]` 元组、`time/ts/pressure/force` 别名、扁平 `strokeId`/`penUp` 分段、像素坐标自动归一化、每笔相对时间自动拼接 |
| 显示缩放 / 原尺寸切换 | 「适应窗口」与「原尺寸 100%」分段切换，另有 25%–600% 缩放滑块/按钮；所有位置与笔宽都在同一文档坐标变换下换算 |
| 压感 + 速度模拟 | 最大/最小笔宽、压力响应指数、速度减细强度与参考速度、笔宽时间平滑、墨迹不透明度/颜色；停顿、零压、连续重复点、极稀疏采样均有确定性稳定处理 |
| 稳定边缘 | 默认 **稳定 Ribbon 管线**：连续重合点合并 → 向心 Catmull-Rom 密化（穿过原始点、不过冲）→ 逐点法线变宽轮廓 + 圆端帽 → 单闭合多边形填充。另提供「逐段对照」管线复现 Butt 接头尖角/缝隙 |
| 自交不重复加深 | 每一笔先画到独立离屏图层（不透明墨色），再按整笔不透明度一次性 `source-over` 合成；笔内自交在图层里是几何并集，交叉处 alpha 等于单层值 |
| 两笔相盖保留顺序 | 笔画按文件顺序逐笔图层合成，后笔压前笔，独立笔画重叠保留叠墨与颜色顺序 |
| 时间条回放 | 任意拖动/点击时间条到笔画中间或拖回；画面是 `renderFrame(file, settings, T)` 的纯函数，段内按时间插值笔头；rAF 只推进时间，与刷新率无关，正序/逆序/同刻渲染哈希一致 |
| 导出 | 1×（文档原尺寸 800×600）/2×/3×/4× 或 0.5–8× 自定义倍率透明 PNG；导出始终走稳定 Ribbon，位置与笔宽随倍率等比；另导出 `*-replay.json`（本工具可重新打开回放，含笔触设置快照） |
| 样例与采样点可视化 | 内置确定性样例（也可下载 `samples/sample-ink.json`）：慢掉头+停顿重复+零压+稀疏跨顶、同笔多处自交、两笔端点相接+回描重叠、3 点极稀疏大转弯、单点按压；可切换采样点/原始折线/问题标记，体检列表点击即跳转并居中 |

## 笔迹文件格式（ink-proof/1）

```json
{
  "format": "ink-proof/1",
  "canvas": { "width": 800, "height": 600 },
  "brush": { "maxWidth": 7, "minWidth": 0.8, "pressureGamma": 0.9,
             "speedResponse": 0.6, "speedRef": 1000, "widthSmoothing": 0.35,
             "inkAlpha": 0.9, "inkColor": "#16233b", "pipeline": "ribbon" },
  "strokes": [
    {
      "id": "turn-hairpin",
      "color": "#16233b",
      "points": [
        { "x": 0.1375, "y": 0.25, "t": 0, "p": 0.55 }
      ]
    }
  ]
}
```

- `x/y`：相对 `canvas` 的归一化坐标（0..1，y 向下）；
- `t`：毫秒。规范文件为跨笔全局时间轴；解析器也接受每笔从 0 开始的相对时间并按
  400ms 抬笔间隔拼接；
- `p`：压力 0..1，允许 0；
- 每个 `stroke` 即一次落笔→抬笔分段，笔与笔之间永不几何连接。

宽松解析还接受：点为 `[x, y]` / `[x, y, t]` / `[x, y, t, p]`；字段别名
`time|ts|timestamp|timeMs`、`pressure|force|press`；顶层扁平 `points` 流用
`strokeId|segmentId|id` 分组或 `penUp:true` / `pen:"up"` / `down:false` 分段；
坐标数值明显大于 1 时按像素处理（优先用 `canvas`，否则按坐标上界推断）。

## 代码结构

```
src/
  types.ts      类型、默认笔触设置、数学小工具
  format.ts     多形态读取/规范化/校验、规范 JSON 序列化、时间范围
  brush.ts      压力+速度笔宽模型（重合点游程 O(n) 速度估计、宽度平滑）
  geometry.ts   去重、向心 Catmull-Rom 密化、Ribbon 轮廓/圆端帽、
                逐段 Quad 对照、线段求交
  timeline.ts   时刻 T 的笔画前缀裁剪与段内插值笔头（确定性）
  issues.ts     转弯/稀疏/自交/相接/停顿检测与空间聚类标记、体检统计
  render.ts     renderFrame：每笔独立图层合成 + Ribbon/对照双管线 + 屏幕叠加
  export.ts     倍率离屏渲染、透明 PNG、可重放 JSON、下载
  selftest.ts   浏览器内真实 Canvas 像素自检（确定性/交叉均匀/跨笔叠加/倍率比例）
  sample.ts     内置确定性样例构造
  app.ts        DOM 绑定、视图变换、rAF 回放、状态与自动化 API
scripts/
  gen-sample.mjs        由编译产物生成 samples/sample-ink.json
  node-pixel-check.mjs  Node + @napi-rs/canvas(Skia) 像素校验并导出核对图
  headless-check.mjs    本机 Chrome + CDP 端到端校验（含 UI 截图/裁剪图）
tests/                  node:test 单元/契约测试（针对 dist 编译产物）
serve.mjs               零依赖本地静态服务器
```

## 验证

```sh
npm test            # tsc 编译 + 31 个 node:test 用例（解析/笔宽/几何/体检/渲染契约）
npm run check:node  # Skia 真实栅格化 5 项像素断言 + 导出全图/裁剪图到 $TMPDIR/ink-proof-verify-node
npm run check:chrome# 无头 Chrome + CDP 跑页面内 selftest、截图与高分辨率裁剪图
npm run sample      # 重新生成 samples/sample-ink.json
```

`check:node` 的关键像素结论（样例默认笔刷、墨迹 alpha=0.5、2× 栅格化）：

- 确定性：8 个时刻正序/逆序渲染的全图 FNV 哈希一致，同刻两次一致；
- 同笔自交：Ribbon 交叉点 alpha 最大值 = 128（= 255×0.5，与单层内部完全一致，
  偏差 0）；逐段对照管线交叉处 αmax 达 218–238，复现重复加深；
- 两笔独立交叉：重叠区 alpha ≈ 162–191，高于单笔区 ≈ 101–128，且颜色向后笔偏移；
- 倍率：恒定 10px 笔宽在 1× 图中测为 10px、4× 图中测为 40px，画布 800×600 → 3200×2400。

> 沙箱说明：在受限 Seatbelt 环境里启动 Chrome 可能因 ProcessSingleton 无法创建
> 临时 socket 目录而中止（`Failed to create socket directory`，退出码 21）。
> 这是环境沙箱限制，不是工具问题；在你自己的终端运行 `npm run check:chrome`
> 即可完成真实浏览器校验。Node 侧 `npm run check:node` 不依赖浏览器。

## 自动化 API

页面加载后暴露 `window.__INK_PROOF__`：`getState()`、`loadSample()`、
`loadText(text, name?)`、`seek(t)`、`setBrush(patch)`、`setOverlay(key, value)`、
`runSelfCheck()`（返回报告）、`renderExportCanvas(scale, time?, pipeline?)`。
`scripts/headless-check.mjs` 即通过该 API 做端到端校验。

# 瓶身标签展开小样（Bottle Label Proof）

把轴对称瓶身 + PNG 贴纸的贴附效果做成可交给印刷的二维展开小样：预览一瓶到底贴成什么样、算清楚斜面/收腰/周向接头的拉伸、能绕过接缝检查，并导出与位置数据可复现的小样。

本目录是在原有 Canvas 2D 场景基线（`scene.js` / `renderer.js`）之上的扩展，无第三方依赖。

## 快速开始

```sh
npm test          # 28 个测试：几何、拉伸、接缝、软件栅格像素、demo 启动、导出回读
npm run demo      # 启动静态服务器
node tools/export-examples.mjs ./exports   # 无浏览器批量导出三种示例
```

演示页：`http://localhost:4173/demo/`

## 三种示例（对应需求 5）

| 示例 | 瓶身 | 标签 | 结论 | 关键读数 |
| --- | --- | --- | --- | --- |
| `straight` 等直径 | 直身 r=41.4 mm | 260×96 mm 全包 | **正常** | 周向 ±0.0%，纵向 0.0%，接头 3.00–3.00 mm |
| `waisted` 收腰 | r 从 46 收至 34 再回到 46 | 260×96 mm，带跨腰 | **需确认** | 周向 −17.8%…+11.2%，纵向上到 +7.3%，最大斜面 21.25°，接头 2.46–3.33 mm（差 0.87 mm） |
| `undersized` 无法容纳 | 细直身 r=18 mm | 260×96 mm | **不合法** | 周向 −56.5%，超过 ±25% 上限；标贴周长与瓶身不匹配 |

判定规则（`src/label.js` 的 `DEFAULT_TOLERANCES`）：
- `|偏差| ≤ 2%` → 正常；`2% < |偏差| ≤ 25%` → 需确认；`> 25%` → 不合法。
- 标贴带越出瓶身高度、最窄圆周大于标签宽度、带内半径为零 → 直接不合法。
- 接头余量小于 1 mm、宽度在带内无零拉伸圆周 → 需确认。

阈值都可按工厂/客户标准改写。

## 建模约定（决定所有读数）

- 净尺寸，单位 mm。瓶身是回转体，截面为高度-半径折线 `samples: [[h, r], …]`。
- **标签按整圈包覆看待**：印刷宽度 `width` 的 `u∈[0,width]` 线性映射到方位角 `[startAngle, startAngle+2π)`。
  于是周向缩放系数 `kH(h) = r(h)·2π / width`，即「规定宽度」与「该高度实际周长」之比。
  `kH = 1` 的高度就是零拉伸高度（带内有则报告 `zeroStretchHeight`）。
- 纵向：`v∈[0,height]` 线性映射到高度 `[bottom, bottom+height]`，子午线弧长系数 `kV(h)=√(1+r′(h)²)`。
- 所有系数 ≥ 1；`stretch.*.minDeviation / maxDeviation` 是 `系数−1`，负值代表贴纸在瓶上被压缩（图看起来更窄）。

## 需求与实现对照

1. **给定截面/PNG/实际尺寸，画出瓶身与标贴位置**
   - `src/profile.js` 截面插值；`src/camera.js` 正交轨道相机；`src/bottlePreview.js` 逐格贴图（每格一个仿射 `texturedQuad`，第四角残差实测 < 0.18 px）+ 瓶身轮廓/顶底盖椭圆。
   - PNG 通过 `demo/artwork.js` 读入；无图时按真实长宽比生成示例贴纸（带方向箭头、左右缘不同标记，镜像或倒贴一眼可见）。

2. **匹配实际宽度，报告斜面 / 高度变化 / 跨周向接头的拉伸**
   - `placeLabel()` 输出 `stretch.horizontal`（周向）、`stretch.vertical`（斜面/高度变化，含 `maxSlopeDegrees`）、`seam.tab`（接头贴附后两端宽度、差值 mm/%）。
   - 页面右栏「拉伸报告」+ `report.js` 的文本报告把三处分别列出来。

3. **接缝可旋转检查，不出现倒贴或透明边发黑**
   - 拖动即绕瓶身旋转（`pointermove`），`看接缝` / `转到背面` 一键定位；背面贴图不绘制、正面覆盖，转过去能看到接缝另一侧。
   - 贴图网格从接缝前 0.5 格起步，`u=0` 与 `u=width` 都落在真实格子上，不镜像、不重叠；相邻格四周外扩 1 px 消除抗锯齿白缝。
   - 透明像素下先铺不透明纸底（`paperBackdrop`），验证测试断言取样点是纸色而不是黑色/页面底色。

4. **导出留接头的二维打印小样 + 位置数据，可重开复现**
   - `print.js`：`flatProof`（图 + 接头 bleed + 裁切角标 + 10 mm 标尺，单位 mm）、`proofToSVG`（直接可打印的毫米 SVG）、`manifest`/`loadManifest`（截面 + 标签 + 图 + 放置 + 分析 + view）。
   - 页面按钮：导出 PNG（4 px/mm）/ SVG / JSON；`重新打开 JSON` 走 `loadManifest`，`compareAnalysis` 逐字段比对（测试与 `tools/export-examples.mjs` 均校验往返一致）。

5. **三示例区分正常 / 需确认 / 不合法** — 见上表，`npm test` 与导出脚本都会断言状态与预期一致。

## 代码结构

```
src/profile.js       截面归一化、插值、斜率、按高度裁切
src/label.js         标签定义 + 贴合分析（状态、拉伸、接头、零拉伸高度）
src/camera.js        正交轨道相机、fitView、投影
src/bottlePreview.js 预览场景（轮廓、纸底、逐格贴图、接缝线、越界提示）
src/scene.js         场景节点：新增 polygon / polyline / texturedQuad / text / group.clipPath
src/renderer.js      CanvasRenderer 对应新增节点的绘制
src/print.js         展开小样、SVG、manifest 往返
src/report.js        车间文本报告
src/examples.js      三种示例与截面预设
demo/                index.html / main.js / artwork.js
tools/export-examples.mjs  无浏览器批量导出并自检
tests/               renderer / bottlePreview / print / demo 四组测试 + 软件栅格
```

## 验证说明

- 浏览器渲染在本机沙箱内无法启动 Chromium（`MachPortRendezvous` 被拒），因此像素级验证走 `tests/softwareCanvas.js` 软件栅格（按 `renderer.js` 的 Canvas 2D 契约实现 4×4 超采样）。真机请用 `npm run demo` 打开页面目视确认。
- `demo.test.js` 用 DOM 桩启动真实 `demo/main.js`，覆盖渲染命令、示例切换、导出/回读、拖拽轨道，不替代浏览器但能防止装配错误。

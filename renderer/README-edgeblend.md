# 双机展墙融合预览与出图

平面墙、两台投影机、统一毫米墙面坐标的离线工具。载入一张壁画 PNG，按实测四角设定两台机器的投影范围，在浏览器里预览双机合成效果并导出两张按各自分辨率生成的 PNG 和一份可重开的标定文件。

浏览器打开 `http://localhost:4173/demo/edgeblend/` 使用（页面无任何外部请求，可完全离线）。仓库同时保留原有的 Canvas 场景基线（`src/scene.js`、`src/renderer.js`、`demo/`）。

## 运行

```sh
npm test          # 单元 / 契约测试
npm run sample    # 无浏览器端到端：样例预览 + 两张 PNG + 标定 + 由导出图重新合成校验
npm run demo      # 本地静态服务器（http://localhost:4173/demo/edgeblend/）
npm run check-demo
```

`npm run sample` 会写入 `artifacts-preview/`（已忽略，可随时重建）：
`wall-preview.png`、`projector-A-1920x1080.png`、`projector-B-1920x1080.png`、
`mask-A/B-*.png`、`edgeblend-AB.json`、`recomposition-from-exports.png`、`verify.json`。

## 功能对照

1. **载入与输入**：壁画 PNG 拖入或选择；两台机器各自输入输出分辨率与墙面四角（墙坐标统一为 mm，四角顺序左上/右上/右下/左下）。四角允许是任意凸四边形，允许不同大小、不同倾斜。
2. **三种预览**：双机合成、仅投影机 A、仅投影机 B。拖动角点、改数字、换壁画或改墙面范围都会立即重算单机缩略图与墙面预览。两机都通过单应性（投影变换）把各自像素网格映射到墙面同一坐标系，重叠区跨过的直线不会因像素网格不同而断开（`tests/edgeblend-resolution.test.js`、`tests/edgeblend-contract.test.js` 里用斜投 + 直线做回归）。
3. **亮度交接**：重叠区按「离各自交接边的距离」做 smoothstep 分配光量，两份份额恒和为 1；单机区恒为 1（原图亮度）。不是叠一层半透明色。页面内置「纯灰」「灰梯」测试图，亮度检查表按仅 A / 仅 B / 重叠内部 / 重叠边缘四个区域给出均值与范围。导出的每台 PNG 已乘上自己的份额，并另附 `mask-*.png` 灰度权重图，便于核对。
4. **未覆盖与无效设置**：墙面范围内既不在 A 也不在 B 的格子以红色网格标出，并在「墙面覆盖」里给出段数与面积。四边形自交、面积过小、角点过近、非凸或分辨率越界时，状态区点名是哪一台无效（例如「投影机 B 的设置无效：…」），画面保持上一次可用结果，被拒的形状以红色虚线显示。
5. **出图与重开**：`生成两张 PNG 与标定文件` 按各自原生分辨率出图，同时给出标定 JSON 与「由两张导出图按标定重新合成」的预览。重新合成会与当前预览按墙面网格逐块比较，给出平均 / p95 / 最大通道差与覆盖一致性；`consistent` 为真即表示墙面图案、重叠权重与预览一致。标定文件包含壁画尺寸与 SHA-256、墙面范围、两台机器的分辨率与四角，可直接重新打开恢复设置。

## 样例

内置样例壁画 2400 × 1200：上半是灰梯条带（带竖向网格），下半是棋盘，叠加红、绿细斜线，用来同时检查直线连续性与亮度。投影机 A 近正投；投影机 B 明显斜投（右上角比左侧高 270 mm），只与 A 左侧部分相交，样例的墙面范围内因此留有真实未覆盖段。

## 结构

- `src/edgeblend/geometry.js` — 凸四边形校验、相交多边形/面积、未覆盖网格、重叠光量场 `createBlendField`
- `src/edgeblend/projective.js` — 单位方格 ↔ 墙面四角的单应性及逆变换
- `src/edgeblend/outputs.js` — 单机输出图、墙面点采样、双机求和
- `src/edgeblend/preview.js` — 墙面预览光栅（三种模式）
- `src/edgeblend/coverage.js` — 覆盖/重叠/未覆盖段/交接边
- `src/edgeblend/rig.js` — 校验与「保留上次可用结果」
- `src/edgeblend/calibration.js` — 标定 JSON 生成/解析
- `src/edgeblend/export.js` — 出图捆绑、权重蒙版、重新合成与一致性校验
- `src/edgeblend/png.js` — 无依赖 PNG 编码（浏览器用 CompressionStream，Node 用 zlib）
- `src/edgeblend/sample.js` — 样例壁画与样例机位
- `demo/edgeblend/` — 页面与应用逻辑
- `scripts/` — 无浏览器端到端与快速自检

## 说明与边界

- 只处理平面墙；不做曲面、梯形之外的镜头畸变、颜色校正或多机超过两台。
- 预览是「墙面看起来怎样」的模型：按亮度份额求和、截断到 255，不模拟投影机的伽马/黑位/环境光。
- 模式切换只影响预览显示，不改变导出内容；导出始终是双机融合结果。
- 导出文件较大（1920 × 1080 RGBA PNG 约 0.5 MB/台），浏览器里以 Blob URL 直接下载。无浏览器环境下用 `npm run sample` 生成同样的产物。

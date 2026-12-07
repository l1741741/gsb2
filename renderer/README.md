# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 20 or newer for tests.
- A modern browser for the visual demo.
- No third-party packages or remote assets.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` to inspect the static scene. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules. The demo uses only local JavaScript and Canvas primitives.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.

## SDF 形体校样（sdf/）

`npm run demo` 后打开 `http://localhost:4173/sdf/`（若 4173 被占用，换任意端口 `python3 -m http.server <port>`）。这是一个 WebGL 光线步进校样页，用于在网格定稿前快速试圆滑按钮、指槽这类形体：

- **场景即本地 JSON**：只有球（`sphere`）和圆角盒（`roundBox`）两种形体，各自支持 `translate` / `rotate`（欧拉角，度）/ 尺寸参数。组合节点 `union`、`intersect`、`subtract`、`smoothUnion` 按树的次序求值，"先挖孔再合并"或"先合并再挖"都能直接写出来。
- **圆滑并集**：`smoothUnion` 的 `k` 是圆角半径，面板滑杆会覆盖所有 `smoothUnion` 节点的 k；k=0 退回硬接缝。被 `subtract` 挖出来的表面用独立的"挖除面颜色"显示，与原始正面区分。
- **相机**：透视相机，拖拽旋转、滚轮推近。示例场景带 `insideView` 内部视点——起点在实心内部时沿取负的距离场步进，看到的是离开实心区域的内壁，而不是贴在起点的一个平面。
- **屏幕取样**：点击画布返回命中状态、首个表面距离、材质与迭代次数；最大观察距离和迭代预算可调。迭代预算耗尽的像素在画面中显示为品红诊断色，取样结果也会标出"未收敛"。
- **示例与存档**：内置"双盒球形凹槽"（先挖后并）和"对照球"（球心间距 2.0）两个例子。相机与组合设置可保存到 localStorage 或导出为 JSON，重开后自动恢复，"复测取样点"用同一屏幕点复核凹面、背景与内壁。

实现上 CPU 求值器（`sdf/sdf-cpu.js`）与 GLSL 代码生成器（`sdf/sdf-glsl.js`）从同一份规范化场景（`sdf/scene.js`）出发，保证取样读数与画面一致；`tests/sdf.test.js` 覆盖求值、CSG 语义、内部起点步进与未收敛诊断。

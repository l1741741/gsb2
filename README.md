# gsb2

gsb2 任务工作仓库。

## 目录

- `preview/` — **轨道机位预览**：零依赖、可离线运行的三维相机轨道预览工具。
  支持本地 JSON 路线 / 关注点 / 停顿 / 时长输入、场外轨道视角与机位视角、
  按实际弧长计时、停顿连续、循环接合/跳回、朝向退化（重合 / 上方向）检测与提示、
  指定时刻姿态导出，附三个演示场景。详见 [`preview/README.md`](preview/README.md)。
  快速运行：`cd preview && npm run serve`，或直接用浏览器打开 `preview/index.html`。
- `renderer/` — 早期的零依赖 Canvas 2D 场景图基线（含 node:test 与静态 demo）。

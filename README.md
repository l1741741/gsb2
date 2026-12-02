# gsb2

GSB2 任务工作仓库（任务 45234：图书馆馆藏页深色预览本地 PNG 转换工具）。

主要交付物在 [`renderer/`](renderer/README.md)：

- 零依赖的本地 PNG 深色化工具：网页版（`renderer/app/`，`npm run serve` 后打开 `/app/`）
  与 Node CLI（`renderer/scripts/convert-cli.mjs`）共用同一套纯 JS 核心
  （区域标注与可保存 JSON、显式优先级 + 内羽化合成、淡色小字/灰阶底对比度增强、
  Alpha 保留、低对比提示、处理区域图、坐标回溯）。
- `cd renderer && npm test` 运行 31 项测试（含 1×/2×/3× 多缩放验证与真实 PNG
  编码器兼容）；`npm run verify` 生成示例与验证证据到 `renderer/examples/`。
- `renderer/demo/` 与 `renderer/src/scene.js`、`renderer/src/renderer.js`
  是任务起点提供的独立 Canvas 2D 场景基线，原样保留。

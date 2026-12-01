# gsb2 任务工作仓库

本仓库包含两个互不依赖的 Node.js 工程：

- [`board-clean/`](./board-clean/README.md) —— **旧展板扫描件本地排版清稿工具**（本题交付物）。
  读取灰度/彩色 PNG，按原图坐标配置保护区域（图章/照片/淡铅笔线）与空白采样处，
  做有依据的明暗不匀纠正、保护区分层保留、未确信区域提示，并输出排版清稿、
  亮度修正图、未确信区域图与四图并排定位页；自带网格/弱线样本生成器、
  浏览器标注台和 49 项自动化测试。零第三方依赖，Node.js 20+ 即可运行。

  ```sh
  cd board-clean
  npm run gen-samples     # 生成样本 PNG 与配套配置到 samples/
  npm test                # 运行全部测试
  npm run process         # 按 samples/sample.config.json 处理，产物在 samples/out/
  npm run serve           # 启动浏览器标注台 http://127.0.0.1:4180/web/
  ```

  完整说明见 [`board-clean/README.md`](./board-clean/README.md)。

- [`renderer/`](./renderer/README.md) —— 任务初始快照附带的独立 Canvas 2D 场景渲染基线，
  保持原样，`cd renderer && npm test` 可运行其 6 项测试。

一键自检（生成样本 → 全部测试 → 三套配置出图）：

```sh
npm run verify
```

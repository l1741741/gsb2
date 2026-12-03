# gsb2

gsb2 任务工作仓库。

## 子项目

- [`renderer/`](renderer/) — 零依赖 Canvas 2D 场景图基线（`npm test` / `npm run demo`）。
- [`lightmap-checker/`](lightmap-checker/) — 离线光照图（lightmap）UV 排布检查器：
  读入切面图块 JSON，按每米纹素数排样到指定图幅，导出每实例图幅编号与逐顶点新 UV，
  并生成可缩放 Canvas 预览与密度/输入检查报告。

  ```sh
  cd lightmap-checker
  npm test        # 36 项测试
  npm run check   # 生成 out/preview.html、lightmap-uv.json/.csv、report.md
  ```

  演示数据见 [`lightmap-checker/examples/sample-input.json`](lightmap-checker/examples/sample-input.json)，
  交付物示例在 [`lightmap-checker/out/`](lightmap-checker/out/)。

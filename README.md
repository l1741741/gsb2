# gsb2 任务仓库 · 展柜磨砂玻璃材质比较台

本仓库包含两部分：

- **`glass-lab/` —— 交付主体：离线三维材质比较小场景（WebGL2，零依赖）。**
  面向展柜打样：在同一相机与灯光下切换「关闭玻璃 / 透明 / 四档磨砂」，
  比对玻璃后的彩色格测试图案、彩色物体与高度标记，重点观察玻璃边缘失真；
  提供 5 种设备分辨率 × 6 材质的对比度统计、A/B 双材质对照图导出、
  可复现彩色格/遮挡例子与技术限制说明。

  运行：

  ```sh
  npm run serve            # 或 python3 -m http.server 8123
  # 打开 http://127.0.0.1:8123/glass-lab/
  npm test                 # 12 项 Node 测试
  npm run pattern          # 重新生成 glass-lab/assets 图样
  npm run sim              # 生成 Node 参考对比度矩阵
  npm run check:browser    # 可选：CDP + 本机 Chrome 端到端自查
  ```

  完整说明见 [`glass-lab/README.md`](glass-lab/README.md)。

- **`renderer/` —— 任务初始基线：dependency-free 的 Canvas 2D 场景图渲染器。**
  保持原样，`cd renderer && npm test` 可运行其 6 项测试，`npm run demo` 启动 4173 端口预览。

所有运行时代码不依赖网络或第三方包；`glass-lab/assets/` 下的 PNG/JSON 由仓库内脚本生成，也已随仓库提供。

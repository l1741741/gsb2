# gsb2 任务工作仓库

本仓库按任务编号组织多个独立的小项目。当前任务 `47935` 的交付物：

- **`proofing/` — 亚克力相交校样页（TypeScript 浏览器预览）**
  针对有色亚克力板相交/遮挡时的深度排序问题：逐像素射线求交 + 按实际深度合成，
  支持透视/正交镜头、旋转平移、本地场景 JSON 加载（三角网格 + 实例变换 + RGB/alpha）、
  像素级表面/深度/混色检查、PNG 与检查 JSON 导出、透明层数上限告警、
  三组内置场景与固定镜头对照输出。
  入口与说明见 [`proofing/README.md`](proofing/README.md)。

- `renderer/` — 此前的独立 Canvas 2D 2D 场景基线（无依赖 JavaScript 样例，`npm test`）。

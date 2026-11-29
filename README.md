# gsb2
gsb2 任务工作仓库

## 子项目

- `renderer/`：无依赖的 Canvas 2D 场景图基线（见其 README）。
- `normalmap/`：高度图 → 法线贴图离线工具。区分像素距与实物尺度，支持环绕/夹边边界对比、灯光方向预览、GL/DX 两种纵向约定导出，以及无数据点处理与可生成验证图形。用法见 [`normalmap/README.md`](./normalmap/README.md)。

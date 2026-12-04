# gsb2

gsb2 任务工作仓库。

## 音游谱面检查器（任务 47578）

`inspector/` 是一个用 TypeScript 实现的本地谱面作者检查工具：载入含拍点 / 速度变化 /
停拍 / 多轨道点按与长按的 JSON 谱面，在同一份时间换算上提供双坐标（谱面拍数 × 播放器时间）
Canvas 预览走带、同轨长按重叠 / 夹点 / 相邻判定间隔检查、轨道筛选、阈值调整与报告导出，
并附带覆盖变速突变、长按跨停拍、同轨冲突、合法齐奏的可生成示例与预期毫秒测试表。

```sh
cd inspector
npm test          # Node 22 直接运行 TypeScript 测试（31 项）
npm run build     # 生成 web/dist（零依赖构建）
npm run demo      # http://localhost:4188/web/
```

详见 [`inspector/README.md`](./inspector/README.md) 与 [`inspector/TEST-TABLE.md`](./inspector/TEST-TABLE.md)。

## 既有基线

`renderer/` 是零依赖 Canvas 2D 场景图渲染基线（`cd renderer && npm test`）。

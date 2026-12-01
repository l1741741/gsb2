# gsb2

gsb2 任务工作仓库。

## `renderer/` — Canvas 2D 场景基线

零依赖 Canvas 2D 场景图渲染器示例（Node 测试 + 静态 demo）。详见 `renderer/README.md`。

```sh
cd renderer && npm test && npm run demo   # http://localhost:4173/demo/
```

## `warp/` — 海报弯曲变形校正工具（任务 45196）

本地、零依赖的海报/宣传册弯曲校正工具：用户标注横纵辅助线，拟合引导对齐的平滑网格
（横纵交点共享强锚点 + 曲率正则 + CG 最小二乘），支持非均匀弯曲校正、双向约束无折叠校验、
三级有效区域掩膜与裁切选择、校正图/掩膜/工程参数导出与同文件复现，并附可生成的弯曲网格
样例与端到端验收（含“原本笔直输入”和“相冲突辅助线”）。

```sh
cd warp
npm test        # 31 个单元/端到端测试
npm run verify  # 生成样例并跑精度/冲突/复现验收（全部断言通过）
npm run web     # http://localhost:4189/web/ 浏览器工具
```

完整说明见 `warp/README.md`。

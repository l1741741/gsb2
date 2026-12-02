# gsb2
gsb2 任务工作仓库

## 模块

- [`renderer/`](renderer/README.md)：无依赖的 Canvas 2D 场景图基线。
- [`magnet/`](magnet/README.md)：俯视磁力推拉谜题。回合制、零件同时受磁力结算，
  结算结果与遍历顺序无关；含两个 BFS 验证可解的关卡、对称局面测试、撤销/重开/回放，
  以及 Canvas 2D 演示。纯 ESM、零第三方依赖，`npm test` 运行 44 个测试。

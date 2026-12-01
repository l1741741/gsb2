# gsb2
gsb2 任务工作仓库

## 目录

- `renderer/` — 无依赖的 Canvas 2D 场景渲染器基线（`npm test` / `npm run demo`）。
- `slabswap/` — 双层石板交换解谜游戏，复用 `renderer/` 绘制，可离线游玩与回放
  （`cd slabswap && npm test && npm run demo`，然后打开 `http://localhost:48911/slabswap/`）。

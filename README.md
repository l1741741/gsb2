# gsb2

GSB2 任务工作仓库（任务 45217：双层石板交换小游戏）。

## 本次交付：`slabswap/`

一个零依赖、可离线游玩与重放的双层石板交换解谜游戏（原生 JavaScript ESM + Canvas 2D）：

- 两道原创关卡，窗口交换保持坐标与局部形状，交换冲突原子回滚；
- 角色 / 箱子 / 墙每层归属明确，跨层重量机关与门状态按两层实际占用推导；
- 完整撤销（可撤到交换前并从同一回合继续）、确定性指令回放、回放 JSON 导入导出；
- 33 项 `node:test` 规则测试，覆盖交换冲突与跨层门状态；另有 BFS 关卡求解自检与浏览器冒烟脚本。

```sh
cd slabswap
npm test      # 规则测试
npm start     # http://127.0.0.1:4180/ 离线游玩
```

也可以直接打开 `slabswap/standalone.html`（内联全部资源的单文件版）。
详见 [`slabswap/README.md`](./slabswap/README.md)。

## `renderer/`

仓库自带的独立 Canvas 2D 场景渲染基线（场景图 + 录制式测试），保持原样、测试仍全部通过；
本游戏的棋盘绘制在 `slabswap/src/ui/render.js` 中直接使用 Canvas 2D API 实现，未改动该基线。

# gsb2
gsb2 任务工作仓库

## 子项目

- [`renderer/`](./renderer)：零依赖 Canvas 2D 场景基线（JavaScript，`npm test`）。
- [`workshop-sim/`](./workshop-sim)：**工坊配方排产本地推演工具（TypeScript）**。
  输入初始库存、工位数量、配方耗材/成品/时长与按秒事件（下单/取消/到货），
  输出逐事件账表（实存/预留/可用）、订单反查（原因/工位/实际起止）、
  同秒稳定处理顺序与配方循环依赖死锁的配方编号；自带两台工位的密集争料小样。

  ```sh
  cd workshop-sim
  npm test                                  # 22 个测试，Node 直接运行 TS
  node src/cli.ts run samples/workshop-two-stations.json
  node src/cli.ts order samples/workshop-two-stations.json O6
  npm run report                            # 生成 reports/ 下的 Markdown 账表与 JSON 报告
  ```

  详见 [`workshop-sim/README.md`](./workshop-sim/README.md)。

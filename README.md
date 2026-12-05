# gsb2
gsb2 任务工作仓库

## 目录

- `renderer/` —— 独立 Canvas 2D 场景基线（零依赖浏览器渲染样例）。
- `save-upgrader/` —— 原创探索游戏**离线存档升版工具**（TypeScript，Node ≥ 22.6 直接运行，零运行时依赖）：
  支持 v1/v2/v3 三版本本地 JSON 存档的相邻迁移与最旧档直达；
  道具多旧号合并、总量守恒、按单堆容量拆堆、溢出进待领取记录；
  同步改写任务/奖励/检查点编号引用，对丢失或多解映射给出缺口与影响；
  支持预览与确认导出、最新档幂等、批次坏档隔离；附带正常/合并溢出/引用无解三套样张与链-直达核对脚本。

  ```sh
  cd save-upgrader
  npm test
  npm run verify:samples
  node src/cli.ts preview samples/fixtures
  ```

  详见 [`save-upgrader/README.md`](save-upgrader/README.md)。

# gsb2

gsb2 任务工作仓库。

## 子项目

- `renderer/` — 独立 Canvas 2D 场景基线（零依赖浏览器示例 + `node --test`）。
- `orchestrator/` — 房间事件编排本地检查器（TypeScript，Node 22 直接运行）：
  输入有向房间图、候选事件表与路线约束，逐路线检查补给窗口/相邻重复/冷却/成本，
  支持种子复现、确定性求解、无解诊断与可复查报告。

  ```sh
  cd orchestrator
  npm test        # 19 个测试
  npm run demo    # 生成可解 / 锁定无解 / 违规修复三份演示报告
  ```

  详见 [`orchestrator/README.md`](orchestrator/README.md)。

# gsb2

GSB2 任务工作仓库。

## 组件

- `renderer/` — 依赖无关的 Canvas 2D 场景基线（JavaScript）。
- `sampler/` — 离线键盘音色采样渲染器（纯 Python 标准库）：读取分层样本清单
  和按采样时间书写的按键事件，输出混合 WAV 与可追溯的事件报告。入口与规则
  说明见 `sampler/README.md`。

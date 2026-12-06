# gsb2
gsb2 任务工作仓库

## 模块

- `renderer/`：零依赖 Canvas 2D 场景基线（见该目录 README）。
- `acoustics/`：离线听觉预览与推演工具。用 TypeScript 在房间/门洞图上推演声音传播，
  支持单向门、毫秒刻度门事件、低/高双频段衰减、监听员移动与回声合并窗口，
  输出简化平面图、逐次听见依据、时间轴与可复算 JSON。用法见 `acoustics/README.md`。

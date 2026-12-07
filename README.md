# gsb2

gsb2 任务工作仓库

## 目录

- `renderer/` — 独立 Canvas 2D 场景基线（零依赖 JavaScript，含 Node 测试）。
- `haptic_track/` — 触觉座椅振动控制轨生成工具（纯 Python 标准库）：
  读 PCM WAV + 毫秒标记表，输出固定更新率的归一化控制 CSV、带源采样号的
  事件时间表、与原音频等长的音响预览 WAV 与报告；内置合成演示
  （高频点击 + 连续/断续低音 + 禁止区 + 手工脉冲）。

  ```sh
  python3 -m haptic_track demo --outdir haptic_demo_output   # 一键演示
  python3 -m unittest haptic_track.tests.test_haptic_track   # 测试
  ```

  详见 `haptic_track/README.md`。

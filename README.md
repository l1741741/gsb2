# gsb2

gsb2 任务工作仓库。

## 子项目

- [`renderer/`](renderer/README.md)：独立 Canvas 2D 场景基线（零依赖 JS，`npm test`）。
- [`cuepack/`](cuepack/README.md)：教学练习提示区间本地批处理工具。
  输入长视频 + 提示区间表（前后余量、可选提示音），逐条输出录音棚可照表配音的
  独立 WAV 与来源/时间清单；支持片头片尾与相邻练习的裁切/补静音策略、
  提示音局部时间↔全片时间报告、多声道兼容、断点续跑与单条重做，
  并用可生成的定点脉冲/短视频做了 44 个测试。

  快速验证：

  ```sh
  cd cuepack
  python3 run.py make-fixtures --dir /tmp/cue_demo
  python3 run.py build --config /tmp/cue_demo/cuepack.json
  bash run_tests.sh
  ```

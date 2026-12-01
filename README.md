# gsb2
gsb2 任务工作仓库

## 多音轨教学视频交付工具 `audio_delivery/`

离线 Python + 本机 ffmpeg 工具：按语言/用途归并多片段音轨，歧义与无标签轨强制显式选择，
缺轨按清单补静音或停止，样本级防漂移拼接，输出带语言/默认轨标记的 MP4、音轨切点标记与
逐段来源表，并自带标识音端到端自检。

- 使用说明：[`audio_delivery/README.md`](audio_delivery/README.md)
- 一键检查：`bash scripts/run_checks.sh`（单元测试 + 标识音场景矩阵）
- 快速体验：`python3 -m audio_delivery.cli make-fixtures -o examples/demo_project`

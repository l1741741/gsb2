# gsb2
gsb2 任务工作仓库

## freeze_check — 展播片静止/卡顿批量核查工具

基于本机 ffmpeg 的 Python 批查工具（仅标准库，无需 pip 安装），扫描 MP4 中
值得回看原片的静止时间段，输出 HTML/CSV/JSON 报告与三联核对图，支持
CFR/VFR、检查区域、忽略时段与批处理容错。

```bash
python3 -m freeze_check selftest ./自测目录     # 环境自检
python3 -m freeze_check scan ./素材 -r -o ./报告  # 批量扫描
```

详细说明见 [freeze_check/README.md](freeze_check/README.md)。

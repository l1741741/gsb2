# gsb2
gsb2 任务工作仓库

## looptuner — PCM WAV 循环接点筛选与导出

离线命令行工具(纯 Python 标准库),用于把 PCM WAV 处理成可无缝循环的背景音效:
首尾窗口搜索 → 候选指标报告 → 锁定/微调 → 导出单圈循环与三圈试听。

- 文档与指标说明: [`looptuner/README.md`](looptuner/README.md)
- 命令入口: `python3 -I bin/looptuner ...`(或仓库根目录 `python3 -m looptuner ...`)
- 本地样例: `python3 examples/generate_samples.py`
- 测试: `python3 -m unittest discover -s tests -v`

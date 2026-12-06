# gsb2
gsb2 任务工作仓库

## ChordLab：离线键盘和弦初标工具（本任务交付）

`chordlab/` 是纯 Python 标准库实现的离线工具：输入独奏键盘 16-bit PCM 单声道 WAV，
输出 12 根音 × 大三/小三 + 无和弦的候选区间、采样号区间表、最低有效音（转位低音）、
留量切样 WAV 与带可调参数/试听/逐帧排序的 HTML 报告；自带含三种转位低音、
错开起奏、和弦交接与剩单音的合成小样和 16 项自动复核。

```sh
python3 -m chordlab demo --out samples/demo_keyboard.wav   # 生成合成小样
python3 -m chordlab analyze samples/demo_keyboard.wav      # 分析并产出 output/demo/
python3 -m chordlab verify                                 # 一键复核（16/16）
python3 -m unittest discover -s tests -v                   # 单元/端到端测试
```

详见 [`chordlab/README.md`](chordlab/README.md)。`renderer/` 为仓库中另一个 Canvas 2D
基线任务的独立脚手架，与 ChordLab 无关。

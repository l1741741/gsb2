# gsb2
gsb2 任务工作仓库

## 48754 · 振荡器混叠离线试听台（Python）

位于 [`osc_bench/`](osc_bench/README.md)：纯标准库 Python，生成锯齿/可变脉宽方波的
普通波形与较少混叠（BLEP）两路单声道 PCM WAV，附三枚输入、频谱/折叠核对报告、
带绝对采样位置与频率刻度的 SVG 频谱图、30 项一致性测试。

```sh
cd osc_bench && bash run.sh
```

已有 `renderer/` 是此前的独立 Canvas 2D 场景基线（Node 测试），与本任务无关。

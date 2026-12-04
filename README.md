# gsb2

gsb2 任务工作仓库

## 子项目

- `renderer/` — 无依赖的 Canvas 2D 场景渲染基线（JavaScript）。
- `tplimiter/` — 本地真峰值检查与联动分组限幅工具（Python，仅标准库）。

## tplimiter

巡展播放器的多路素材叠声后，样点未满格仍可能因样间（重建波形）峰值而爆音。该工具读取 16/24 位整数 PCM WAV（44.1/48 kHz、1–8 声道），报告每路样点峰值与真峰值，并按联动分组施加同一增益限幅，输出后重新测量真峰值。

```sh
python3 run.py samples ./samples-out
python3 run.py analyze samples-out/intersample_only_48k_16bit.wav --group mono=0 --limit-db -6
python3 run.py limit samples-out/linked_groups_48k_16bit.wav limited.wav \
    --config examples/groups_8ch.json --limit-db -6 --report report.json
python3 -m unittest discover -s tplimiter/tests -t .
```

详见 [`tplimiter/README.md`](tplimiter/README.md)。

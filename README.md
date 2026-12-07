# gsb2
gsb2 任务工作仓库

## spacetime_slice.py — 时空切片长图工具

把 MP4 中沿一条切线看到的内容铺成横向长图：每列 = 切线在某时刻看到的内容，每行 = 切线上的取样点。只依赖 Python3 标准库 + 本机 ffmpeg/ffprobe，离线可用。

```bash
# 固定切线整图：切线 (10,0)-(10,479)，480 个取样点，列网格 t0=0、步长 0.04s、250 列
python3 spacetime_slice.py slice in.mp4 --line 10 0 10 479 \
    --samples 480 --t0 0.0 --dt 0.04 --cols 250 --mode nearest --out long.png

# 移动切线：给端点设关键时刻，之间线性插值（可换切线验证动作先后次序）
python3 spacetime_slice.py slice in.mp4 \
    --key 0.0=10,0,10,479 --key 2.0=200,0,200,479 \
    --samples 480 --t0 0.0 --dt 0.04 --cols 100 --mode interp --out long.png

# 小窗口：与整图同一列网格（同 --t0/--dt），对应列逐像素一致，映射表保留全局列号
python3 spacetime_slice.py window in.mp4 --line 10 0 10 479 \
    --samples 480 --t0 0.0 --dt 0.04 --win-t0 2.0 --win-t1 4.0 --out win.png

# 自检短片与自检（亮纹A 随帧横移，亮纹B 只露一帧；覆盖斜切、半帧、越界）
python3 spacetime_slice.py make-test-video test.mp4
python3 spacetime_slice.py selftest
```

每个输出 PNG 附带三个文件：

- `*.columns.csv` — 每列的真实时间、参与帧号（frame_lo/frame_hi）、插值比例、越界统计
- `*.pixels.csv` — 每列每行的时刻、原图坐标、插值比例、是否有效（可按列/行反查）
- `*.report.json` — 透明像素按「时间越界 / 图像越界」分别统计

约定：帧 k 显示时刻为 k/fps；`nearest` 取 round(t·fps)，`interp` 在相邻两帧间线性混合。视频时间之外、图像坐标之外一律透明（alpha=0），不在时间边缘重复末帧。切线取样点数固定，与切线方向无关。

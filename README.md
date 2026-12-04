# gsb2

gsb2 任务工作仓库。

## fieldcheck — 隔行场序离线取样检查工具（任务 47461）

`fieldcheck/` 是一个仅依赖 Python 标准库与本机 ffmpeg/ffprobe 的离线工具，
供修复师在数字化旧演出素材上先确认场序、再导出逐行检查片：

- 按时间区间取完整源帧，两种场序候选分别生成可追溯到源帧号/奇偶场的逐场预览与逐步对照页；
- 基于画面运动给出 TFF/BFF 推荐，静止、画面切换、候选差异过小单列；
- 支持同一文件多区间报告并定位意见不一致的区间，越界/空区间显式处理；
- 人工选定场序导出时长不变、每源帧两个先后时刻的逐行检查片并记录边界与实际帧数；
- `python3 -m fieldcheck make-sample` 可生成已知上下场顺序的运动方块/静止条带小样，
  `bash examples/demo.sh` 一键走通取样→核对→导出并自检。

详见 [`fieldcheck/README.md`](fieldcheck/README.md)。

```sh
bash examples/demo.sh        # 端到端演示（产物在 demo-work/）
python3 -m unittest discover -s tests
```

`renderer/` 为另一个独立的 Canvas 2D 场景基线任务，与 fieldcheck 无关。

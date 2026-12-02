# gsb2
gsb2 任务工作仓库

## 目录

- `avdelivery/` — 离线多音轨教学视频交付检查工具（Python 标准库 + 本机 ffmpeg）。
  读取片段清单，按输出语言与用途归并音轨，处理缺轨、起点偏移与切点长度尾差，
  汇总后经 ffprobe 读回验证声道语言与默认/可选轨。用法见
  [`avdelivery/README.md`](avdelivery/README.md)。
- `example/manifest.json` — `avdelivery` 的片段清单示例。
- `tests/` — `avdelivery` 的单元测试与端到端测试。
- `renderer/` — 独立 Canvas 2D 场景基线（另一任务）。

## avdelivery 快速验证

```sh
python3 -m unittest discover -s tests        # 单元测试（无需 ffmpeg）+ 集成测试
python3 -m avdelivery selftest --work-dir ./selftest-out
```

`selftest` 自行生成标识音样例，覆盖同语言不同顺序、切点、缺轨、起点偏移，
以及应被拒绝的歧义/缺失停止场景。

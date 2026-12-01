# gsb2
gsb2 任务工作仓库

## WaveCache：离线多级波形缓存工具（任务 45236）

纯 Python 标准库实现的 PCM WAV 多级 min/max 波形缓存 + 本地 Canvas 2D 查看器，
支持分块读取、跨级尖峰保留、任意区间/倍率查询、缓存失效识别与内存约束验证。

- 使用文档：[`wavecache/README.md`](wavecache/README.md)
- 一键验收：`python3 tests/verify_wavecache.py`
- 快速体验：

```sh
python3 -m wavecache.cli sample /tmp/demo.wav --kind demo --seconds 120
python3 -m wavecache.cli serve /tmp/demo.wav
# 浏览器打开 http://127.0.0.1:8765/
```

`renderer/` 为仓库既有的通用 Canvas 2D 场景基线，与 WaveCache 相互独立。

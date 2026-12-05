# gsb2
gsb2 任务工作仓库

## 任务 48326：PCM WAV 内部无损缓存工具（pcmcache）

在仓库根目录新增了一对纯 Python 标准库命令，用于把 16 位单/立体声
PCM WAV 编码为带块索引与逐块 CRC 的分块无损缓存 `.pcmc`，支持半开
采样区间直接解码、坏块定位与隔离：

- `python3 pcm_pack.py INPUT.wav OUT.pcmc [--block-frames N] [--json]`
- `python3 pcm_unpack.py CACHE.pcmc [OUT.wav] [--start S --end E] [--verify|--inspect] [--json]`
- `python3 selftest.py [工作目录]` —— 自生成含极值交替/恒定/缓变/短尾的
  素材，执行 130 项逐值比对、跨块读与单块损坏演练（当前全部通过）

设计、PCMC v1 二进制格式与实测压缩数据见 [`pcmcache/README.md`](pcmcache/README.md)；
实现位于 `pcmcache/` 包（`rice.py` 差分+Rice 编码、`wav.py` WAV 读写、
`container.py` PCMC 容器/CRC/随机访问、`api.py`/`cli.py` 接口与命令行）。

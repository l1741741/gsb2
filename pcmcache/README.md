# pcmcache —— PCM WAV 的分块无损内部缓存（PCMC v1）

面向声音剪辑场景的一对 Python 本地命令：把 16 位单声道/立体声 PCM WAV
编码成带块索引与逐块 CRC 的小体积无损缓存 `.pcmc`，支持按**半开采样区间**
直接解码、块级损坏定位与坏块隔离。纯 Python 标准库实现，无第三方依赖。

- 编码命令：仓库根目录 `pcm_pack.py`
- 解码/校验命令：仓库根目录 `pcm_unpack.py`
- 自生成素材 + 全量比对/损坏演练：仓库根目录 `selftest.py`
- 格式与算法实现：本目录（`rice.py` / `wav.py` / `container.py` / `api.py` / `cli.py`）

## 快速开始

```bash
# 1) 生成自包含短素材并跑完 130 项逐值/跨块/损坏检查（产物在给定目录）
python3 selftest.py ./selftest-out

# 2) 编码一个真实 WAV（默认块长 1024 帧；剪辑细粒度可用 128）
python3 pcm_pack.py clip.wav clip.pcmc --block-frames 128

# 3) 整段还原为 WAV（与源 PCM 逐采样相同）
python3 pcm_unpack.py clip.pcmc full.wav

# 4) 只导出半开区间 [1140, 1165)（帧号，每声道；含首不含尾）
python3 pcm_unpack.py clip.pcmc tail.wav --start 1140 --end 1165

# 5) 校验所有块并定位坏块（退出码 2 表示发现损坏）
python3 pcm_unpack.py clip.pcmc --verify
python3 pcm_unpack.py clip.pcmc --inspect          # 每块编码模式/体积明细
python3 pcm_unpack.py clip.pcmc --verify --json   # 机器可读报告
```

也可以直接 `./pcm_pack.py ...`（脚本带 shebang 与可执行位），或用
`python3 -m pcmcache pack|unpack ...`。

退出码约定：`0` 成功；`1` 用法/文件格式/IO 错误；`2` 校验发现坏块，
或区间导出命中坏块而无法完整导出。

## 需求对照

1. **格式与往返**：头部记录魔数、版本、声道数（1/2）、采样率、原始总
   采样帧数、块长、块数、索引偏移；音频按块存储，最后一块可以短
   （每块记录自带 `frame_count`）。往返后采样逐值相同——`selftest.py`
   同时比对采样数组与 WAV `data` 字节。
2. **压缩与回退**：每声道每块独立做「前值差分 + Zigzag + Rice/Golomb
   位编码」，Rice 参数 `k` 在 0..16 中按比特代价选取；若 Rice 段不比
   原始 int16 段小，该声道该块直接存 `raw`。实测块长 128 的演示素材：
   静音块 `#4` 为 19B vs 原始 256B（约 13.5×），四个纯平滑块合计
   191B vs 818B（0.233）；极值交替块自动落为 `raw`。立体声左右声道
   各自决策——演示中块 `#4` 为 `["rice","raw"]`（左静音压缩、右极值
   原样），一路复杂不影响另一路还原。
3. **半开区间随机读**：`--start/--end` 为按采样帧的半开区间；读取器经
   尾部索引 seek，只解码与区间相交的块（块间无编码依赖，Rice 种子在
   段内），不需要先解码区间之前的块。自测含 `[1140,1165)` 这种从块
   `#8` 尾部跨到短末块 `#9`（仅 25 帧）的范围，CLI 报告的首采样
   （帧 1140）、末采样（帧 1164）与触碰块 `[8,9]` 均与原素材对齐。
4. **损坏检查与隔离**：每条块记录含 CRC32（覆盖块号/范围/长度/载荷），
   索引表另有 CRC32。`--verify` 输出每个块的 OK/BAD、块号、原采样范围
   `[start, start+count)` 与原因。区间解码命中坏块时返回退出码 2、
   打印块号与范围、**不写出残缺 WAV**；同一坏缓存里落在后续好块的
   区间（如 `[1024,1177)`）仍可独立导出且逐值正确，坏块不影响前后块。
5. **自生成素材与比对**：`selftest.py` 用标准库 `wave` 生成 44.1kHz、
   1177 帧（= 9×128 + 25）的单声道与立体声素材，单声道依次包含
   极值交替 `[0,400)`、恒定静音 `[400,700)`、缓慢斜坡 `[700,1120)`、
   不足一块的恒定尾巴 `[1120,1177)`；立体声右声道为反相极值 + 恒定。
   共 130 项检查：整段逐值/字节比对、8 个跨块与边界区间的库读 + CLI
   导出 + 报告首末值比对、翻转单块字节后的 verify 定位、命中拒绝与
   前后好块局部读取，另有默认块长冒烟与非法参数退出码。

## PCMC v1 二进制格式（小端）

```
头部 40 字节 (struct <4sBBHIIQIIQ>):
  4s   magic        = b"PCMC"
  B    version      = 1
  B    channels     = 1 | 2
  H    reserved     = 0
  I    sample_rate
  I    block_frames        每块标称帧数
  Q    total_frames        原始总采样帧（每声道）
  I    block_count         = ceil(total_frames / block_frames)
  I    flags        = 0
  Q    index_offset        索引表起始偏移

块记录（从头部之后顺序排列，偏移记入索引）:
  u32  body_len
  body:
    u32  block_index
    u32  start_frame                 原素材起始帧（半开左端）
    u32  frame_count                  本块帧数（末块可短）
    u32  payload_len
    payload:
      每声道重复: u8 mode(0=raw,1=rice) | u32 seg_len | seg_bytes
      raw 段: 2*frame_count 字节小端 int16
      rice 段: u8 k | i16 种子(LE) | Rice 位流(MSB 打包)
    u32  crc32                        对 body 中 block_index..payload 末尾求 CRC32

索引表（block_count × 24 字节，struct <QIIII>）:
  Q record_offset | I record_len(整条记录含长度前缀) |
  I start_frame    | I frame_count | I payload_crc32
索引表后追加 u32 索引表 CRC32。
```

块自描述 + 索引目录的组合使得：顺序校验可逐块进行；随机区间可直接
定位相交块；单块比特损坏只会让该块 CRC 失败。

## 作为库使用

```python
from pcmcache import encode_wav, decode_cache, verify_cache, CacheReader, BlockCorrupt

stats = encode_wav("clip.wav", "clip.pcmc", block_frames=128)
print(stats.ratio, stats.mode_counts())

rep = decode_cache("clip.pcmc", "range.wav", start=1140, end=1165)
print(rep.first, rep.last, [b["index"] for b in rep.blocks])

report = verify_cache("clip.pcmc")
for b in report.blocks:
    if not b.ok:
        print("坏块", b.index, b.start, b.start + b.count, b.reason)

try:
    with CacheReader("clip.pcmc") as r:
        result = r.decode_range(650, 700)
except BlockCorrupt as e:
    print(e.index, e.start, e.count, e.reason)
```

## 参数与取舍

- `--block-frames` 是压缩/寻址粒度与开销的折中：块越小，区间读取
  只需触碰更少采样、内容变化时编码决策越贴近局部（演示与自测用 128）；
  块越大，记录/索引开销越小、预测上下文越长，但一次损坏的定位范围
  也越大。默认 1024 帧（44.1kHz 下约 23ms）。
- 编码是**无损**的：Rice 只对差分做可逆变长编码，且每声道块都有
  RAW 兜底；任何还原路径都不做截断/钳位以外的修改（解码时若码流
  还原出 int16 范围外的值会按损坏处理）。
- 当前只支持 16 位 PCM WAV（含 WAVE_FORMAT_EXTENSIBLE 中的 PCM
  子格式）、单/立体声；8/24/32 位与多声道不在本次范围内。

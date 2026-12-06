# dither16 — 24 位 WAV → 16 位试听版：离线转换与量化误差比对命令

音效入库时把一批 **24 位 PCM WAV** 出成 **16 位试听版**的小工具。支持：

- 普通四舍五入、三角分布抖动（TPDF）、带一阶误差反馈的抖动（EFB），
  另附「直接截位」基线用于复现衰减尾音的阶梯；
- 指定种子可重现；左右声道使用独立随机序列；**任意块长输出逐样本一致**，
  误差反馈跨块连续、不串声道；
- 按 16 位范围处理正负满幅，逐声道记录饱和（削顶）采样数；
  可用同一输入、同一种子、不同前置增益出两版对照；
- 对每版输出给出**实际量化误差**的峰值、RMS、分频段能量、左右误差相关性，
  报告 JSON/文本与 WAV 按同一原始采样窗回查；可另存带增益说明的误差校听 WAV；
- `make-fixture` 生成「近 LSB 衰减正弦 + 静音 + 仅右声道近满幅」三段式样片，
  `verify` 自动核对跨块一致性、左右相关性与削顶计数（78 项检查）。

**纯 Python 标准库，无第三方依赖，离线运行。** 已在 Python 3.14（macOS）验证；
代码使用 `from __future__ import annotations`，Python 3.9+ 均可运行。

## 30 秒上手

```bash
# 在仓库根目录
python3 dither_wav.py make-fixture -o samples/fixture_24bit_stereo_48k.wav

# 四种处理各出一版（trunc 是题述“直接舍位”的阶梯基线），并保存误差校听 WAV
python3 dither_wav.py convert samples/fixture_24bit_stereo_48k.wav \
    -o samples/out_0db \
    --modes trunc,round,tpdf,efb --seed 20261207 --save-error

# 一键自检：跨块一致 / 种子重现 / 左右独立 / 相关性 / 削顶 / CLI 冒烟
python3 dither_wav.py verify
```

仓库内已附带按上述命令生成的样片与报告：

- `samples/fixture_24bit_stereo_48k.wav`（1.3 MB，4.6 s 三段式样片）
  与 `samples/fixture_24bit_stereo_48k.wav.sections.json`（精确段表）；
- `samples/out_0db/`：0 dB 四模式输出 WAV、4 个误差校听 WAV、
  `report_*.json` / `report_*.txt`；
- `samples/out_plus6db/`：同输入同种子、前置增益 +6 dB 的对照版。

也可以直接跑 `./run_demo.sh` 重新生成这一套样片。

## 命令一览

```
python3 dither_wav.py make-fixture [-o OUT.wav] [--rate 48000|44100|96000]
python3 dither_wav.py convert INPUT [INPUT ...] -o OUTDIR [选项]
python3 dither_wav.py verify [--workdir DIR] [--fixture EXISTING.wav]
```

`convert` 主要选项：

| 选项 | 默认 | 说明 |
|---|---|---|
| `--modes` | `round,tpdf,efb` | 逗号分隔，可选 `trunc,round,tpdf,efb` |
| `--seed` | `20261207` | 抖动种子，整数或 `0x` 十六进制；只影响 tpdf/efb |
| `--gain-db` | `0` | 转换前前置增益（dB）。同输入同种子改此值即两版对照 |
| `--block-size` | `4096` | 分块帧数；取 1、7、4095 等任意值输出都应逐样本相同 |
| `--window` | 整段 | 统计/误差窗 `起:止`：裸数字=帧号，可加 `s`/`ms`，如 `0:96000`、`2.0s:2.6s` |
| `--fft-size` | 自适应（≤4096） | 频段能量 FFT 帧长，须为 2 的幂 |
| `--save-error` | 关 | 另存统计窗内的实际误差信号为 16 位 WAV 供校听 |
| `--error-gain-db` | `auto` | 误差校听增益 dB（如 `72`）；`auto` 把误差峰值放到约 −1 dBFS（上限 +90 dB） |

输出文件命名自带模式、种子（抖动模式）、增益标签与窗口标签，例如：

```
fixture.round.gp0.00db.wav                         # 16 位成品
fixture.tpdf.s20261207.gp0.00db.wav                # 带种子
fixture.round.gp6.00db.wav                         # +6 dB 对照版
fixture.tpdf.w96000-124800.error.gp60.00db.wav     # 窗内误差校听 WAV（+60 dB）
report_fixture.gp0.00db.json / .txt                # 同参数报告（增益标签防覆盖）
```

## 算法与口径（可复核）

24 位码 `x24 ∈ [-2^23, 2^23-1]`，16 位码 `y ∈ [-2^15, 2^15-1]`。
统一在 **16 位码域**运算，1 个 LSB = 码域 1.0：

```
t = (x24 / 256) * 10^(gain_db/20)      # 2^23 / 2^15 = 256
```

- **trunc 直接截位**：`q = floor(t)`，等价于 24 位补码算术右移 8 位、丢弃低 8 位。
  衰减尾音幅度只有几个 16 位 LSB 时，输出变成一级级台阶，误差含约 −0.5 LSB
  的系统偏置与信号相关谐波——即题述阶梯听感的来源。
- **round 普通四舍五入**：`q = round_half_away(t)`（恰好 0.5 时远离零）。
- **tpdf 三角分布抖动**：每样本取两个独立均匀数 `u0,u1 ∈ [0,1)`，
  `d = u0 + u1 - 1 ∈ [-1,1]`（峰峰值 2 LSB 的 TPDF），`q = round(t + d)`。
- **efb 一阶误差反馈 + TPDF**：每声道维护跨块状态 `fb`：
  `z = t + fb + d`，`q = round(z)`，写出 `y = clamp_s16(q)`，
  反馈更新 `fb = z - q`（量化残差，恒在 ±0.5 LSB 内）。
  无削顶时实际误差 `y - t = fb_prev + d - fb_new`，残差被一阶高通整形，
  低频误差下降、高频抬升。削顶钳位误差不并入反馈，避免大增益下积分风积。
- **饱和处理**：`y = clamp(q, -32768, 32767)`；`q` 越界即记一次该声道饱和。
  报告里 `clipped_samples` 是**全片**计数（要求 3 的口径），
  `clipped_in_window` 是统计窗内计数；两者都在 JSON 每声道条目里。

**可重现 / 分块无关**：抖动值不是从某个顺序 RNG 流里按块消费，而是
`splitmix64(seed ⊕ channel ⊕ 全局帧号 ⊕ lane)` 的纯函数，
每个样本两个 lane。因此：

1. 同一种子任意次运行、任意 `--block-size`，输出 WAV 逐样本相同（`verify`
   对四种模式用块长 1/2/7/64/4095 与 4096 比对）；
2. 左（channel=0）右（channel=1）由不同键派生独立序列，`verify` 实测
   原始抖动序列相关 ≈ 0；
3. EFB 状态是 `Quantizer` 内每声道一份的对象，块循环只负责喂样本，
   状态自然跨块连续；立体声两条状态互不接触（单测
   `test_efb_channels_do_not_cross` 用「左声道大信号 vs 双零」两个量化器
   对照右声道输出来证明）。

## 报告怎么读

每版每声道给出：

- `peak_code` / `peak_dbfs`：实际误差 `e = y - t` 的峰值，码域 LSB 与
  相对 16 位满幅 `2^15` 的 dBFS（`20·log10(|e|/32768)`）；
- `rms_code` / `rms_dbfs` / `rms_db_vs_1lsb`：误差均方根（LSB）与两种 dB；
  `rms_code` 就是「以 16 位 LSB 为单位的底噪大小」，直接横向比较模式；
- `bands[]`：7 个固定频段（0–100 / 100–500 / 500–1k / 1k–4k / 4k–8k /
  8k–16k / 16k–Nyquist Hz）的 RMS、dBFS、能量占比；用 Hann 窗 Welch
  周期图（FFT ≤4096、非重叠、PSD 归一化）计算。频段能量之和与时域 RMS
  互相吻合（样片 TPDF 各带平方和开根 = 0.4995 LSB = 时域 RMS）；
- `error_correlation`：立体声两声道误差的 Pearson 相关（按统计窗配对）。

报告头部记录 `analysis_window` 的帧号与秒数；成品 WAV 始终是**全长度、
同采样率、同声道次序、同样本数**，可在 DAW 里按同一时间/帧窗回查；
误差校听 WAV 只含该窗样本，文件名带 `w起-止`，报告 JSON 记录其帧范围、
校听增益（dB 与线性倍数）、是否 auto、校听文件自身削顶数。

### 随仓库样片的实测参考值（seed=20261207，48 kHz，全片窗）

| 模式 | 声道 | 全片削顶 | 峰值 LSB | RMS LSB | RMS dBFS | L/R 误差相关 |
|---|---|---:|---:|---:|---:|---:|
| trunc | L | 0 | 0.996 | 0.377 | −98.79 | 0.495 |
| trunc | R | 0 | 0.996 | 0.536 | −95.73 | 0.495 |
| round | L | 0 | 0.500 | 0.197 | −104.43 | 0.728 |
| round | R | 100 | 0.996 | 0.270 | −101.67 | 0.728 |
| tpdf | L/R | 0 / 163 | 1.49 / 1.48 | **0.4995 / 0.5001** | −96.34 | **0.003** |
| efb | L/R | 0 / 166 | 1.88 / 1.95 | 0.577 | −95.08 | ≈0 |

读法要点：

- `round` 的误差最小但**与信号相关**：衰减尾上是阶梯失真，左右误差高度相关
  （在 tail 窗内 L=R 输入，相关系数精确为 1）；
- `tpdf` 把误差变成与信号无关的噪声，总 RMS 稳定在理论值 **0.5 LSB**
  （TPDF 峰峰 2 LSB 时总误差方差 1/4），代价是底噪 RMS 比 round 尾音段高
  约 3–8 dB，且能量铺到高频——这就是「开抖动后底噪增加了多少」的答案；
- `efb` 总 RMS 略高（≈0.577 LSB），但低频带能量明显更低、能量集中到
  8 kHz 以上（16–24 kHz 占约 47%），即把可闻频段的噪声推到高频；
- 右声道满幅段在 0 dB 下每个 50 Hz 周期的正峰恰好取到 24 位正满幅码
  8388607（映射 t=32767.996 → round 得 32768 → 钳到 32767），
  所以 round 右声道削顶恰为 **100**（2.0 s × 50 Hz）。

### 增益对照（同一份输入、同一种子）

```bash
python3 dither_wav.py convert samples/fixture_24bit_stereo_48k.wav \
    -o samples/out_0db  --modes round,tpdf,efb --seed 20261207
python3 dither_wav.py convert samples/fixture_24bit_stereo_48k.wav \
    -o samples/out_plus6db --modes round,tpdf,efb --seed 20261207 --gain-db 6
```

+6 dB（×2）时右声道满幅段大面积越界：round/tpdf 右削顶 63800/96000 帧，
误差 RMS 升到约 12642 LSB（−8.27 dBFS）；左声道只有 ≤8 LSB 的衰减尾，
即使 +12 dB 仍无削顶。两个输出目录里的报告可直接对照 `clipped_samples`
与各档 RMS/频段能量。

## 用样片手工核对三件事

样片三段（48 kHz，帧范围见 `.sections.json`）：

| 段 | 帧范围 | 时间 | 内容 | 核对目标 |
|---|---|---|---|---|
| tail | `0–96000` | 0.00–2.00 s | 440 Hz 衰减正弦，L=R，振幅 8→0.4 个 16 位 LSB | 跨块一致；round 左右误差相关=1，tpdf/efb≈0；听阶梯 vs 抖动 |
| silence | `96000–124800` | 2.00–2.60 s | 双声道精确静音 | round/trunc 输出全零；tpdf 底噪 RMS≈0.5 LSB、峰值≤1 LSB |
| right_full | `124800–220800` | 2.60–4.60 s | 仅 R 声道 50 Hz 近满幅 | 左削顶恒 0、右削顶 >0；加增益后计数单调增加 |

```bash
# 1) 跨块：同一输入分别用不同块长转换，文件应逐样本一致（verify 已自动做）
for bs in 1 7 4096; do
  python3 dither_wav.py convert samples/fixture_24bit_stereo_48k.wav \
    -o /tmp/blk$bs --modes tpdf,efb --seed 20261207 --block-size $bs
done
# 逐样本比对（或直接 python3 dither_wav.py verify）

# 2) 左右误差相关性：只统计 tail 窗
python3 dither_wav.py convert samples/fixture_24bit_stereo_48k.wav \
  -o /tmp/tail --modes round,tpdf,efb --seed 20261207 --window 0:96000
# 看报告里的 error_correlation：round≈1.0000，tpdf≈0.004，efb≈0.000

# 3) 削顶计数：全片报告每声道 clipped_samples；再跑 --gain-db 12 对照
```

## 误差信号校听

`--save-error` 会把统计窗内的实际误差 `e = y - t` 乘上校听增益后写成
16 位 WAV（单/立体声与采样率同输入）。默认 `--error-gain-db auto`
按该版误差峰值自动定增益（峰值到约 −1 dBFS，上限 +90 dB），
增益数值写在终端摘要、`report_*.txt` 与 `report_*.json` 的
`versions[].error_audition.gain_db` 中，文件名也带增益标签。

想固定校听音量就用 `--error-gain-db 72`（×1000）。建议在 DAW 里把误差
WAV 与原始样片同一时间窗对比试听；误差本身极微小（通常 ±0.5–2 LSB，
即 −96 dBFS 以下），必须靠报告给出的增益才能听到。若校听 WAV 的
`audition_clipped_samples` 非零，说明该增益下误差文件自身又被钳位，
可降低 `--error-gain-db`。

## 批量处理一组样片

```bash
mkdir -p out
for f in /path/to/24bit_wavs/*.wav; do
  python3 dither_wav.py convert "$f" -o out \
    --modes round,tpdf,efb --seed 20261207 --save-error
done
```

每个输入生成各自的 `report_<文件名>.<增益标签>.json/.txt`；`convert`
也支持一次传多个输入：`python3 dither_wav.py convert a.wav b.wav -o out`。
工具只接受 PCM（WAVE_FORMAT_PCM 或 PCM 子类型的 EXTENSIBLE）24 位 WAV；
浮点/压缩格式请先在 DAW 里导出为 24 位 PCM。

## 自测

```bash
python3 dither_wav.py verify                       # 78 项端到端性质检查
python3 -m unittest discover -s tests -v            # 9 个单元测试
```

`verify` 会在临时目录重新生成样片（也可用 `--fixture samples/...wav`
复用），覆盖：格式与段表、四模式 × 五种块长的逐样本一致、种子重现与
换种子差异、左右序列独立与相关、tail/silence/right_full 三窗的统计
断言、0/+6/+12 dB 削顶单调性与 EFB 无风积、误差 WAV 窗长/增益，以及
子进程跑通 `make-fixture`/`convert` 的 CLI 冒烟。

## 代码结构

```
dither_wav.py            # 根目录启动脚本（python3 dither_wav.py ...）
dither16/
  wavio.py               # 极简 RIFF/WAV 解析 + 24 位解码 / 16·24 位写入
  dither.py              # splitmix64 确定性抖动流、舍入、TPDF、Quantizer(EFB)、窗口解析
  analysis.py            # 在线峰值/RMS/相关累积器 + 纯 Python radix-2 FFT + Welch 频段能量
  pipeline.py            # 流式转换+统计单遍流水线、误差校听 WAV 渲染与增益解析
  fixture.py             # 三段式样片生成与段表 sidecar
  report.py              # JSON 报告与中文文本摘要
  cli.py                 # argparse 子命令
  selftest.py            # verify 的 78 项检查
tests/test_dither16.py   # unittest
run_demo.sh              # 重新生成 samples/ 全套演示产物
```

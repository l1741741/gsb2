# midi_quant：带摇摆网格的本地 MIDI 整拍工具

把键盘手的 MIDI 小样对齐到鼓组拍子网格的纯 Python（仅标准库）命令行工具。
支持读 0 型 / 1 型 MIDI、拍速变化、成对分格摇摆、按轨/声道选择、保留区间、
吸附距离与校正强度、音长策略、最短长度、同音高重叠诊断与踏板关系报告。

## 为什么不用第三方库

运行环境离线且 Python 受 PEP 668 管理，装不了 `mido`。本工具只用标准库实现
MIDI 字节读写，因此对文件头、running status、同刻度事件次序和轨道结束点
（End of Track）这些有效性细节有完全控制，且 `python -I` 隔离模式下可直接运行。

## 目录

```
midi_quant/
  midi_io.py    0/1 型 MIDI 读写（VLQ、running status、meta、SysEx）
  grid.py       摇摆网格、最近落点与等距规则、拍速/拍号映射
  quantize.py   音符配对、吸附、时长策略、最短长度、重叠与踏板诊断
  report.py     前后对照 CSV
  sample.py     脚本生成的小样（含全部边界情形）
  cli.py        quantize / dump / make-sample 三个子命令
tests/          unittest，44 个用例
examples/       make-sample 生成的 0 型与 1 型小样
```

## 快速开始

```sh
# 生成小样（1 型三轨 + 合并的 0 型单轨）
python3 -m midi_quant make-sample --outdir examples

# 整拍：只处理轨 1 声道 1，半拍网格、0.62 摇摆、八成校正
python3 -m midi_quant quantize examples/sample_type1.mid out.mid out.csv \
    --tracks 1 --channels 1 \
    --subdivisions 2 --swing 0.62 \
    --strength 0.8 --max-distance 0.25beat --min-length 0.15beat

# 事件报告核对（绝对 tick / 拍 / 秒）
python3 -m midi_quant dump out.mid
```

隔离模式（`-I`）不把当前目录加入导入路径，仓库根目录下这样跑：

```sh
python3 -I -m unittest discover -s tests -t .
python3 -m midi_quant --help          # 普通模式，cwd 在 sys.path
```

## 网格与摇摆

- `--subdivisions N`：每拍分格数，必须是 ≥2 的偶数（成对分格）。
- `--swing RATIO`：开区间 (0,1)。每对分格的锚点（整数拍）不动，
  奇数格按比例偏移；`0.5` 等分，`>0.5` 向后拖出摇摆感。
  例如 PPQ=480、`--swing 0.62` 时反拍落在 tick 298（=480×0.62）。
- 吸附目标全部落在整数 tick，锚点与奇数格之间线性插值。

### 等距离落点规则

音头恰好位于两个网格点正中间时，必须显式给出裁决：

- `--tie earlier`（默认）：取时间靠前的落点；
- `--tie later`：取靠后的落点。

CSV 的 `is_equidistant` 列标记是否触发等距，`tie_resolution` 记录裁决方向。

## 量化控制

| 参数 | 含义 |
| --- | --- |
| `--tracks` | 参与处理的轨道号，0 起，逗号分隔；缺省全部 |
| `--channels` | 参与处理的声道号，1..16 人类编号；缺省全部 |
| `--strength` | 校正程度 0..1，1 完全吸附，0 不动；移动量 = 原始偏差 × strength |
| `--max-distance` | 允许吸附的最大距离，写 tick（`120`）或拍（`0.25beat`）；超出则不移动并在 CSV 标记 |
| `--keep-range 起:止` | 保留区间，端点可写 tick 或 beat（如 `2beat:4beat`）；区间内音头不移动 |
| `--off-mode` | `keep_length`（默认，按住时长不变，音尾随音头平移）或 `quantize_off`（音尾独立吸附） |
| `--min-length` | 最短音长；不足时只延长音尾，不动音头。仅对参与处理的音生效 |

时间参数同时接受整数 tick（MIDI 原生刻度）和 `Nbeat`（× PPQ 换算）。

## CSV 报告列

每行一个音符，`note_id`（N0、N1…）在输出 MIDI 与 CSV 间可逐个配对。
计时列同时给出三套可互相复算的坐标：

- `*_tick`：MIDI 刻度（整数，权威值）；
- `*_beat`：浮点拍，四分音符 = 1，等于 tick / PPQ；
- `*_seconds`：按拍速事件分段线性换算的秒数，拍速变化处正确分段。

诊断列：

- `overlap_before` / `overlap_after`：同声道同音高在修正前/后的相叠对象
  （半开区间，首尾相接不算叠）；
- `min_length_extended`：是否因最短长度延长了音尾；
- `pedal_cc64_release_tick` 与 `pedal_relation_before/after`：
  音符区间与最近制音踏板（CC64 值 <64）松开时刻的关系，取值
  `release-before-on` / `crosses-release` / `release-after-off`。
  只对真正相关的音符（松开点落在旧音区间内，或在音头前一拍内）出报告。

## 保留不动的内容

- 踏板 CC64、渐强 CC11、音量 CC7 及其它所有 CC、program、pitch-bend；
- 全部 meta：set_tempo、time_signature、track_name 等，**拍速事件与 PPQ 原样保留**；
- SysEx；
- 未选中的轨与声道（例如鼓轨）的所有音符；
- 保留区间内的音头。

输出仍使用原文件的 PPQ 与拍速事件，只移动被选中音符的 on/off。

## 文件有效性保证

- 文件头 `MThd` 保持原 format（0/1）与 division；
- 每条轨道恰好一个 End of Track，且所有轨的 EOT 对齐全文件最大刻度，
  避免短轨提前结束；
- 同刻度事件按规范次序：note-off → note-on → 其它通道消息 → SysEx → meta → EOT，
  同类别保留原始相对次序（稳定排序）；
- delta-time 写为合法 VLQ，全轨 tick 单调；
- 写回使用完整状态字节（不依赖 running status），读取同时支持 running status；
- SMPTE 分时与 2 型文件明确报错，不静默处理。

## 小样覆盖的情形

`make-sample` 生成的键盘轨包含：半拍摇摆目标与故意没弹齐的音头、
同声道同音高重叠、过短音、跨越踏板松开时刻的长音、CC64 踏板与 CC11 渐强、
一个精确的等距离落点测试音；指挥轨含 120→96 BPM 两种速度；
另有默认不选中的鼓轨。0 型版本由 1 型合并得到，用于验证两种格式。

## 测试

```sh
python3 -I -m unittest discover -s tests -t .
```

44 个用例覆盖：VLQ 往返、running status 解析、0/1 型往返、EOT 对齐、
同刻度次序、SMPTE/格式拒绝、摇摆网格与等距裁决、拍速分段秒数、
FIFO 音符配对、选区/保留区间/强度/距离约束、两种音尾模式、最短长度、
修正前后重叠诊断、踏板关系变化、CSV 表头与逐音配对，以及 CLI 全链路。

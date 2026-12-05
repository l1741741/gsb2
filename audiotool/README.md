# audiotool — 本地 WAV 立体声单声道兼容性校听与宽度渲染工具

纯 Python 标准库实现，无第三方依赖、无网络访问。面向“立体声在单只扬声器上
听不清间奏”的排查：定位折叠为单声道时丢掉声音的位置，按采样范围调节宽度，
并导出处理前/处理后/单声道三类音频与校听报告。

## 运行环境

- Python 3.10+（开发与测试于 3.14），仅用标准库
- 输入：立体声 PCM WAV（8/16/24/32-bit）或 IEEE float WAV（32/64-bit）
- 浏览器仅用于打开生成的自包含 HTML 校听页（Canvas 2D，无外链）

## 命令

```sh
# 1. 生成自带测试 WAV（中置/仅左/非整窗反相/双路静音四段）
python3 -m audiotool fixture --out build/fx

# 2. 只分析：逐窗相关度、折叠能量、静音/反相标注
python3 -m audiotool input.wav analyze --out build/audit \
  --window 2048 --hop 1024 --silence-dbfs -60

# 3. 渲染：按段调宽度 + 同值增益，导出三类音频与报告
python3 -m audiotool render input.wav --edits edits.json --out build/render \
  --gain-db -1.5 --listen16

# bundle 是 render 的语义别名，一次出齐全部产物
python3 -m audiotool bundle input.wav --edits edits.json --out build/bundle
```

时间参数统一支持样本数（`8000`）、秒（`0.25s`）和毫秒（`20ms`）。

### edits.json 格式

```json
{
  "segments": [
    {"start": 5000, "end": 8000, "width": 0.0,
     "fade_in": "5ms", "fade_out": "5ms"}
  ]
}
```

- `width`：`1.0` 原样，`0.0` 收窄为双路单声道，`0~1` 收窄，`>1` 展宽
- `fade_in/fade_out`：段开始/结束处的过渡长度（样本或时间字符串）
- 段不允许重叠；过渡总长不能超过段长，否则直接报错

## 信号模型

中/边分解 `m=(L+R)/2, s=(L-R)/2`，宽度调节只缩放边信号：

```
L' = m + w·s,  R' = m - w·s
```

由此得到三个保证：

1. **中央信号幅度不变**：`L==R` 时 `s=0`，任何宽度下输出与输入相同。
2. **单侧声源不跳变**：淡入淡出对 `w` 逐样本插值，声像连续移动，段边界
   无突变；段外恒为原宽度 1.0。
3. **折叠信号与宽度无关**：`L'+R' = 2m = L+R`。宽度只能改变立体声里的
   宽度，无法找回折叠时已经抵消掉的内容——这类范围在报告中标为
   `fold_collapsed_unfixable_by_width`，需重混/补中置而不是调宽度。

## 分析与标注

每个分析窗输出：RMS（dBFS）、L/R 皮尔逊相关系数、边能量占比、折叠 RMS、
折叠能量损失（dB），以及四个布尔标记：

| 标记 | 含义 |
| --- | --- |
| `silent` | 合计 RMS 低于静音阈值（默认 -60 dBFS）。静音窗相关系数记 0，**不会**报成反相 |
| `near_inverse` | 非静音且相关 ≤ -0.8、边能量占比 ≥ 0.9 |
| `fold_collapsed` | 非静音但折叠 RMS 低于静音阈值：单声道里已听不到，宽度不可修复 |
| `one_sided` | 仅一侧有能量（左右 RMS 差 >20 dB） |

连续命中的窗会合并为样本范围写进报告。

## 增益与削波

- 增益对左右声道使用**同一数值**，不改变声像与宽度；报告写明 dB、线性值、
  处理前后峰值与实际削波样本数。
- 整数 PCM 写出前若峰值 >1.0：默认拒绝（退出码 3）并提示可用的补偿增益；
  可改用 `--output-depth float32`、负增益或显式 `--allow-clip`。
- `--dry-run` 只评估峰值与余量，不写文件。
- 输出采样率、样本数与输入完全一致；位深默认保持源格式。

## 产物

```
build/render/
├── before_stereo.wav        # 处理前立体声
├── after_stereo.wav         # 处理后立体声（含增益）
├── folded_mono.wav          # 单声道折叠 m=(L+R)/2
├── report.txt / .json / .html   # 文本/机器/Canvas 2D 校听页（自包含，无外链）
└── excerpts/                # 反相/折叠丢失范围的试听短段
    ├── collapsed_00008192_00029696_before.wav
    ├── collapsed_00008192_00029696_after.wav
    ├── collapsed_00008192_00029696_mono.wav
    └── manifest_*.json       # 文件名与清单均保留原片采样号
```

短段文件名中的两个数字就是原片起止样本号；manifest 同时记录对应时间。
`--listen16` 会在主输出非 16-bit PCM 时额外生成浏览器兼容性最好的
16-bit 校听副本。

## 自带测试 WAV

`fixture` 生成 48 kHz / 30499 样本的四段文件，各段长度刻意不整除 2048
分析窗（5000 / 3000 / 19999 / 2500）：

1. `center`：中置正弦，L==R，折叠零损失
2. `left_only`：仅左声道
3. `inverse`：R==-L 的全反相段，非整窗长度，折叠能量精确为 0
4. `silence`：两路精确静音（验证静音不被误报为反相）

侧车 `fixture_stereo.meta.json` 记录每段边界、首末样本与离散精确折叠能量。

## 测试

```sh
python3 -m unittest discover -s tests -t .
```

28 个用例覆盖：首末样本往返、分段折叠能量、静音/反相判别、宽度三保证、
淡入淡出连续性、段重叠/非法过渡拒绝、增益同值、削波守卫、WAV 多格式
往返与 CLI 端到端工作流。

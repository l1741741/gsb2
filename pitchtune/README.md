# pitchtune — 离线单声道局部校听工具

针对独唱/单音乐器长音**中心音准偏低**的试听参考工具。按人工标注的音符区间
做局部修正，**保留起始辅音、起音滑入和自然颤音**，区间外信号原样保留。

纯 Python + numpy 实现（scipy 可选，仅提升重采样质量），全部离线运行，
不依赖任何网络服务。

## 安装

```bash
python -m venv .venv
source .venv/bin/activate
pip install numpy            # 必需
pip install scipy            # 可选，缺失时自动回退到 numpy 线性插值
```

## 快速开始

```bash
# 1. 生成自带的合成测试信号（噪声辅音 + 颤音长音 + 纯噪声对照段）
python -m pitchtune synth --out-wav demo.wav --out-labels labels.csv

# 2. 生成局部修正试听
python -m pitchtune correct demo.wav labels.csv \
    --out-wav demo_fixed.wav \
    --pitch-csv pitch.csv \
    --report-json report.json \
    --f-min 80 --f-max 600 \
    --strength 1.0 --max-shift-cents 50
```

## 标注文件格式

带表头的 CSV（`#` 起始为注释），区间为**半开 `[start, end)`**，按采样号：

```csv
start,end,f0,name
24000,72000,220.0,长音A
96000,120000,196.0,
```

- `start,end`：采样号
- `f0`：该段目标基频（Hz）
- `name`：可选，仅用于报告
- 两段重叠时直接报错，并指出具体两段与重叠采样范围；端点相接不算重叠

## 命令参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--strength` | 1.0 | 修正比例 0~1。0 完全不改，1 完全拉向目标频率 |
| `--max-shift-cents` | 50 | 单帧最大位移（cents），超出硬截断 |
| `--onset-ms` | 60 | 起始滑入保护时长，修正权重 0→1 线性渐入 |
| `--f-min / --f-max` | 60 / 1200 | 基频搜索范围（Hz），范围外不判定为可修正 |
| `--clarity` | 0.6 | MPM 清晰度门限，低于此值判为无可靠音高 |
| `--silence-db` | -55 | 无声门限（dBFS） |
| `--frame-ms / --hop-ms` | 40 / 10 | 分析帧长与帧移 |

## 输出说明

### 修正 WAV

与输入**样本数严格相同**的 16-bit 单声道 PCM。标注区间外逐点不变；
段边界做交叉淡化，可直接回听接缝与清浊转换处。

### 逐时基频 CSV（`--pitch-csv`）

每 10ms 一帧，四态明确区分：

| state | 含义 |
|---|---|
| `silence` | 无声（RMS 低于门限） |
| `unvoiced` | 有声但无可靠音高（清晰度不足或频率越界），**不修正** |
| `voiced` | 可修正帧 |
| `excluded` | 标注区间之外，不分析 |

关键字段：`f0_hz`（检测基频）、`clarity`（[0,1] 置信度）、
`slow_f0_hz`（滤除颤音后的慢变中心）、`applied_shift_cents`（实际修正量）、
`correction_weight`（修正权重，0 即该帧未参与修正）、
`corrected_f0_hz`（修正后参考基频，与 f0/shift 自洽）、
`octave_fixed`（该帧是否触发八度保护）。

### 段报告 JSON（`--report-json`）

每段给出修正前/后**中心频率**（慢变轮廓中位数，不受颤音摆动影响）、
中心偏差 cents、实际最大改变量及其采样位置、浊音帧比例，以及三类
未参与修正的采样数（起始滑入 / 无声与无可靠音高 / 边缘淡化）。
报告数字可与逐时 CSV 逐帧核对。

## 工作原理

1. **基频检测**：McLeod Pitch Method（NSDF + 抛物线插值），
   自带 [0,1] 清晰度置信度；选峰优先低基频，天然抑制高八度误判。
2. **倍频保护**：时间中值滤波 + 两级八度纠正。以段内全局中值锚定，
   短簇（2~3 帧）的 2 倍/1/2 频误判会被压回；非八度关系的远偏离帧
   降级为 `unvoiced`，不参与修正。单次倍频误判不会把长音推高一个八度。
3. **修正曲线**：对逐时 f0 做中值+移动平均得到慢变轮廓，
   修正量只从慢变轮廓推导，因此 `f0 - 慢变轮廓` 的快速颤动（自然颤音）
   原样保留；修正量经 `strength` 缩放、`max-shift-cents` 截断，
   起始 `onset-ms` 内权重线性渐入以保留滑入。
4. **变调合成**：固定 hop 的 Hann 窗叠加（COLA），分析指针按局部比率
   累积推进，时长严格不变；权重为 0 的位置与原信号交叉淡化，
   无声/滑入起点/段边缘不产生改动。

## 未参与修正的信号（可在 CSV 按 `correction_weight=0` 核对）

- 所有标注区间之外的样本（逐点原样）
- 每段起始 `onset-ms` 滑入区（权重从 0 渐入）
- `silence` 与 `unvoiced` 帧覆盖的样本
- 段两端边缘淡化区

## 验证

```bash
python pitchtune/tests/verify_e2e.py
```

29 项端到端检查，覆盖：三态分类、频率范围限制、八度保护、颤音保留、
滑入保护、strength/max-shift 生效条件、区间外逐点不变、输出等长、
报告与 CSV 自洽、接缝无跳变、重叠标注报错、合成信号结构。

## 模块结构

```
pitchtune/
├── wavio.py       16-bit PCM WAV 读写
├── labels.py      采样号区间标注、重叠检查
├── pitch.py       MPM 基频检测、置信度、三态分类、八度保护
├── correction.py  修正曲线（中心偏差/比例/位移/滑入/颤音保留）
├── shifter.py     帧级变调（OLA/WSOLA，时长不变）
├── synth.py       自带合成测试信号
├── cli.py         命令行入口
└── tests/verify_e2e.py
```

## 已知边界

- 设计目标是**小幅中心修正**（±50 cents 量级）。超大位移会受
  `--max-shift-cents` 主动限制，避免产生不自然的金属感。
- 标注假设区间内为单人单音；和声/多人场景不在设计范围内。
- 修正参考基于检测基频，`clarity` 偏低的帧不会被强行修正。

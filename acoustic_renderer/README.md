# arender — 离线声学补偿试听渲染器

给展项左右扬声器做短声学补偿时，调音会给出**四条**单声道响应
（左→左、左→右、右→左、右→右），因为一路扬声器也可能串到另一侧。
本工具把一个**立体声 PCM WAV** 与这四条响应离线卷积，生成新的立体声
试听文件，全程只用 Python 标准库，无需 numpy 或任何第三方包。

## 特性与设计约束

- **路由明示**：每条响应在配置里声明输入声道、输出声道、响应文件，
  可单独跳过（`enabled: false`）、加非负整数采样延迟、加线性/分贝增益。
- **采样率可核对**：输入与每条响应的采样率逐一核对，不一致时报错并
  定位到具体路由名与文件；响应必须是单声道、输入必须是立体声。
- **叠加保真**：两个输入可同时流向同一输出，在样本索引上直接相加，
  正负号与时间关系原样保留；卷积是线性的，“分别渲染再相加”与
  引擎内相加逐采样相等（测试锁定 1 LSB 内）。
- **跨块不丢尾**：overlap-save 在固定 FFT 块上做，响应衰减尾部
  完整保留，与 I/O 处理块长无关。
- **两种导出长度**：`full` 保留完整衰减尾部，`original` 保持原片长度
  （丢弃原片结束之后的尾巴）。
- **峰值与超限记账**：记录左右声道浮点峰值、超限数量与位置；
  `on_clip: error` 直接报错且不落盘，`attenuate` 则用**同一个系数**
  对整段、左右两声道统一降增益，不单独压平左右比例。
- **流式处理**：逐块读写，内存只取决于响应长度与块长，与素材总长度
  无关。只改块长时，不同块长的输出逐采样相等（实测 0 LSB 差异，
  规格允许最多 1 个 PCM 量化单位）。
- **不覆盖原片**：输出路径与输入或任何响应相同时，配置阶段即拒绝。
- **读回报告**：每次渲染额外写一份 `*.report.json`，含各条路由的
  响应帧数、延迟、增益、消耗输入帧数、独立贡献峰值，以及从成品 WAV
  重新读回的 int16 峰值，便于独立核对。

## 环境要求

Python 3.10+，仅标准库（`wave`/`struct`/`json`/`cmath`/`math` 等）。
读 8/16/24/32 位整数 PCM；输出固定为 16-bit 立体声 PCM。

## 快速开始

```sh
# 1) 生成一套可复现的脉冲样例（含四条响应、三个脉冲输入、两份配置）
python3 arender_cli.py samples ./demo_bundle

# 2) 只检查配置与路由表，不渲染
python3 arender_cli.py inspect ./demo_bundle/config.json

# 3) 渲染
python3 arender_cli.py render ./demo_bundle/config.json

# 也可以用模块方式（本目录在 sys.path 上时）
python3 -m arender render ./demo_bundle/config.json
```

命令行可临时覆盖块长、尾部模式、超限策略：

```sh
python3 arender_cli.py render config.json \
    --block-size 4096 --tail-mode original --on-clip attenuate
```

## 配置文件

```json
{
  "input":  "source.wav",
  "output": "source.rendered.wav",
  "block_size": 8192,
  "tail_mode": "full",
  "on_clip": "error",
  "routes": [
    {"name": "L->L", "input_channel": "L", "output_channel": "L",
     "response": "ir_ll.wav", "delay_samples": 0, "gain": 1.0},
    {"name": "L->R", "input_channel": "L", "output_channel": "R",
     "response": "ir_lr.wav", "delay_samples": 0, "gain_db": -1.5},
    {"name": "R->L", "input_channel": "R", "output_channel": "L",
     "response": "ir_rl.wav", "enabled": false},
    {"name": "R->R", "input_channel": "R", "output_channel": "R",
     "response": "ir_rr.wav"}
  ]
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `input` / `output` | 立体声输入 WAV / 输出 WAV（相对配置文件目录解析；输出不得与输入或响应同路径） |
| `block_size` | 可选，I/O 处理块帧数，默认 8192；只影响内存与速度，不影响结果样本 |
| `tail_mode` | `full`（默认，保留完整尾部）或 `original`（保持原片长度） |
| `on_clip` | `error`（默认，超限报错不落盘）或 `attenuate`（整段统一降增益） |
| `routes[].name` | 路由名，错误与报告中用它定位 |
| `input_channel` / `output_channel` | `L` 或 `R` |
| `response` | 单声道 PCM WAV，采样率必须与输入一致 |
| `delay_samples` | 可选，非负整数采样延迟，默认 0 |
| `gain` / `gain_db` | 可选，线性增益或分贝增益，二者互斥；默认 1.0 |
| `enabled` / `skip` | 可选，`false`/`true` 跳过该路（跳过时不打开其响应文件，可省略声道字段） |

## 脉冲样例里能查到什么

`samples` 生成的 `pulses_both.wav` 在采样 100 处左右声道**同时**有单位
脉冲。四条响应的首项设计为：

- 交叉路由 `L->R` 首项 `0.30` 与直达路由 `R->R` 首项 `0.70`
  在**同一采样时刻**相加 → 右声道采样 100 = 0.9（符号与时间都保留）；
- 负系数（如 `R->L` 首项 `-0.25`）验证叠加时负号不被翻转。

渲染后对照 `*.report.json` 里每条路由的 `contribution_peak` 与
`contribution_peak_at_sample`，可以逐路核对贡献来自哪里。

## 边界行为（均有测试覆盖）

- **空路由**（全部跳过）：输出与输入等长的静音；无响应即无尾部。
- **无可播放采样**（0 帧输入）：输出 0 帧，两种尾部模式一致。
- **读到残缺声道数据**：数据区短于文件头声明、或最后一帧字节不完整时，
  抛 `TruncatedWavError`，给出声明帧数、实读帧数与残留字节数。
- **响应采样率/声道数不符**：报错定位到具体路由或文件。
- **输出覆盖保护**：输出与输入/响应同路径时配置阶段直接拒绝。
- **超限**：`error` 模式返回退出码 3 且不产生输出文件；`attenuate`
  模式输出无超限，报告记录统一衰减系数。

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 2 | 配置/格式/残缺数据等可预期错误 |
| 3 | 输出超 int16 满刻度且策略为 `error` |

## 运行测试

```sh
python3 -m unittest discover -s tests -v
```

## 目录结构

```
acoustic_renderer/
├── arender/
│   ├── __init__.py      # 公开 API
│   ├── __main__.py      # python -m arender
│   ├── cli.py           # 命令行
│   ├── config.py        # 路由配置加载与校验
│   ├── engine.py        # overlap-save 引擎、峰值/超限记账、报告
│   ├── fft.py           # 纯 Python radix-2 FFT 与分块卷积原语
│   ├── wavio.py         # PCM WAV 读写与统一 16-bit 量化
│   ├── samples.py       # 脉冲样例生成
│   └── errors.py        # 可定位的异常类型
├── arender_cli.py       # 可直接 python3 -I 运行的启动脚本
└── tests/test_renderer.py
```

## 实现备注

- FFT 长度由**最长响应**决定，所有路由共用同一 N 与 hop，短响应只是
  FFT 内多些零；因此 FFT 调度与外部 `block_size` 完全解耦，这是
  块长不变性的来源。
- 卷积器（`OverlapAdd`）是无状态单块原语，跨块 overlap 由引擎在固定
  N 点缓冲上统一叠加，多条路由汇入同一输出时叠加关系清晰。
- 量化只在写 16-bit WAV 时发生一次，规则集中在 `StereoWriter.quantize_16`，
  全项目唯一，便于核对 1 LSB 规格。

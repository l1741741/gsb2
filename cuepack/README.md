# cuepack —— 练习提示区间批量打包工具

教学组把长视频里的练习提示整理成一张表后，`cuepack` 在本地把每条区间
切成**录音棚可以照表配音的独立 WAV 小段**：保留该区间前后余量内的原片
参考音频（含多声道下混），按要求叠入提示音，并产出一张标明
**实际来源时间 / 提示音在成品轨的局部时间 / 同一位置在全片的时间**的
清单。整条流水线可断点续跑、可单条重做，所有行为都有可复现的自动化测试。

- 语言：Python 3.9+（仅标准库）；音视频编解码/探测依赖系统 `ffmpeg` / `ffprobe`
  （macOS：`brew install ffmpeg`，本机已验证 ffmpeg 9.0）。
- 不联网、不装第三方 Python 包；所有产物在本地。

---

## 1. 一条命令看到完整效果（自带可生成的脉冲短视频）

```sh
cd cuepack

# 1) 生成一个自带「已知答案」的工作区：16s 短视频（PCM 定点脉冲标记 + 画面）
#    以及 intervals.csv / cue_clip.wav / cuepack.json
python3 run.py make-fixtures --dir /tmp/cue_demo

# 2) 只看时间线规划（不抽音频），检查边界与相邻冲突的处置
python3 run.py plan --config /tmp/cue_demo/cuepack.json

# 3) 批量构建 6 条 WAV + 清单
python3 run.py build --config /tmp/cue_demo/cuepack.json

# 4) 复检 WAV 参数、sha256 与提示音落点
python3 run.py verify --config /tmp/cue_demo/cuepack.json

# 5) 跑全部 44 个单元/端到端测试（会再次用 ffmpeg 生成脉冲短视频）
bash run_tests.sh
```

演示工作区刻意覆盖：片头余量越界（补静音）、普通条、两条相邻练习
（共享切点消解）、片尾余量越界（补静音）、自定义 WAV 提示音、
`double` 双脉冲预置。生成的视频音轨是 48kHz PCM，标记脉冲精确落在
指定样本上，测试据此做**逐样本**核对。

也可以不用配置文件，直接给参数：

```sh
python3 run.py build --video /path/to/long.mp4 --table intervals.csv --out ./build
```

在 `cuepack/` 目录内也可以用模块方式：`python3 -m cuepack build --config cuepack.json`。

---

## 2. 输入表格式（CSV，UTF-8，带 BOM 也可）

表头同时支持英文键和中文别名，列顺序任意。模板见
[`examples/intervals.example.csv`](examples/intervals.example.csv)。

| 列（英文） | 中文别名 | 必填 | 说明 |
|---|---|---|---|
| `id` | `编号`/`任务id` | 是 | 全局唯一；成品为 `tracks/<id>.wav`；不能含 `/ \` 等路径字符 |
| `start` | `起点`/`练习开始` | 是 | 练习区间起点（全片时间） |
| `end` | `终点`/`练习结束` | 是 | 练习区间终点，必须 `end > start` |
| `pad_before` | `前余量`/`前置余量` | 否 | 起点前保留秒数，缺省取配置 `default_pad_before`（默认 1.0） |
| `pad_after` | `后余量`/`后置余量` | 否 | 终点后保留秒数，缺省取 `default_pad_after`（默认 1.5） |
| `cue` | `提示音` | 否 | 提示音规格，见下；空=不加提示音 |
| `cue_at` | `提示位置` | 否 | 主提示音起点表达式，默认 `start` |
| `cues` | `提示音列表` | 否 | JSON 数组，一条轨上放多条提示音事件 |
| `name` | `名称`/`标题` | 否 | 仅清单可读性 |
| `enabled` | `启用` | 否 | `false/0/否` 的行跳过，清单标 `skipped` |

**时间写法**：秒数 `12.5`、带后缀 `12.5s`/`12.5秒`、分秒 `01:23.500`、
时分秒 `1:02:03.250`。内部统一换算到 48kHz 样本网格
（`round(t * sample_rate)`），规划、抽取、混音共用同一网格。

**提示位置表达式**：`start`（默认）、`end`、绝对时间（`72.5` 或 `01:12.5`）、
偏移 `start+0.5`、`end-0.25`。

**提示音规格**：

- 预置：`beep`（880Hz/0.20s）、`high`/`ping`（1320Hz）、`ding`（1568Hz）、
  `low`（440Hz）、`buzz`（220Hz）、`double`（两声 990Hz 短脉冲）、`chime`（双音）；
- 显式合成：`tone:<频率Hz>[:<时长秒>[:<增益>]]`，例如 `tone:1000:0.25:0.9`；
- 自定义文件：`cue` 填 WAV/M4A/MP3/AAC/FLAC/OGG/AIFF 路径，
  **相对路径相对于 CSV 所在目录**解析，经 ffmpeg 解码到成品采样率/声道。

`cues` 列示例（一条轨两个提示点）：

```json
[{"id":"start-cue","at":"start","spec":"beep"},
 {"id":"end-cue","at":"end-0.2","spec":"tone:1200:0.12"}]
```

---

## 3. 配置文件 `cuepack.json`

所有字段都有默认值；命令行 `--video/--table/--out/--sample-rate/--channels/
--edge-policy/--adjacency-policy` 可覆盖。相对路径相对于配置文件目录解析。

```json
{
  "video": "source_video.mkv",
  "table": "intervals.csv",
  "out_dir": "out",
  "sample_rate": 48000,
  "channels": 2,
  "default_pad_before": 1.0,
  "default_pad_after": 1.5,
  "edge_policy": "pad",
  "adjacency_policy": "trim",
  "adjacency_gap": 0.0,
  "cue_overlap": "mix",
  "cue": {"preset": "beep", "freq": 880.0, "duration": 0.2, "gain": 0.85, "fade_ms": 6.0},
  "ffmpeg_bin": null,
  "ffprobe_bin": null
}
```

| 字段 | 取值 | 含义 |
|---|---|---|
| `channels` | `1`/`"mono"`、`2`/`"stereo"`（默认）、`"source"` | 成品 WAV 声道数。`2` 时 ffmpeg 把源多声道（如 5.1）下混为立体声；`"source"` 保留源声道数，提示音以居中方式混入每个声道 |
| `edge_policy` | `pad` / `trim` | 区间余量**超出片头/片尾**（理想窗口越过 `[0, 片长]`）时：`pad`=补静音并保持规范局部版式；`trim`=直接裁切、成品变短 |
| `adjacency_policy` | `pad` / `trim` | 两条练习的理想窗口相邻/重叠时的处置，语义同上 |
| `adjacency_gap` | 秒，默认 0 | 相邻源窗之间要求的最小间隔；物理间隙放不下时相关条判冲突 |
| `cue_overlap` | `mix`（默认）/`error` | 同一轨多条提示音时间重叠时：饱和混合，或把该条判失败 |

也可用环境变量 `CUEPACK_FFMPEG` / `CUEPACK_FFPROBE` 指定二进制路径。

---

## 4. 时间线语义（「保持和成片位置一致」的核心）

对每条行，先在全片样本轴上定义**理想窗口**：

```
L = start - pad_before      R = end + pad_after
```

规范局部时间轴以 `L` 为局部 0，练习起点 `start` 对应局部 `pad_before`。
随后做两级约束消解：

1. **片界约束**：`L < 0`（片头）或 `R > 片长`（片尾）的部分源片不存在。
2. **相邻约束**：按 `start` 排序后逐对处理。若相邻两行的理想窗口重叠
   （或间隔小于 `adjacency_gap`），在两条练习之间的安全间隙
   `[前一条 end, 后一条 start]` 内取共享切点
   `B = clamp((R_前 + L_后) / 2, end_前, start_后)`，
   前一条源段收到 `B`、后一条从 `B` 开始。

消解后每条得到**实际源段 `[src_in, src_out]`**，且任意两条源段互不重叠、
都完整覆盖各自的练习区间 `[start, end]`。这样相邻任务的原片提示声
（位于对方练习起点附近）不会被切进本轨——测试用互不相同的定点标记频率
逐样本验证了这一点。

被收掉/不存在的边按策略落到成品版式：

- `pad`：在对应局部位置插入等长**数字静音**，成品时长仍等于理想窗口
  `R - L`，提示音的局部时间与表中余量版式保持一致；
- `trim`：直接裁掉该边，成品时长等于实际源段长度，提示音局部时间按
  实际源起点重映射（清单同时给出映射后的局部时间与全片时间）。

若练习锚区间本身重叠、或间隙无法满足 `adjacency_gap`、或提示点落在
被裁掉的区域，规划/构建会给出明确错误码（`interval-overlap`、
`adjacency-gap-conflict`、`cue-out-of-range`、`cue-overflow`、
`cue-overlap` 等），只标记相关条目，不影响其它条。

提示音锚点（如 `start`）先解析为**全片时间**，再经版式分段映射成
**成品局部样本**；清单对每条提示音同时记录 `local_sec/local_sample`
与 `film_sec/film_sample`。

---

## 5. 输出物（`out_dir/`）

```
out/
├── tracks/<id>.wav        # 每条一个独立 16-bit PCM WAV（默认 48kHz/立体声）
├── manifest.csv           # 总清单（UTF-8 BOM，Excel 可直接打开），每行一条区间
├── manifest.json         # 同内容结构化版本（含每条 cue 事件）
├── cue_timeline.csv      # 逐提示音事件：成品局部时间 ↔ 全片时间对照表
├── plan.json             # 全量规划结果（理想/实际源段、版式分段、映射、冲突）
└── state.json            # 断点状态：每条 status/sha256/提示音落点/错误
```

`manifest.csv` 关键列：`status`（validated/failed/skipped/plan-conflict/pending）、
`output_wav`、`sha256`、`duration_sec`、`sample_rate`、`channels`、
`film_duration_sec`、`requested_src_in/out_sec`（理想窗口，可能为负或超片长）、
**`actual_src_in/out_sec` 与样本号（实际来源时间）**、`output_frames`、
`silence_before/after_sec`（补静）、`trimmed_before/after_sec`（裁切）、
`edge_notes`（如 `video_head:pad:0.500s; adjacent:F04@9.200s`）、
`cue_events_json`、**`primary_cue_local_sec` / `primary_cue_film_sec`**、
`error_code`、`error`、`built_at`。

---

## 6. 断点续跑与单条重做（需求 4）

- 构建采用「写 `tracks/<id>.wav.part` → 校验 → 原子 `os.replace`」；
  每条完成后立即刷新 `state.json` 与清单。中途出错只把该条记为 `failed`
  （含错误码与信息），**已 validated 且 sha256 一致的 WAV 原样保留**。
- 默认 `build`（resume）：只处理缺失/失败/配置或表格签名过期的条目；
  已通过校验的条目直接复用。
- 单独重做一条：`python3 run.py build --config cuepack.json --only P03`
  （可跟多个 id；`--only` 强制重建指定条，不碰其它条）。
- 重做全部失败条：`... build --retry-failed`。
- 全部重建：`... build --force`。
- 复检：`python3 run.py verify --config cuepack.json`
  （校验 WAV 参数、帧数、sha256 与提示音 Goertzel 检测）。

典型排错流程：某条因提示音文件缺失失败 → 补齐文件/改表 →
`build --retry-failed`（或 `--only <id>`）→ `verify`。

退出码：`0` 全部就绪；`1` 有条目失败（批处理已隔离继续）；
`2` 致命问题（配置/表格/视频/ffmpeg 缺失、`--only` id 不存在）。

---

## 7. 多声道参考的声道兼容（需求 3）

源视频音轨可能是单声道、立体声或 5.1/更多声道。工具先用 ffprobe 读取
声道数，再让 ffmpeg 把每条源窗解码到成品目标格式：

- `channels: 2`（默认）：按 ffmpeg 标准下混系数把多声道参考混成立体声
  （5.1 → L/R，中置/环绕按系数融入），成品是录音棚通用的
  48kHz/16-bit/立体声 WAV；
- `channels: 1`：下混为单声道；
- `channels: "source"`：保留源声道数输出，合成提示音以相同内容混入每个
  声道（居中）。

测试用 6 声道定点脉冲夹具验证：下混立体声后中置 1400Hz、环绕 1600Hz
标记仍可检出；`source` 模式成品为 6 声道且每个声道的提示音能量达标。

---

## 8. 测试与复现证据（需求 5）

```sh
bash run_tests.sh                 # 等价于 python3 -m unittest discover -s tests -t . -v
```

共 44 个测试，全部使用标准库 `unittest`，无需 pytest：

| 测试文件 | 覆盖点 |
|---|---|
| `tests/test_timeutil.py` | 多种时间码解析、越界校验、样本网格换算 |
| `tests/test_model_table.py` | 中英文表头/下划线别名回归、重复 id、坏时间、`cues` JSON、禁用行、锚点表达式 |
| `tests/test_planner.py` | 片头/片尾 pad·trim 几何（手工推导样本数）、相邻切点公式、补静版式、锚区间重叠、`adjacency_gap` 冲突、提示点落入被裁区、多 cue 映射 |
| `tests/test_cues_audio.py` | 脉冲定点长度/频率、预置与 `tone:` 解析、自定义 WAV、饱和混音、WAV 往返逐样本一致、重叠冲突策略、多声道脉冲 |
| `tests/test_build_e2e.py` | ffmpeg 抽取与生成器 PCM **逐样本一致**；清单时间字段；提示音落点检测；相邻 trim/pad 两种策略下源段严格不相交且扫描不到对方标记；单条失败隔离 + 补文件后 `--retry-failed`/续跑/`--only` 重做 + 已校验 sha 不变 + 确定性重建；5.1 下混与 6 声道直通；CLI 子进程全路径；缺失视频退出码；MP4/AAC 真实容器冒烟 |

夹具由 [`cuepack/fixtures.py`](cuepack/fixtures.py) 生成：
`MarkerEvent(at_sec, freq, dur, channel)` 在精确样本上合成定点正弦脉冲
（带极短淡入淡出），写成 16-bit WAV 后用 ffmpeg 与 `testsrc2` 短视频
封装为 PCM 音轨 MKV，因此「源段精确」的比对是逐样本、可重复的。

手工核查某条成品也可以直接用本工具的检测函数，例如：

```python
from cuepack import audio
sr, ch, samples = audio.read_wav("out/tracks/P03.wav")
print(audio.scan_tone(samples, ch, sr, 1500.0))   # 搜某已知标记频率
```

---

## 9. 目录结构

```
cuepack/
├── run.py                 # 免安装启动器：python3 run.py <command> ...
├── run_tests.sh           # 测试入口
├── README.md
├── examples/
│   └── intervals.example.csv   # 教学组表模板
├── cuepack/               # 包本体（纯标准库）
│   ├── __init__.py / __main__.py / cli.py
│   ├── errors.py          # 异常与错误码
│   ├── timeutil.py        # 时间解析 + 样本网格
│   ├── config.py          # JSON 配置 + CLI 覆盖
│   ├── model.py           # CSV 表/别名/行模型/锚点表达式
│   ├── planner.py         # 边界与相邻消解、版式、局部↔全片映射
│   ├── audio.py           # ffprobe/ffmpeg、WAV IO、Goertzel 检测
│   ├── cues.py            # 提示音规格、定点脉冲合成、混音、冲突
│   ├── fixtures.py       # 可生成的定点脉冲 + 短视频夹具
│   └── builder.py        # 批量编排、state、manifest、verify
└── tests/                 # 44 个 unittest（见上表）
```

## 10. 边界与说明

- 对 PCM 音轨/同采样率源，窗口抽取与样本网格逐样本一致（有测试证明）；
  对 AAC/MP3 等有损容器，解码器有编码器 priming，源时间以 ffprobe/
  ffmpeg 呈现的时间线为准，工具内部所有落点仍按同一网格精确排布。
- 工具只做本地处理，不上传任何视频或表格。
- 若系统没有 ffmpeg，`build/plan/probe/make-fixtures` 会给出明确安装提示；
  `verify` 读取已生成 WAV 也需要 ffmpeg 探测源视频参数。

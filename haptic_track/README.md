# haptic_track — 触觉座椅振动控制轨生成工具

用 **PCM WAV + 毫秒标记表** 生成一条独立的振动控制轨，可与展片原声同时回放对拍：

- `control.csv` — 可配置固定更新率的归一化控制值（0–1），**每个点都带源音频采样号**；
- `timeline.csv` — 触发 / 峰值 / 回落 / 禁止区 / 停顿等事件的**帧号、毫秒、源采样号**时间表；
- `preview.wav` — 把控制值调制成可听载波的**模拟音轨**，与原音频等采样率、等采样数（等时长），供音箱/耳机同步试听节奏；
- `report.json` / `report.md` — 手工脉冲来源判定、禁止区压制明细、强低频停顿周期与全部参数。

纯 Python 标准库实现（`wave / csv / math / argparse / dataclasses …`），**无需 pip 安装任何依赖**；Python 3.9+ 即可（开发与验证环境为 Python 3.14 / macOS）。

---

## 1. 快速试跑（内置合成演示）

```sh
# 在仓库根目录执行
python3 -m haptic_track demo --outdir haptic_demo_output

# 跑测试（10 个用例，含端到端 demo 与关键不变量）
python3 -m unittest haptic_track.tests.test_haptic_track -v
```

`demo` 会先生成两份输入，再跑完整流水线：

| 文件 | 内容 |
|---|---|
| `haptic_demo_output/demo_audio.wav` | 10 s / 44.1 kHz / 16-bit 立体声（双单声道）合成音 |
| `haptic_demo_output/demo_markers.csv` | 3 个手工脉冲 + 1 个禁止区 |
| `haptic_demo_output/control.csv` | 1000 个控制帧（100 Hz 更新率，10 ms/帧） |
| `haptic_demo_output/timeline.csv` | 55 行事件/地标 |
| `haptic_demo_output/preview.wav` | 10 s 单声道 100 Hz 载波预览轨（441000 采样） |
| `haptic_demo_output/report.md` / `report.json` | 人读 / 机读报告 |

合成音时间线（毫秒）：

- `0.20–1.60 s`：5 个 1.5 kHz 高频点击（25–120 Hz 带通后几乎无响应，测试断言点击帧音频强度 < 0.2）；
- `2.20–6.20 s`：连续 55 Hz 强低音（中间被禁止区切断，并触发两次超时停顿）；
- `6.70–9.80 s`：三段 55 Hz 断续低音（每段 < `max_hold`，不触发停顿）。

标记表：

```csv
time_ms,duration_ms,kind,intensity,label
700,150,pulse,0.75,manual_only_between_high_clicks
4400,300,pulse,1.0,manual_pulse_inside_forbidden
5300,450,pulse,0.85,manual_pulse_over_continuous_bass
4100,800,forbid,,forbid_zone_mid_continuous_bass
```

演示产出的关键采样号（44100 Hz / 100 Hz 网格下 **1 帧 = 441 采样 = 10 ms**，故 `sample = frame × 441`）：

| 事件 | 时间 ms | 帧 | 源采样号 |
|---|--:|--:|--:|
| M1 纯手工脉冲 onset（无音频证据，`manual_only`） | 700 | 70 | 30870 |
| M1 峰值（0.75） | 730 | 73 | 32193 |
| M1 回落起始（脉冲窗结束） | 850 | 85 | 37485 |
| M1 回落结束（控制归零） | 960 | 96 | 42336 |
| 连续低音第 1 段 onset | 2220 | 222 | 97902 |
| 第 1 段峰值（1.0） | 2270 | 227 | 100107 |
| **停顿 #1 开始**（持续强低频达 900 ms）/ 第 1 段回落起始 | 3150 | 315 | 138915 |
| 第 1 段回落结束 | 3290 | 329 | 145089 |
| 停顿 #1 结束、重新触发（第 2 段 onset） | 3850 | 385 | 169785 |
| 禁止区开始 `[4100,4900)` | 4100 | 410 | 180810 |
| 第 2 段被禁止区硬切（回落起止同帧） | 4100 | 410 | 180810 |
| M2 手工脉冲（强度 1.0）完全落在禁止区内 → 压制 | 4400 | 440 | 194040 |
| 禁止区结束（半开区间边界） | 4900 | 490 | 216090 |
| 第 3 段 onset（禁止后重新渐强；M3 与之叠拍，`audio+manual`） | 4900 | 490 | 216090 |
| M3 手工脉冲 onset（5300–5750 ms，与低音重叠，合并取 max） | 5300 | 530 | 233730 |
| **停顿 #2 开始** / 第 3 段回落起始 | 5800 | 580 | 255780 |
| 第 3 段回落结束 | 5940 | 594 | 261954 |
| 停顿 #2 结束 | 6500 | 650 | 286650 |
| 断续低音段 1 onset / 回落结束 | 6720 / 7540 | 672 / 754 | 296352 / 332514 |
| 断续低音段 2 onset / 回落结束 | 7920 / 8740 | 792 / 874 | 349272 / 385434 |
| 断续低音段 3 onset / 回落结束 | 9120 / 9940 | 912 / 994 | 402192 / 438354 |

完整 55 行见 `haptic_demo_output/timeline.csv`。

---

## 2. 处理你自己的展片音频

```sh
python3 -m haptic_track generate \
  --audio  /path/to/exhibition_pcm.wav \
  --markers /path/to/markers.csv \
  --outdir ./haptic_output \
  --channel 0 \
  --low-min-hz 20 --low-max-hz 120 \
  --update-rate 50 \
  --attack-ms 80 --release-ms 220 \
  --max-hold-ms 1200 --pause-ms 900
```

标记表可选：不传 `--markers` 时为纯音频驱动模式（仍产出全部文件）。

### 与原声同步试听

`preview.wav` 与源 WAV 等长（同采样率、同采样数），在任意 DAW / 播放器里把两条轨道起点对齐即可同时回放；macOS 终端也可以：

```sh
# 两个终端分别播放，或用支持多文件的播放器同时打开
afplay /path/to/exhibition_pcm.wav &
afplay ./haptic_output/preview.wav
```

预览轨是“控制包络 × 低频载波（默认 100 Hz 正弦）”的模拟信号，用来听节奏/密度/停顿，不代表座椅固件的真实波形；最终下发给座椅的是 `control.csv` 的归一化值（或按固件协议再映射）。

---

## 3. 毫秒标记表格式

UTF-8 CSV，**首行表头**，列名中英文、大小写、空格/下划线差异均可识别：

| 列（英文别名） | 中文别名 | 必填 | 说明 |
|---|---|---:|---|
| `time_ms` | `时间ms` / `时间` | 是 | 脉冲起点或禁止区起点，毫秒 |
| `duration_ms` | `时长ms` / `时长` | 脉冲缺省 200；禁止区必填 | 持续毫秒；脉冲为目标平顶窗长度，禁止区为区间长度 |
| `kind` / `type` | `类型` | 否 | `pulse/manual/trigger/脉冲/手工`（默认）；`forbid/forbidden/mute/禁振/禁止` |
| `intensity` | `强度` | 否 | 0–1 归一化；写 `80` 这类 >1 的数按百分数 /100 处理；脉冲缺省 0.8 |
| `attack_ms` | `渐强ms` | 否 | 单个脉冲自身的梯形起振（一般留空，由全局 `--attack-ms` 统一塑形） |
| `release_ms` | `回落ms` | 否 | 单个脉冲自身的梯形回落 |
| `label` / `name` | `标签` / `名称` | 否 | 写入时间表与报告，便于核对 |

也支持**无表头位置列**：`time_ms[, kind[, intensity[, duration_ms[, label]]]]`。
标记超出音频时长会按边界裁剪并在 `report.json/md` 的 `warnings` 中列出；完全在音频外的行会被跳过。

---

## 4. 输出文件与列含义

### `control.csv`（每更新帧一行）

| 列 | 含义 |
|---|---|
| `frame` | 控制帧序号 k（0 基，固定更新率） |
| `time_ms` | 帧名义时间 `k × 1000 / update_rate` |
| `source_sample` | 该帧回映的源音频采样锚点 `round(k × sample_rate / update_rate)` |
| `window_start_sample` / `window_end_sample` | 低频 RMS 分析窗（trailing，默认 40 ms）覆盖的源采样范围，`window_end = source_sample` |
| `audio_intensity` | 选定声道经低频带通 + RMS + gate/full 映射后的音频触发强度 0–1 |
| `manual_intensity` | 手工脉冲包络（多脉冲重叠取 max） |
| `combined_intensity` | `max(audio, manual)` —— 重叠时最大强度只算一次 |
| `forbidden` | 该帧是否落在禁止区（`true/false`） |
| `duty_state` | `normal` / `pause`（超时停顿中）/ `forbid`（禁止区中） |
| `control_value` | 经停顿门控与可调渐强/回落 slew 后的**最终归一化控制值** 0–1 |

### `timeline.csv`（事件/地标长表）

列：`event_id, category, source, label, landmark, frame, time_ms, source_sample, value, detail`。

- `category=control_episode`：最终控制轨上的每个实际振动片段，4 个地标：
  - `onset` 触发帧（控制值首次超过 eps）；
  - `peak` 首个最强帧；
  - `release_start` 最终回落斜坡的第一帧（峰值平台末端之后，不受 RMS 相位涟漪干扰）；
  - `release_end` 回落到门限以下/归零的第一帧；
  - `source` 标注该片段来源：`audio` / `manual` / `audio+manual`。
- `category=audio_source_episode`：音频低频源侧片段的同套地标（证据链）。
- `manual_marker`：每条手工脉冲的起点；`source` 即来源判定：
  - `manual_only` —— 时间段内没有达到 `--trigger-threshold` 的低频音频，**缺音频证据的手工脉冲单独标来源**，并额外有 `manual_evidence / no_audio_evidence` 行；
  - `audio+manual` —— 与音频触发重叠；
  - `suppressed_by_forbid` / `partly_forbidden` —— 被禁止区压制（另有 `forbid_suppression` 行）。
- `forbidden_zone`：每个禁止区的 `forbid_start` / `forbid_end`（半开区间 `[start, end)`，边界时间直接按 `round(t_ms × sr / 1000)` 换算采样号）。
- `duty_limiter`：每个停顿周期的 `pause_start` / `pause_end`。

常用查询：

```sh
# 所有实际振动片段的四个地标（含采样号）
awk -F, 'NR==1 || $2=="control_episode"' haptic_demo_output/timeline.csv

# 只看缺音频证据的手工脉冲
grep manual_only haptic_demo_output/timeline.csv

# 查禁止区与停顿
grep -E 'forbidden_zone|duty_limiter' haptic_demo_output/timeline.csv
```

### `preview.wav`

单声道 16-bit PCM，采样率与源音频相同，采样数与源 WAV **完全相等**（demo 为 441000 帧 = 10.000 s）。渲染方式：控制网格值在源采样域线性插值 → 乘 `--preview-carrier-hz`（默认 100 Hz）正弦载波 × `--preview-gain`（默认 0.75）→ 首尾 5 ms 淡入淡出防切削。

### `report.json` / `report.md`

输入信息、全部配置、帧数/计数、控制值统计、**每条手工脉冲的来源分类与帧/采样范围和音频证据帧数**、**每个禁止区覆盖帧/采样、被压制的音频触发帧数、命中的手工脉冲**、每个停顿周期的起止帧/采样、警告。

---

## 5. 处理规则（语义约定）

1. **音频强度链路**：读取 PCM WAV（支持 8-bit 无符号 / 16 / 24 / 32-bit 有符号整数，单/多声道）→ 选定声道 → `[low_min_hz, low_max_hz]` 带通（RBJ Biquad 高通+低通级联，Q=0.707，纯标准库）→ 单遍滤波 + 滑动平方和求每帧 trailing 窗 RMS → `clip((rms-gate)/(full-gate),0,1)^curve`。
2. **合并**：`combined = max(audio, manual)`。音频与手工在同一位置叠拍时，最大强度只作为上限计入一次，**不相加、不加倍**；多个手工脉冲重叠同样取 max。
3. **禁止区优先**：命中禁止区的帧 `control = 0`（硬零，不走回落斜坡），同时清零 slew 状态与强低频持续计时；禁止区结束后从 0 重新渐强——因此任何回落尾巴都不会越过禁止区溢到下一段。禁止区对音频/手工的压制逐帧统计进报告。
4. **强低频停顿**：当 `combined ≥ --strong-threshold` 连续达到 `--max-hold-ms`，进入 `--pause-ms` 停顿：停顿期间目标门控为 0，输出按 `--release-ms` 回落；停顿结束后状态重新武装，若低频仍在则经 `--attack-ms` 重新渐强触发（demo 中停顿 #1 后 3850 ms 即重新触发）。
5. **渐强/回落 slew**：输出每帧最大上升量 `dt/attack_ms`、最大下降量 `dt/release_ms`（`dt = 1000/update_rate` ms）；设为 0 表示立即。所有来源共用这一塑形，保证帧 timing 一致、可查表。
6. **网格映射**：第 k 帧锚点采样 `s_k = round(k·sr/R)`，仅保留 `s_k < 源采样数` 的帧；非整除更新率（如 30 Hz/44100 Hz）同样成立，CSV 中逐点给出实际采样号。

---

## 6. 命令行参数（`generate` 与 `demo` 共用）

| 参数 | 默认 | 说明 |
|---|---:|---|
| `--channel` | `0` | 0 基声道序号，或 `left`/`right` |
| `--low-min-hz` | `25` | 低频带通下限 |
| `--low-max-hz` | `120` | 低频带通上限（须低于奈奎斯特） |
| `--update-rate` | `100` | 控制更新率 Hz（固定取点间隔） |
| `--window-ms` | `40` | 每点 RMS 分析窗长 |
| `--gate` | `0.05` | RMS 映射门限（归一化幅值） |
| `--full` | `0.60` | RMS 映射到强度 1 的满幅点 |
| `--curve` | `1.0` | 强度 gamma |
| `--trigger-threshold` | `0.20` | 触发/音频证据判定门限 |
| `--attack-ms` | `60`（demo 用 50） | 渐强时间，0=立即 |
| `--release-ms` | `180`（demo 用 150） | 回落时间，0=立即 |
| `--strong-threshold` | `0.70` | “持续强低频”门限 |
| `--max-hold-ms` | `900` | 强持续多久后进入停顿 |
| `--pause-ms` | `700` | 停顿时长，结束可重新触发 |
| `--preview-carrier-hz` | `100` | 预览载波频率 |
| `--preview-gain` | `0.75` | 预览载波增益 |
| `--no-preview` | 关 | 不生成 `preview.wav` |

`demo` 额外参数：`--sr 44100`、`--duration 10`；`generate` 额外必填 `--audio`，可选 `--markers`。

## 7. 目录结构

```
haptic_track/
├── __init__.py / __main__.py / cli.py   # 包入口与 argparse 命令（generate / demo）
├── pipeline.py                          # 端到端编排
├── wavio.py                             # PCM WAV 读（8/16/24/32-bit）写 16-bit
├── dsp.py                               # Biquad 带通、控制网格、带内 RMS、强度映射
├── markers.py                           # 毫秒标记表解析（中英文表头/位置列）
├── engine.py                            # max 合并、禁止优先、停顿 FSM、slew、时间表/证据分类
├── preview.py                           # 等时长预览模拟音轨
├── synth.py                             # 内置合成 demo 音频与标记表
├── report.py                            # control/timeline CSV + report.json/md
├── README.md
└── tests/test_haptic_track.py           # 10 个 unittest（映射/声道/合并/禁止/停顿/解析/端到端/CLI）
```

测试覆盖：网格采样号精确映射、带通拒绝高频点击且通过低音、立体声选声道、max 合并不相加、禁止区硬零与边界不溢出、停顿周期与重新触发、中文表头与越界裁剪、demo 端到端产物/分类/采样号/预览等时长、CLI 冒烟。

## 8. 边界说明

- 输入限定为未压缩 PCM WAV（任务约定）；如素材是 AAC/MP3/FLAC，请先用 `ffmpeg -i in.xxx -c:a pcm_s16le out.wav` 转码。
- 滤波与 RMS 为单遍 O(源采样数)，标记/事件为 O(控制帧数)；纯 Python 实现对几分钟级展片素材足够，超长音频建议先用 `--update-rate` 降低点数或分段处理。
- 所有产物路径按命令行 `--outdir` 写出；仓库内 `haptic_demo_output/`、`haptic_output/` 已在 `.gitignore` 中忽略。

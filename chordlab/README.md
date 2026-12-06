# ChordLab — 离线独奏键盘 WAV 和弦初标工具

给排练人员核听用的 **Python 离线初标工具**：输入独奏键盘的 16-bit PCM 单声道 WAV，
输出 12 个根音 × 大三/小三 + 无和弦的候选、连续区间表、最低有效音（低音）、
可试听的留量切样和一份带交互滑块的 HTML 报告。

关键设计：**推断根音**来自 24 个三和弦模板对「跨窗累计音名证据」的评分，对转位不变
（C/E、C/G 都判为 C 大三）；**听到的最低有效音**由基频谱峰追踪 + 整数泛音否决单独
给出（C/E 时低音是 E3）。两者分列，避免「只凭最低音记根音」在转位后写错。

- 纯 Python 标准库实现（自带 FFT/WAV 读写/合成器），**Python 3.9+，零 pip 依赖，离线运行**
- 已在 Python 3.14（arm64）与系统 Python 3.9.6 上验证；23.6 s 小样分析约 10 s

## 快速开始

```sh
# 1) 生成自带合成键盘小样（WAV + 合成参数 manifest）
python3 -m chordlab demo --out samples/demo_keyboard.wav

# 2) 分析任意 16-bit PCM 单声道 WAV，产物在 output/demo/
python3 -m chordlab analyze samples/demo_keyboard.wav --out output/demo

# 3) 打开报告（macOS；沙箱外可直接 open，或手动用浏览器打开）
open output/demo/report.html

# 4) 一键自检：重新合成小样并按参数/波形复核 16 项
python3 -m chordlab verify

# 5) 单元 + 端到端测试
python3 -m unittest discover -s tests -v
```

也可以用仓库根目录的便捷入口：`python3 chordlab_cli.py analyze ...`。

> 输入要求：WAV，16-bit PCM，单声道。其他位深/立体声会给出明确错误；
> 可用 `afconvert`（macOS）或 ffmpeg 先转换，例如
> `afconvert input.m4a output.wav -d LEI16@44100 -c 1`。

## 常用参数

`analyze` 的可调项（报告页滑块等价于调整其中最常用的两项并在浏览器内即时重分段）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--a4` | `440` | A4 参考频率 Hz，统一以 440 为基准 |
| `--tune-cents` | `0` | 整体调音偏移（音分）。键盘整体偏高/偏低时用它对齐分析网格，如 `--tune-cents 12` |
| `--min-stable-ms` | `450` | 最短稳定时间；短于它的碎片不视为稳定段（保留并打标） |
| `--margin` | `0.08` | 前两名候选余弦分差小于此值 → 归入「两个近似候选」 |
| `--evidence-min` | `0.60` | 最佳候选分低于此值 → 「证据不足」 |
| `--silence-db` | `-48` | 静音门限 dBFS |
| `--window-ms` / `--hop-ms` | `190 / 47` | 分析窗与帧跳（约 75% 重叠） |
| `--pad-ms` | `250` | 切样前后留量毫秒 |
| `--no-cuts` / `--no-report` / `--no-copy-source` | 关 | 跳过切样 / HTML / 复制源 WAV |

示例：更严格的稳定时长与分差：

```sh
python3 -m chordlab analyze my_keyboard.wav --min-stable-ms 700 --margin 0.12
```

## 输出产物（`--out` 目录）

- `intervals.csv` — **以采样号为准的区间表**（UTF-8-BOM，Excel 可直接打开）：
  区间ID、类别、是否稳定、起止采样、起止秒、时长、推断结果/标签键、近似候选、
  候选排序(分数)、音名证据排序、最低有效音/MIDI/一致率、最佳分/分差、置信、核听提示。
- `intervals.json` — 完整结果：参数、调音、帧配置、每个区间的 Top6 候选与全部提示。
- `frame_trace.json` — 逐帧轨迹（时间、dB、确认键音、低音、12 维音名证据、24 和弦分数），
  也是报告滑块与 Node parity 校验的数据源。
- `report.html` — 自包含核听报告：分组卡片、候选分数条、音名证据、低音、提示、
  每个区间的切样播放器与「原曲区段试听」、可点击时间轴、逐帧原始排序筛选表、
  切样首尾取段表；顶部滑块可调最短稳定时间 / margin / 证据门限并即时重分段。
- `source.wav` — 输入 WAV 的副本（供报告内原曲区段播放；`--no-copy-source` 时改用相对路径）。
- `cuts/Ixx_....wav` — 带前后留量的短试听 WAV（默认覆盖和弦/近似/证据不足/单音区间）。
- `cuts/cut_manifest.json` / `.csv` — 每个切样的区间采样、**请求取段（含留量，可能为负/越界）**、
  **实际取段（夹到 `[0, n]`）**、`clamped_head/tail`、帧数与时长；
  报告「切样 WAV 清单」一节同样展示首尾实际取了哪段。

## 分析方法（对应需求 2 的时序处理）

1. **分帧特征**：约 190 ms Hann 窗、47 ms 跳（75% 重叠）的纯 Python radix-2 FFT；
   幅度谱局部峰 + 抛物线插值映射到 MIDI 音高，得到各键音的基频能量。
2. **键音/低音追踪**：相对+绝对能量门限选候选；按能量降序贪心确认，
   并用整数倍谐波关系（幅度按 `h^-1.3` 衰减、2 倍容差）否决泛音伪影
   （如单音 A4 的 2/3 泛音落在 A5/E6）。每帧最低确认音即低音候选。
3. **证据累计**：每帧把确认键音按音名累加并归一；一个 run 内跨所有重叠窗求和，
   再在累计向量上对 24 个三和弦模板算余弦分——这是区间最终候选排序的依据。
4. **时序还原**：24 分数做 3 帧居中平滑；帧代码区分静音 / 单音（≤1 个持续音名）/
   无键音 / 和弦标签；3 帧多数投票消抖；切成 run；短于 `min-stable` 且被同标签
   两侧夹住的抖动碎片三合一合并，其余短片段保留为 `stable=false`。
5. **区间分组**：
   - 静音（电平门限）→ `silence`；
   - 0 个持续音名 → `insufficient`；1 个 → `single`（输出「无和弦 · 单音 X」，低音即该音）；
   - ≥2 音名：最佳分 < `evidence-min` → `insufficient`；前两名分差 < `margin` → `ambiguous`
     （主候选仍给出，同时列出近似候选）；否则 `chord`。
   - 置信度综合最佳分、分差、低音帧一致率与稳定时长给出 high/medium/low 提示。
6. **边界**：区间边界取相邻帧中心中点并夹到波形范围（跳长量级精度）；切样再按 `--pad-ms`
   外扩并在输入首尾夹取，清单记录实际段。

## 自带合成小样（需求 5）

`python3 -m chordlab demo` 生成 `samples/demo_keyboard.wav`（23.6 s，44.1 kHz，16-bit mono，
确定性加性合成：7 次泛音、`h^-1.25` 幅度衰减、轻微不谐和、起音/持音衰减/释放包络）
与 `samples/demo_keyboard.manifest.json`（全部音符事件、包络参数、期望区段）。

时间线（秒）：

| 区段 | 内容 | 起奏错开 | 期望推断 | 期望最低音 |
|---|---|---|---|---|
| 0.0–1.0 | 开头静音 | — | 静音 | — |
| A1 1.00–3.85 | 同一 C 大三**根音位置** C3-E3-G3 | 220 ms | C 大三 | **C3 (MIDI 48)** |
| A2 4.50–7.35 | **第一转位** E3-G3-C4 | 220 ms | C 大三 | **E3 (52)** |
| A3 8.00–10.85 | **第二转位** G3-C4-E4 | 220 ms | C 大三 | **G3 (55)** |
| B 12.50–18.2 | C 大三(C4-E4-G4) → G 大三(G3-B3-D4) 交接；G 首音 15.10 早于 C 释放 15.30（约 0.2 s 重叠） | 220 ms | C → G 大三 | C4 (60) → G3 (55) |
| C 19.80–22.4 | 交接后只剩 A4 单音 | — | 无和弦/单音 | **A4 (69)** |
| 22.4–23.6 | 结尾静音 | — | 静音 | — |

实测默认参数下 `output/demo/` 的结果（`chordlab verify` 16/16 通过）：

- 5 个高置信稳定和弦：I03 C 大三/低音 C3（分 1.000，差 0.326）、
  I06 C 大三/E3、I09 C 大三/G3、I12 C 大三/C4、I14 G 大三/G3；
- 交接重叠区 I13 被判为「两个近似候选」E 小三(0.868) vs G 大三(0.799)，分差 0.070 < 默认 margin 0.08，
  且为短片段——正是需要人工核听的交接区域；
- 4 个起奏过程中的单音短片段（C3/E3/G3/C4，`stable=false`）与结尾 I16 稳定单音 A4（一致率 1.00）；
- 6 个静音段（含首尾）；11 个切样 WAV 帧数与清单一致；
- 用 `--tune-cents 12` 重新合成并以相同偏移分析，16 项复核同样全部通过。

复核不依赖「只看程序输出」：`chordlab/verify.py` 既对照 manifest 的合成参数
（期望标签/低音/时间窗），也重新读取写出的 WAV 与切样文件核对帧数和首尾夹取；
`tests/check_segment_js.mjs` 还用 Node 加载报告内联的同构分段器
（`chordlab/web/segment.js`）对同一份 `frame_trace.json` 复算，确认浏览器滑块逻辑
与 Python 权威结果一致（17 段、转位低音 C3/E3/G3）。

## 目录结构

```
chordlab/
  notes.py        音名/MIDI/调音参考（A4=440 + cents 偏移）
  fft.py          纯 Python radix-2 FFT
  wavio.py        16-bit PCM mono WAV 读写、留量切样与夹取报告
  dsp.py          分帧、谱峰→音高、基音追踪、泛音否决、音名证据
  chords.py       24 三和弦模板、余弦评分、候选/音名排序
  segment.py      平滑/投票/最短稳定/证据累计/四类分组（权威实现）
  synth.py        合成键盘小样与 manifest
  analyze.py      分析编排
  export.py       CSV/JSON/轨迹/切样与清单
  report.py       HTML 报告生成（内联 web/ 资源）
  cli.py          demo / analyze / verify 命令行
  web/segment.js  segment.py 的同构 JS 移植（报告滑块 + Node parity）
  web/app.js      报告交互（滑块重分段、时间轴、帧表、区段试听）
  web/styles.css  报告样式
tests/
  test_chordlab.py          单元 + 端到端测试
  check_segment_js.mjs      Node 侧 JS 分段器 parity 校验
scripts/check.sh            一键自检
samples/                    demo 产物（运行 demo 后生成，已在 .gitignore 思路中）
output/                     分析/复核产物（运行后生成）
```

## 定位与局限

- 这是**初标辅助**：候选、分差、置信提示和试听片段用于排练人员快速核听，最终和弦以人耳为准。
- 模型覆盖 12 根音的大三/小三与「无和弦」；七和弦、挂留、加音、旋律低音与复杂织体不在标签集内，
  会落入证据不足/近似候选或给出最近三和弦，需要人工修正。
- 基音追踪假设键盘音有可分辨的基频谱峰；极低音区（< C2）或强失真/混响素材可能降低低音一致性，
  报告中的低音一致率与提示可帮助判断可信度。
- 分段边界精度为帧跳量级（默认约 47 ms，另有窗长拖尾）；切样留量用于覆盖起奏/释放，
  精确到音符边界的校对请结合报告时间轴与切样试听。

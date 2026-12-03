# midi_slicer — 本地 MIDI 练习轨分段工具

从标准 MIDI（格式 0/1，节拍刻度 PPQ）练习轨中按刻度区间剪出可独立回放核对的片段。
纯 Python 标准库实现，**无第三方依赖、不联网、不修改源文件**。

## 它解决的问题

采样音色录制时，一条 MIDI 练习轨要切成几段独立演奏文件，但：

- 切点可能踩着一组**长音或延音踏板**——片段开头必须恢复各声道仍有效的音色、音量、
  踏板和在响音符（包括**已经松键但被踏板保持**的音）；
- 终点可能在**音还没收完**（甚至松键恰好落在终点刻度）——片段片尾要补足音符与踏板
  的结束事件，使导出的 MIDI 能独立播放；
- 同声道同音高可能**松键前再次按下**——需要一条固定、可核对的配对规则；
- 多轨文件里节拍信息（速度/拍号）与演奏数据分轨，未选声道要能排除；
- 不支持的计时方式或残缺事件必须给出明确诊断。

## 快速开始

```bash
# 在仓库根目录执行 (会生成素材 -> 切片 -> 69 项独立复核 -> 14 个单元测试 -> WAV 预览 -> 诊断样例)
bash run_demo.sh
```

产物在 `midi_slicer/examples/`：

| 路径 | 内容 |
| --- | --- |
| `fixture_practice.mid` | 覆盖全部检查点的多轨 Type-1 素材（480 PPQ，3 条 MTrk：Conductor / Piano ch1 / Bass ch2） |
| `fixture_type0.mid` | 同一内容合并单轨的 Type-0 版本 |
| `segments.json` | 4 段切片计划（含每个检查点说明与期望时长） |
| `output/01_*.mid` / `*.checklist.md` | 4 个片段的 MIDI 与中文事件核对单 |
| `output/report.json` | 全部片段的机器可读报告（事件、配对、快照、诊断、自检） |
| `wav/*.wav` | 用内置简易合成器渲染的预览音频，可 `afplay xxx.wav` 直接回放 |
| `diagnostics/bad_*.mid`、`unmatched_release.mid`、`diagnostic_log.txt` | 诊断素材与实际诊断输出 |

## 命令行用法

所有命令均在**仓库根目录**运行（包目录为 `midi_slicer/`）。也可以用根目录启动器
`python3 midi_slicer.py <命令>`（与 `python3 -m midi_slicer.cli <命令>` 等价，
且可从任意工作目录调用）。

### 查看文件结构与速度图

```bash
python3 -m midi_slicer.cli info midi_slicer/examples/fixture_practice.mid
```

输出格式、PPQ、音轨、声道、速度点、音符实例数与诊断。

### 按区间切片（命令行直接给区间）

```bash
python3 -m midi_slicer.cli cut song.mid \
  --outdir out/ \
  --segment 01_intro:480:2400 \
  --segment 02_theme:1680:3360 \
  --channels 1,2          # 可选: 只保留 MIDI 声道 1、2 (1..16 惯例编号)
  --strict                 # 可选: 有警告/自检问题时退出码 3
```

区间语法 `名称:START_TICK:END_TICK`，刻度为 PPQ tick 整数，**含起点、不含终点**。
例如 PPQ=480 时，第 2 小节第 1 拍（4/4）的刻度是 `480*4 = 1920`；把"拍"换算成
tick：`tick = 拍数 × PPQ`（拍数从 0 起算）。

### 用计划文件切多段

```bash
python3 -m midi_slicer.cli cut midi_slicer/examples/fixture_practice.mid \
  --plan midi_slicer/examples/segments.json \
  --outdir midi_slicer/examples/output
```

`segments.json` 格式：

```json
{
  "segments": [
    {"name": "01_cross_start_pedal", "start": 480, "end": 2400,
     "channels": null, "purpose": "跨起点踏板 + 变速点 + 片尾松键"}
  ]
}
```

`channels` 用 MIDI 1-based 声道号；`null` 或省略表示全部声道。命令行 `--channels`
会覆盖计划中的声道设置。

退出码：`0` 成功（可能有 warning）；`2` 用法错误或文件无法解析/计时方式不支持；
`3` 仅在 `--strict` 且存在警告或自检失败时。

### 复核与试听

```bash
python3 -m midi_slicer.verify --output-dir midi_slicer/examples/output
python3 -m midi_slicer.wav_preview midi_slicer/examples/output/*.mid --outdir wav/
```

## 核心语义（固定规则，核对单中同样复述）

1. **刻度与时间**：输出片段从 tick 0 开始，源事件映射为 `tick - start`，区间内的
   tempo 事件原样平移保留；实际时长由速度图对 `[start, end)` 积分得到
   （`秒 = Σ Δtick/PPQ × us_per_quarter/1e6`），核对单与 `report.json` 给出秒数和
   分段 BPM。
2. **FIFO 固定配对**：同一 `(声道, 音高)` 上，每次 Note Off（或 velocity=0 的
   Note On）闭合**最早按下且尚未闭合**的 Note On。松键前再次按下会形成两个排队
   实例，配对表逐对列出 on/off 的输出次序号、刻度与来源（源/补）。不同声道状态
   完全独立，即使音高相同也互不干扰。
3. **踏板模型**：CC64 以 64 为阈值（`>=64` 踩下）。松键时踏板踩下 → 该实例进入
   踏板保持；之后第一次 CC64<64 抬起时释放整组保持音。同刻度事件按全局次序
   `(tick, MTrk 序号, 轨内顺序)` 依次改变状态。
4. **开头恢复（输出 tick=0，全部标记 `boundary`）**：
   - 各保留声道在起点刻度**之前**的最后状态：CC 快照（按 CC 号升序，含 CC0/32
     库选择、CC7 音量、CC10/11、CC64 踏板等 0–119 号连续控制器）与 Program
     （音色，附 GM 名称）；
   - 起点仍在响的每个音符补恢复 Note On（原力度）：
     - 键仍按下的实例 → 只补 Note On，区间内的原松键事件自然与之配对；
     - 已松键但由踏板保持的实例 → 补 Note On **并在同刻补一个 Note Off**，配合
       恢复的踏板状态，使播放器按踏板逻辑在源踏板抬起时刻（区间内的原 CC64 事件）
       正确收声；
   - 若起点刻度本身没有 tempo 事件，补一条当前生效速度作为开头速度快照。
   - 起点刻度 `A` 上的源事件属于片段（含起点），排在边界恢复块之后执行。
5. **片尾补足（输出 tick = 片段长度 D）**：
   - 终点 `B`（不含）之前仍未配对的松键对应实例（含松键恰好落在 `B` 的情况）→
     补 Note Off；若源松键就在 `B`，补事件镜像其力度并在报告中链接源事件 ID；
   - 终点时踏板仍踩下的声道 → 补 CC64=0；
   - 终点刻度 `B` 上被排除的源事件单列在核对单第 4 节，与片尾补事件一一对应。
6. **同刻次序**：导出为 Type-1，输出音轨顺序为
   `边界合成轨(第 0 轨) → 保留的源轨(按原 MTrk 顺序)`；全局执行次序键为
   `(输出 tick, 输出音轨序号, 轨内顺序)`，核对单的 `#` 列即该次序，报告配对表
   引用次序号。
7. **节拍与演奏分离**：tempo/拍号等 meta 事件始终随其源轨保留（不受声道过滤
   影响）；声道过滤只丢弃指定声道的通道事件；只含被过滤声道的演奏轨整体不输出，
   轨名在保留轨上以边界事件重建。
8. **源文件只读**：以 `rb` 打开、计算 SHA256 写入报告；输出路径若与源文件相同会
   直接报错拒绝覆盖。

## 检查点素材与预期

`fixture.py` 的设计刻度（`segments.json` 的 `scenario_ticks` 为单一事实来源）：

| 检查点 | 素材中的位置（PPQ=480） | 由哪个片段验证 |
| --- | --- | --- |
| 变速点 | conductor：tick 1920 → 80 BPM、2880 → 100 BPM、3840 → 120 BPM | 01（@1440）、02（@240/@1200）、03/04（@1920/@2880） |
| 跨起点踏板 | A=480；踏板 240 踩下，C4(t60) 在 360 松键被保持，1440 抬起；D4(t62) 120 按住至 2160 | 01 |
| 同音重复按下 | G4(t67)：720 按 v70、960 再按 v100、1200/1560 结束（FIFO 跨度 480/600 tick）；A3(t57)：2520/2700 按、2880/3060 结束 | 01（G4）、02（A3） |
| 恰好落在片尾的松键 | F4 松键 @2400 = 片段01 右端；B4 松键 @3360 = 片段02 右端；终止和弦 C5/E5/G5 与踏板抬起 @3840 = 片段03/04 右端；贝斯 F2@3360、G2@3840 | 01/02/03/04 |
| 多轨与声道排除 | Conductor（无通道）+ Piano=MIDI ch1 + Bass=MIDI ch2；片段 03 只留 ch1、04 只留 ch2 | 03、04（verify 断言输出声道集合） |

四个演示片段的实际时长（速度图积分，`verify.py` 逐段断言）：
`01 = 2.250s`、`02 = 2.350s`、`03 = 4.700s`、`04 = 4.700s`。

## 核对单与报告

每个片段写出：

- `<name>.mid`：可直接导入 DAW / MIDI 播放器的 Type-1 文件；
- `<name>.checklist.md`：中文事件核对单，含截取参数与时长、速度分段、诊断、
  开头状态快照与音符实例表、片尾补足与终点排除事件、**按执行次序的完整事件表
  （`源`/`补` 徽章 + 原因 + 源定位 `t<track>#<seq>`）**、输出流 FIFO 配对表、
  自洽性自检；
- `report.json`：全部片段的结构化数据（事件行、配对、快照、诊断、自检、源文件
  SHA256），可供二次工具链消费。

## 诊断码

| 代码 | 级别 | 含义与处理 |
| --- | --- | --- |
| `MIDI-PARSE` | 错误（退出 2） | 非 MIDI、MThd/MTrk 截断、VLQ 超长、事件数据不完整/越界等，带文件/轨/偏移 |
| `MIDI-TIMING` | 错误（退出 2） | SMPTE 时间码刻度（报告帧率与 ticks/帧）或格式 2 等不支持的计时/格式 |
| `source-chunk` | 警告 | 未知块、头声明轨数与实际不符等 |
| `unmatched-release` | 警告 | 松键时 FIFO 队列已空（源事件不完整/不一致）；事件仍如实导出并在核对单中标出 |
| `open-notes-at-eof` | 信息 | 源文件结束时仍有未松键音符；切到它们时片尾自动补足 |
| `bad-tempo` / `tempo-conflict` | 警告/信息 | 非法速度值兜底 120 BPM；同刻不同速度按全局次序后者生效 |
| `selected-channel-silent` | 信息 | 指定保留的声道在源中没有事件 |

解析类错误发生在写出之前，不会产生半成品；任何情况下源文件都不会被写入。

## 作为 Python 库使用

```python
from midi_slicer.engine import SegmentSpec, run_cut

report = run_cut(
    "practice.mid",
    [
        SegmentSpec("seg_a", start=480, end=2400),                 # 全部声道
        SegmentSpec("seg_b", start=1680, end=3360,
                    channels=frozenset({0})),                       # 仅 MIDI ch1 (0-based)
    ],
    outdir="out/",
)
for seg in report["segments"]:
    print(seg["name"], seg["duration_seconds"], seg["output_midi"])
```

也可以用 `analyze_file(path)` 只做分析（结构、速度图、配对实例、诊断）。

## 验证

```bash
python3 -m unittest midi_slicer.tests -v   # 14 个测试: VLQ/解析、FIFO、踏板、边界、诊断、CLI 端到端
python3 -m midi_slicer.verify              # 对 examples/output 的 69 项断言
bash run_demo.sh                           # 一键重建全部示例并跑全部验证
```

测试覆盖：VLQ 往返、Type-0/1 解析与切片、同音重复 FIFO（轨内与跨起点）、
跨起点踏板保持编码、片尾精确松键镜像力度、SMPTE/格式 2/截断诊断、孤立松键
警告且可导出、源文件哈希不变与覆盖保护、CLI+计划+复核的端到端链路。

## 限制与取舍

- 仅支持 PPQ 节拍刻度的 MIDI 格式 0/1；SMPTE 与格式 2 给出明确诊断而非静默错误。
- 配对规则固定为 FIFO（题面要求"固定配对规则"）；不提供 LIFO 选项，避免同一素材
  出现两套解释。规则在报告、核对单与本文档中完全公开。
- 不模拟合成器包络/Release 尾音；MIDI 本身只表达事件，片段"实际时长"指刻度时间
  经速度图换算的时长（WAV 预览额外加了固定释放尾）。
- `wav_preview.py` 是核对用的极简加法合成器（非音色还原）；正式回放请用 DAW 或
  任意 MIDI 播放器打开 `.mid`。

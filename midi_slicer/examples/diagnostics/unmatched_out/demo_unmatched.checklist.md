# 事件核对单 — demo_unmatched

## 1. 截取与时长

| 项目 | 值 |
| --- | --- |
| 源文件 | `midi_slicer/examples/diagnostics/unmatched_release.mid` |
| 源文件 SHA256 | `f070edfb446421eddf4c42bbe3b37697d3f3ad762c4d8d9522bb22c884d052cf` |
| 节拍刻度 PPQ | 480 |
| 输入区间 (含起点/不含终点) | tick [0, 960) |
| 片段长度 | 960 tick = 2.0000 拍 |
| 包含声道 (MIDI 1-based) | 1 |
| **实际时长 (速度图积分)** | **1.000 秒** |
| 配对规则 | 同声道同音高 FIFO (最早按下与最早结束配对), 声道间互不干扰 |

片段内速度变化 (输出刻度):

| 输出起点 tick | 源刻度 | 速度 | us/四分音符 |
| --- | --- | --- | --- |
| @0 | 源 tick 0 | 120.000 BPM | 500000 |

同刻执行次序: 按 (输出刻度 tick, 输出音轨序号, 轨内顺序) 排序; 边界合成轨为第 0 轨, 同刻度时边界事件先于源事件; 跨源音轨同刻度按 MTrk 在源文件中的先后, 轨内按事件顺序。

## 2. 诊断信息

| 级别 | 代码 | 说明 | 位置 |
| --- | --- | --- | --- |
| warning | unmatched-release | 声道 MIDI 1 C4 出现松键但没有 未配对的按下事件 (FIFO 队列已空); 该结束事件被忽略, 请核对源文件事件完整性 | midi_slicer/examples/diagnostics/unmatched_release.mid t0#1 tick=0 |

## 3. 片段开头状态恢复 (边界补事件, 输出 tick=0)

### MIDI 声道 1

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 起点刻度之前无 Program 状态 (若 Program 恰在起点 A, 则作为源事件保留在输出 tick=0) |
| 控制器快照 | 起点刻度之前无控制器状态 (起点同刻的 CC 事件按源事件保留在 tick=0) |
| 起点踏板 CC64 | 抬起 (<64/无事件) |

该声道在起点没有仍在响的音符。

## 4. 片尾补足事件 (输出 tick = 片段长度)

片尾无需补足 (所有音符与踏板在区间内已自然结束)。

## 5. 事件核对单 (按输出执行次序)

来源列: **源** = 源文件原有事件平移; **补** = 工具在片段边界补出的事件。

| # | 输出tick | 拍位 | 输出音轨 | 来源 | 补事件原因 | 事件描述 | 数值 | 源定位 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0.000 | boundary | **补** | track-name | 边界合成轨名 boundary:demo_unmatched |  | — |
| 2 | 0 | 0.000 | boundary | **补** | head-tempo-default | 开头恢复速度=120.0 BPM (500000 us/四分, 源自 tick<=0 的最后速度事件) |  | — |
| 3 | 0 | 0.000 | src-track0:unmatched-demo | **补** | track-name | 【边界补事件】输出音轨名=unmatched-demo (源自源 MTrk#0 名称) |  | — |
| 4 | 0 | 0.000 | src-track0:unmatched-demo | 源 |  | Note Off 声道1 C4 (pitch=60) 松键力度=64 | vel=64 | t0@0#1 |
| 5 | 0 | 0.000 | src-track0:unmatched-demo | 源 |  | Note On  声道1 C5 (pitch=72) 力度=80 | vel=80 | t0@0#2 |
| 6 | 480 | 1.000 | src-track0:unmatched-demo | 源 |  | Note Off 声道1 C5 (pitch=72) 松键力度=64 | vel=64 | t480@0#3 |

## 6. 输出流 FIFO 配对表 (固定配对规则的执行结果)

| 配对 | 声道/音高 | Note On | Note Off | 持续 tick |
| --- | --- | --- | --- | --- |
| 1 | ch1 C5 | #5@t0 (源) | #6@t480 (源) | 480 |

**警告: 输出中存在未匹配的松键:**

| 次序# | 声道 | 音高 | tick | 原因 |
| --- | --- | --- | --- | --- |
| 4 | 1 | C4 | 0 | source-event |

## 7. 独立播放自洽性自检

- ❌ **输出所有 Note On 均有配对结束 (FIFO)**: 1 个松键未匹配: [{'order': 4, 'channel': 1, 'pitch': 60, 'note': 'C4', 'output_tick': 0, 'reason': 'source-event'}]
- ✅ **片段片尾所有声道踏板均已抬起 (CC64<64)**: 全部抬起
- ✅ **事件刻度均在 [0, 片段长度] 内**: 最大事件刻度 480 <= 960
- ✅ **边界补事件已标注 provenance=boundary**: 边界补事件 3 条; 源事件 3 条

---
本核对单由 `midi_slicer` 本地生成; 源文件以只读方式打开, 未被修改。

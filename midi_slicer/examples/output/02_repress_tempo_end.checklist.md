# 事件核对单 — 02_repress_tempo_end

**片段用途/检查点**: A3 同音重复按下(FIFO) + 2880 变速点 + 恰在片尾 3360 的 B4 松键 + 贝斯同区间事件

## 1. 截取与时长

| 项目 | 值 |
| --- | --- |
| 源文件 | `midi_slicer/examples/fixture_practice.mid` |
| 源文件 SHA256 | `7ac487ff3c20f37f9f7a0d6f7b1ed8c5666c2d045587524ef8352cff34201723` |
| 节拍刻度 PPQ | 480 |
| 输入区间 (含起点/不含终点) | tick [1680, 3360) |
| 片段长度 | 1680 tick = 3.5000 拍 |
| 包含声道 (MIDI 1-based) | 1, 2 |
| **实际时长 (速度图积分)** | **2.350 秒** |
| 配对规则 | 同声道同音高 FIFO (最早按下与最早结束配对), 声道间互不干扰 |

片段内速度变化 (输出刻度):

| 输出起点 tick | 源刻度 | 速度 | us/四分音符 |
| --- | --- | --- | --- |
| @0 | 源 tick 1680 | 120.000 BPM | 500000 |
| @240 | 源 tick 1920 | 80.000 BPM | 750000 |
| @1200 | 源 tick 2880 | 100.000 BPM | 600000 |

同刻执行次序: 按 (输出刻度 tick, 输出音轨序号, 轨内顺序) 排序; 边界合成轨为第 0 轨, 同刻度时边界事件先于源事件; 跨源音轨同刻度按 MTrk 在源文件中的先后, 轨内按事件顺序。

## 2. 诊断信息

无诊断 (解析与事件完整性检查通过)。

## 3. 片段开头状态恢复 (边界补事件, 输出 tick=0)

### MIDI 声道 1

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 1 Acoustic Grand Piano |
| 控制器快照 | CC7=100(Volume (音量)), CC10=64(Pan (声像)), CC11=112(Expression (表情)), CC64=0(Sustain Pedal (延音踏板)) |
| 起点踏板 CC64 | 抬起 (<64/无事件) |

| 实例ID | 音高 | 力度 | 源按下 tick | 开头状态 | 配对松键 tick | 踏板释放 tick |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | D4 | 80 | 120 | 键仍按下 → 仅补 Note On | 2160 | — |

### MIDI 声道 2

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 33 Acoustic Bass |
| 控制器快照 | CC7=90(Volume (音量)) |
| 起点踏板 CC64 | 抬起 (<64/无事件) |

该声道在起点没有仍在响的音符。

## 4. 片尾补足事件 (输出 tick = 片段长度)

| 类型 | 声道 | 音高/控制器 | 输出 tick | 力度/值 | 关联实例 | 镜像的源事件 |
| --- | --- | --- | --- | --- | --- | --- |
| note-off | 1 | B4 | 1680 | 70 | 13 | t1#24 |
| note-off | 2 | F2 | 1680 | 64 | 12 | t2#10 |

恰好落在终点 tick=3360 、因区间右端点不含而未复制进片段的源事件 (其效果由上面的片尾补事件承接):

| 源事件ID | 源轨 | 声道 | 事件 |
| --- | --- | --- | --- |
| t1#24 | 1 | 1 | Note Off 声道1 B4 (pitch=71) 松键力度=70 |
| t2#10 | 2 | 2 | Note Off 声道2 F2 (pitch=41) 松键力度=64 |

## 5. 事件核对单 (按输出执行次序)

来源列: **源** = 源文件原有事件平移; **补** = 工具在片段边界补出的事件。

| # | 输出tick | 拍位 | 输出音轨 | 来源 | 补事件原因 | 事件描述 | 数值 | 源定位 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0.000 | boundary | **补** | track-name | 边界合成轨名 boundary:02_repress_tempo_end |  | — |
| 2 | 0 | 0.000 | boundary | **补** | head-tempo-snapshot | 开头恢复速度=120.0 BPM (500000 us/四分, 源自 tick<=1680 的最后速度事件) |  | — |
| 3 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Volume (音量) = 100 (取源 tick<1680 的最后值) | CC7=100 | — |
| 4 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Pan (声像) = 64 (取源 tick<1680 的最后值) | CC10=64 | — |
| 5 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Expression (表情) = 112 (取源 tick<1680 的最后值) | CC11=112 | — |
| 6 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Sustain Pedal (延音踏板) = 0 (取源 tick<1680 的最后值) | CC64=0 | — |
| 7 | 0 | 0.000 | boundary | **补** | head-state-program | 【开头恢复】声道1 音色 Program=1 Acoustic Grand Piano | P=1 | — |
| 8 | 0 | 0.000 | boundary | **补** | head-restore-note | 【开头恢复】声道1 D4 响起 力度=80 (源按下 tick=120, 键仍按下) | vel=80 | — |
| 9 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道2 Volume (音量) = 90 (取源 tick<1680 的最后值) | CC7=90 | — |
| 10 | 0 | 0.000 | boundary | **补** | head-state-program | 【开头恢复】声道2 音色 Program=33 Acoustic Bass | P=33 | — |
| 11 | 0 | 0.000 | src-track0:Conductor (tempo/time) | **补** | track-name | 【边界补事件】输出音轨名=Conductor (tempo/time) (源自源 MTrk#0 名称) |  | — |
| 12 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | **补** | track-name | 【边界补事件】输出音轨名=Piano (MIDI ch1) (源自源 MTrk#1 名称) |  | — |
| 13 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 F4 (pitch=65) 力度=88 | vel=88 | t1680@1#14 |
| 14 | 0 | 0.000 | src-track2:Bass (MIDI ch2) | **补** | track-name | 【边界补事件】输出音轨名=Bass (MIDI ch2) (源自源 MTrk#2 名称) |  | — |
| 15 | 240 | 0.500 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=80.0 BPM (750000 us/四分) |  | t1920@0#3 |
| 16 | 240 | 0.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 E4 (pitch=64) 力度=95 | vel=95 | t1920@1#15 |
| 17 | 240 | 0.500 | src-track2:Bass (MIDI ch2) | 源 |  | Note On  声道2 A1 (pitch=33) 力度=100 | vel=100 | t1920@2#7 |
| 18 | 480 | 1.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 D4 (pitch=62) 松键力度=66 | vel=66 | t2160@1#16 |
| 19 | 480 | 1.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 E4 (pitch=64) 松键力度=64 | vel=64 | t2160@1#17 |
| 20 | 720 | 1.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 F4 (pitch=65) 松键力度=72 | vel=72 | t2400@1#18 |
| 21 | 720 | 1.500 | src-track2:Bass (MIDI ch2) | 源 |  | Note Off 声道2 A1 (pitch=33) 松键力度=64 | vel=64 | t2400@2#8 |
| 22 | 840 | 1.750 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 A3 (pitch=57) 力度=75 | vel=75 | t2520@1#19 |
| 23 | 1020 | 2.125 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 A3 (pitch=57) 力度=95 | vel=95 | t2700@1#20 |
| 24 | 1200 | 2.500 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=100.0 BPM (600000 us/四分) |  | t2880@0#4 |
| 25 | 1200 | 2.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 A3 (pitch=57) 松键力度=60 | vel=60 | t2880@1#21 |
| 26 | 1200 | 2.500 | src-track2:Bass (MIDI ch2) | 源 |  | Note On  声道2 F2 (pitch=41) 力度=95 | vel=95 | t2880@2#9 |
| 27 | 1380 | 2.875 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 A3 (pitch=57) 松键力度=64 | vel=64 | t3060@1#22 |
| 28 | 1440 | 3.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 B4 (pitch=71) 力度=85 | vel=85 | t3120@1#23 |
| 29 | 1680 | 3.500 | boundary | **补** | tail-close-note | 【片尾补足】声道1 B4 结束 力度=70 (终点 tick=3360 不含; 实例源按下 tick=3120, 源松键恰好落在终点 3360 (t1#24)) | vel=70 | — |
| 30 | 1680 | 3.500 | boundary | **补** | tail-close-note | 【片尾补足】声道2 F2 结束 力度=64 (终点 tick=3360 不含; 实例源按下 tick=2880, 源松键恰好落在终点 3360 (t2#10)) | vel=64 | — |

## 6. 输出流 FIFO 配对表 (固定配对规则的执行结果)

| 配对 | 声道/音高 | Note On | Note Off | 持续 tick |
| --- | --- | --- | --- | --- |
| 1 | ch1 D4 | #8@t0 (补) | #18@t480 (源) | 480 |
| 2 | ch1 E4 | #16@t240 (源) | #19@t480 (源) | 240 |
| 3 | ch1 F4 | #13@t0 (源) | #20@t720 (源) | 720 |
| 4 | ch2 A1 | #17@t240 (源) | #21@t720 (源) | 480 |
| 5 | ch1 A3 | #22@t840 (源) | #25@t1200 (源) | 360 |
| 6 | ch1 A3 | #23@t1020 (源) | #27@t1380 (源) | 360 |
| 7 | ch1 B4 | #28@t1440 (源) | #29@t1680 (补) | 240 |
| 8 | ch2 F2 | #26@t1200 (源) | #30@t1680 (补) | 480 |

## 7. 独立播放自洽性自检

- ✅ **输出所有 Note On 均有配对结束 (FIFO)**: 8 对音符全部闭合
- ✅ **片段片尾所有声道踏板均已抬起 (CC64<64)**: 全部抬起
- ✅ **事件刻度均在 [0, 片段长度] 内**: 最大事件刻度 1680 <= 1680
- ✅ **边界补事件已标注 provenance=boundary**: 边界补事件 15 条; 源事件 15 条

---
本核对单由 `midi_slicer` 本地生成; 源文件以只读方式打开, 未被修改。

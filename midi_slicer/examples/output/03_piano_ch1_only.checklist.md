# 事件核对单 — 03_piano_ch1_only

**片段用途/检查点**: 只保留 MIDI 声道 1 (钢琴), 排除 MIDI 声道 2 (贝斯); 片尾和弦与踏板恰好落在 3840

## 1. 截取与时长

| 项目 | 值 |
| --- | --- |
| 源文件 | `midi_slicer/examples/fixture_practice.mid` |
| 源文件 SHA256 | `7ac487ff3c20f37f9f7a0d6f7b1ed8c5666c2d045587524ef8352cff34201723` |
| 节拍刻度 PPQ | 480 |
| 输入区间 (含起点/不含终点) | tick [0, 3840) |
| 片段长度 | 3840 tick = 8.0000 拍 |
| 包含声道 (MIDI 1-based) | 1 |
| **实际时长 (速度图积分)** | **4.700 秒** |
| 配对规则 | 同声道同音高 FIFO (最早按下与最早结束配对), 声道间互不干扰 |

片段内速度变化 (输出刻度):

| 输出起点 tick | 源刻度 | 速度 | us/四分音符 |
| --- | --- | --- | --- |
| @0 | 源 tick 0 | 120.000 BPM | 500000 |
| @1920 | 源 tick 1920 | 80.000 BPM | 750000 |
| @2880 | 源 tick 2880 | 100.000 BPM | 600000 |

同刻执行次序: 按 (输出刻度 tick, 输出音轨序号, 轨内顺序) 排序; 边界合成轨为第 0 轨, 同刻度时边界事件先于源事件; 跨源音轨同刻度按 MTrk 在源文件中的先后, 轨内按事件顺序。

## 2. 诊断信息

无诊断 (解析与事件完整性检查通过)。

## 3. 片段开头状态恢复 (边界补事件, 输出 tick=0)

### MIDI 声道 1

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 起点刻度之前无 Program 状态 (若 Program 恰在起点 A, 则作为源事件保留在输出 tick=0) |
| 控制器快照 | 起点刻度之前无控制器状态 (起点同刻的 CC 事件按源事件保留在 tick=0) |
| 起点踏板 CC64 | 抬起 (<64/无事件) |

该声道在起点没有仍在响的音符。

## 4. 片尾补足事件 (输出 tick = 片段长度)

| 类型 | 声道 | 音高/控制器 | 输出 tick | 力度/值 | 关联实例 | 镜像的源事件 |
| --- | --- | --- | --- | --- | --- | --- |
| note-off | 1 | C5 | 3840 | 68 | 14 | t1#29 |
| note-off | 1 | E5 | 3840 | 66 | 15 | t1#30 |
| note-off | 1 | G5 | 3840 | 64 | 16 | t1#31 |
| pedal-off | 1 | CC64 | 3840 | 0 | — | — |

恰好落在终点 tick=3840 、因区间右端点不含而未复制进片段的源事件 (其效果由上面的片尾补事件承接):

| 源事件ID | 源轨 | 声道 | 事件 |
| --- | --- | --- | --- |
| t0#5 | 0 | — | Tempo    速度=120.0 BPM (500000 us/四分) |
| t1#29 | 1 | 1 | Note Off 声道1 C5 (pitch=72) 松键力度=68 |
| t1#30 | 1 | 1 | Note Off 声道1 E5 (pitch=76) 松键力度=66 |
| t1#31 | 1 | 1 | Note Off 声道1 G5 (pitch=79) 松键力度=64 |
| t1#32 | 1 | 1 | CC       声道1 Sustain Pedal (延音踏板) = 0 |

## 5. 事件核对单 (按输出执行次序)

来源列: **源** = 源文件原有事件平移; **补** = 工具在片段边界补出的事件。

| # | 输出tick | 拍位 | 输出音轨 | 来源 | 补事件原因 | 事件描述 | 数值 | 源定位 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0.000 | boundary | **补** | track-name | 边界合成轨名 boundary:03_piano_ch1_only |  | — |
| 2 | 0 | 0.000 | src-track0:Conductor (tempo/time) | **补** | track-name | 【边界补事件】输出音轨名=Conductor (tempo/time) (源自源 MTrk#0 名称) |  | — |
| 3 | 0 | 0.000 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=120.0 BPM (500000 us/四分) |  | t0@0#1 |
| 4 | 0 | 0.000 | src-track0:Conductor (tempo/time) | 源 |  | TimeSig  拍号=4/4 (metronome=24 ticks/32) |  | t0@0#2 |
| 5 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | **补** | track-name | 【边界补事件】输出音轨名=Piano (MIDI ch1) (源自源 MTrk#1 名称) |  | — |
| 6 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | Program  声道1 音色=1 Acoustic Grand Piano | P=1 | t0@1#1 |
| 7 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Volume (音量) = 100 | CC7=100 | t0@1#2 |
| 8 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Expression (表情) = 112 | CC11=112 | t0@1#3 |
| 9 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Pan (声像) = 64 | CC10=64 | t0@1#4 |
| 10 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 C4 (pitch=60) 力度=92 | vel=92 | t0@1#5 |
| 11 | 120 | 0.250 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 D4 (pitch=62) 力度=80 | vel=80 | t120@1#6 |
| 12 | 240 | 0.500 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Sustain Pedal (延音踏板) = 127 | CC64=127 | t240@1#7 |
| 13 | 360 | 0.750 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 C4 (pitch=60) 松键力度=64 | vel=64 | t360@1#8 |
| 14 | 720 | 1.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 G4 (pitch=67) 力度=70 | vel=70 | t720@1#9 |
| 15 | 960 | 2.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 G4 (pitch=67) 力度=100 | vel=100 | t960@1#10 |
| 16 | 1200 | 2.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 G4 (pitch=67) 松键力度=60 | vel=60 | t1200@1#11 |
| 17 | 1440 | 3.000 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Sustain Pedal (延音踏板) = 0 | CC64=0 | t1440@1#12 |
| 18 | 1560 | 3.250 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 G4 (pitch=67) 松键力度=64 | vel=64 | t1560@1#13 |
| 19 | 1680 | 3.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 F4 (pitch=65) 力度=88 | vel=88 | t1680@1#14 |
| 20 | 1920 | 4.000 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=80.0 BPM (750000 us/四分) |  | t1920@0#3 |
| 21 | 1920 | 4.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 E4 (pitch=64) 力度=95 | vel=95 | t1920@1#15 |
| 22 | 2160 | 4.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 D4 (pitch=62) 松键力度=66 | vel=66 | t2160@1#16 |
| 23 | 2160 | 4.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 E4 (pitch=64) 松键力度=64 | vel=64 | t2160@1#17 |
| 24 | 2400 | 5.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 F4 (pitch=65) 松键力度=72 | vel=72 | t2400@1#18 |
| 25 | 2520 | 5.250 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 A3 (pitch=57) 力度=75 | vel=75 | t2520@1#19 |
| 26 | 2700 | 5.625 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 A3 (pitch=57) 力度=95 | vel=95 | t2700@1#20 |
| 27 | 2880 | 6.000 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=100.0 BPM (600000 us/四分) |  | t2880@0#4 |
| 28 | 2880 | 6.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 A3 (pitch=57) 松键力度=60 | vel=60 | t2880@1#21 |
| 29 | 3060 | 6.375 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 A3 (pitch=57) 松键力度=64 | vel=64 | t3060@1#22 |
| 30 | 3120 | 6.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 B4 (pitch=71) 力度=85 | vel=85 | t3120@1#23 |
| 31 | 3360 | 7.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 B4 (pitch=71) 松键力度=70 | vel=70 | t3360@1#24 |
| 32 | 3600 | 7.500 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Sustain Pedal (延音踏板) = 127 | CC64=127 | t3600@1#25 |
| 33 | 3600 | 7.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 C5 (pitch=72) 力度=90 | vel=90 | t3600@1#26 |
| 34 | 3600 | 7.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 E5 (pitch=76) 力度=85 | vel=85 | t3600@1#27 |
| 35 | 3600 | 7.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 G5 (pitch=79) 力度=80 | vel=80 | t3600@1#28 |
| 36 | 3840 | 8.000 | boundary | **补** | tail-close-note | 【片尾补足】声道1 C5 结束 力度=68 (终点 tick=3840 不含; 实例源按下 tick=3600, 源松键恰好落在终点 3840 (t1#29)) | vel=68 | — |
| 37 | 3840 | 8.000 | boundary | **补** | tail-close-note | 【片尾补足】声道1 E5 结束 力度=66 (终点 tick=3840 不含; 实例源按下 tick=3600, 源松键恰好落在终点 3840 (t1#30)) | vel=66 | — |
| 38 | 3840 | 8.000 | boundary | **补** | tail-close-note | 【片尾补足】声道1 G5 结束 力度=64 (终点 tick=3840 不含; 实例源按下 tick=3600, 源松键恰好落在终点 3840 (t1#31)) | vel=64 | — |
| 39 | 3840 | 8.000 | boundary | **补** | tail-pedal-off | 【片尾补足】声道1 踏板抬起 CC64=0 (终点 tick=3840 时踏板仍踩下) | CC64=0 | — |

## 6. 输出流 FIFO 配对表 (固定配对规则的执行结果)

| 配对 | 声道/音高 | Note On | Note Off | 持续 tick |
| --- | --- | --- | --- | --- |
| 1 | ch1 C4 | #10@t0 (源) | #13@t360 (源) | 360 |
| 2 | ch1 G4 | #14@t720 (源) | #16@t1200 (源) | 480 |
| 3 | ch1 G4 | #15@t960 (源) | #18@t1560 (源) | 600 |
| 4 | ch1 D4 | #11@t120 (源) | #22@t2160 (源) | 2040 |
| 5 | ch1 E4 | #21@t1920 (源) | #23@t2160 (源) | 240 |
| 6 | ch1 F4 | #19@t1680 (源) | #24@t2400 (源) | 720 |
| 7 | ch1 A3 | #25@t2520 (源) | #28@t2880 (源) | 360 |
| 8 | ch1 A3 | #26@t2700 (源) | #29@t3060 (源) | 360 |
| 9 | ch1 B4 | #30@t3120 (源) | #31@t3360 (源) | 240 |
| 10 | ch1 C5 | #33@t3600 (源) | #36@t3840 (补) | 240 |
| 11 | ch1 E5 | #34@t3600 (源) | #37@t3840 (补) | 240 |
| 12 | ch1 G5 | #35@t3600 (源) | #38@t3840 (补) | 240 |

## 7. 独立播放自洽性自检

- ✅ **输出所有 Note On 均有配对结束 (FIFO)**: 12 对音符全部闭合
- ✅ **片段片尾所有声道踏板均已抬起 (CC64<64)**: 全部抬起
- ✅ **事件刻度均在 [0, 片段长度] 内**: 最大事件刻度 3840 <= 3840
- ✅ **边界补事件已标注 provenance=boundary**: 边界补事件 7 条; 源事件 32 条

---
本核对单由 `midi_slicer` 本地生成; 源文件以只读方式打开, 未被修改。

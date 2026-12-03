# 事件核对单 — 01_cross_start_pedal

**片段用途/检查点**: 跨起点踏板保持的 C4 + 跨起点长音 D4 + tick1920 变速点 + 恰在片尾 2400 的 F4 松键

## 1. 截取与时长

| 项目 | 值 |
| --- | --- |
| 源文件 | `midi_slicer/examples/fixture_practice.mid` |
| 源文件 SHA256 | `7ac487ff3c20f37f9f7a0d6f7b1ed8c5666c2d045587524ef8352cff34201723` |
| 节拍刻度 PPQ | 480 |
| 输入区间 (含起点/不含终点) | tick [480, 2400) |
| 片段长度 | 1920 tick = 4.0000 拍 |
| 包含声道 (MIDI 1-based) | 1, 2 |
| **实际时长 (速度图积分)** | **2.250 秒** |
| 配对规则 | 同声道同音高 FIFO (最早按下与最早结束配对), 声道间互不干扰 |

片段内速度变化 (输出刻度):

| 输出起点 tick | 源刻度 | 速度 | us/四分音符 |
| --- | --- | --- | --- |
| @0 | 源 tick 480 | 120.000 BPM | 500000 |
| @1440 | 源 tick 1920 | 80.000 BPM | 750000 |

同刻执行次序: 按 (输出刻度 tick, 输出音轨序号, 轨内顺序) 排序; 边界合成轨为第 0 轨, 同刻度时边界事件先于源事件; 跨源音轨同刻度按 MTrk 在源文件中的先后, 轨内按事件顺序。

## 2. 诊断信息

无诊断 (解析与事件完整性检查通过)。

## 3. 片段开头状态恢复 (边界补事件, 输出 tick=0)

### MIDI 声道 1

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 1 Acoustic Grand Piano |
| 控制器快照 | CC7=100(Volume (音量)), CC10=64(Pan (声像)), CC11=112(Expression (表情)), CC64=127(Sustain Pedal (延音踏板)) |
| 起点踏板 CC64 | 踩下 (>=64) |

| 实例ID | 音高 | 力度 | 源按下 tick | 开头状态 | 配对松键 tick | 踏板释放 tick |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | C4 | 92 | 0 | 已松键、踏板保持 → 补 Note On + 同刻 Note Off | 360 | 1440 |
| 3 | D4 | 80 | 120 | 键仍按下 → 仅补 Note On | 2160 | — |

### MIDI 声道 2

| 恢复项 | 值 |
| --- | --- |
| 音色 Program | 33 Acoustic Bass |
| 控制器快照 | CC7=90(Volume (音量)) |
| 起点踏板 CC64 | 抬起 (<64/无事件) |

| 实例ID | 音高 | 力度 | 源按下 tick | 开头状态 | 配对松键 tick | 踏板释放 tick |
| --- | --- | --- | --- | --- | --- | --- |
| 2 | A1 | 100 | 0 | 键仍按下, 但配对松键恰好落在起点刻度 A (该源松键作为 tick0 源事件保留) | 480 | — |

## 4. 片尾补足事件 (输出 tick = 片段长度)

| 类型 | 声道 | 音高/控制器 | 输出 tick | 力度/值 | 关联实例 | 镜像的源事件 |
| --- | --- | --- | --- | --- | --- | --- |
| note-off | 1 | F4 | 1920 | 72 | 7 | t1#18 |
| note-off | 2 | A1 | 1920 | 64 | 9 | t2#8 |

恰好落在终点 tick=2400 、因区间右端点不含而未复制进片段的源事件 (其效果由上面的片尾补事件承接):

| 源事件ID | 源轨 | 声道 | 事件 |
| --- | --- | --- | --- |
| t1#18 | 1 | 1 | Note Off 声道1 F4 (pitch=65) 松键力度=72 |
| t2#8 | 2 | 2 | Note Off 声道2 A1 (pitch=33) 松键力度=64 |

## 5. 事件核对单 (按输出执行次序)

来源列: **源** = 源文件原有事件平移; **补** = 工具在片段边界补出的事件。

| # | 输出tick | 拍位 | 输出音轨 | 来源 | 补事件原因 | 事件描述 | 数值 | 源定位 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0.000 | boundary | **补** | track-name | 边界合成轨名 boundary:01_cross_start_pedal |  | — |
| 2 | 0 | 0.000 | boundary | **补** | head-tempo-snapshot | 开头恢复速度=120.0 BPM (500000 us/四分, 源自 tick<=480 的最后速度事件) |  | — |
| 3 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Volume (音量) = 100 (取源 tick<480 的最后值) | CC7=100 | — |
| 4 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Pan (声像) = 64 (取源 tick<480 的最后值) | CC10=64 | — |
| 5 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Expression (表情) = 112 (取源 tick<480 的最后值) | CC11=112 | — |
| 6 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道1 Sustain Pedal (延音踏板) = 127 (取源 tick<480 的最后值) | CC64=127 | — |
| 7 | 0 | 0.000 | boundary | **补** | head-state-program | 【开头恢复】声道1 音色 Program=1 Acoustic Grand Piano | P=1 | — |
| 8 | 0 | 0.000 | boundary | **补** | head-restore-note | 【开头恢复】声道1 C4 响起 力度=92 (源按下 tick=0, 已松键由踏板保持) | vel=92 | — |
| 9 | 0 | 0.000 | boundary | **补** | head-key-release-while-pedal | 【边界补事件】声道1 C4 补出松键 (源松键 tick=360, 当时踏板踩下; 输出中由开头恢复的踏板保持, 待源踏板抬起事件释放) | vel=64 | — |
| 10 | 0 | 0.000 | boundary | **补** | head-restore-note | 【开头恢复】声道1 D4 响起 力度=80 (源按下 tick=120, 键仍按下) | vel=80 | — |
| 11 | 0 | 0.000 | boundary | **补** | head-state-cc | 【开头恢复】声道2 Volume (音量) = 90 (取源 tick<480 的最后值) | CC7=90 | — |
| 12 | 0 | 0.000 | boundary | **补** | head-state-program | 【开头恢复】声道2 音色 Program=33 Acoustic Bass | P=33 | — |
| 13 | 0 | 0.000 | boundary | **补** | head-restore-note | 【开头恢复】声道2 A1 响起 力度=100 (源按下 tick=0, 键仍按下, 其配对松键恰好落在起点刻度 A) | vel=100 | — |
| 14 | 0 | 0.000 | src-track0:Conductor (tempo/time) | **补** | track-name | 【边界补事件】输出音轨名=Conductor (tempo/time) (源自源 MTrk#0 名称) |  | — |
| 15 | 0 | 0.000 | src-track1:Piano (MIDI ch1) | **补** | track-name | 【边界补事件】输出音轨名=Piano (MIDI ch1) (源自源 MTrk#1 名称) |  | — |
| 16 | 0 | 0.000 | src-track2:Bass (MIDI ch2) | **补** | track-name | 【边界补事件】输出音轨名=Bass (MIDI ch2) (源自源 MTrk#2 名称) |  | — |
| 17 | 0 | 0.000 | src-track2:Bass (MIDI ch2) | 源 |  | Note Off 声道2 A1 (pitch=33) 松键力度=64 | vel=64 | t480@2#4 |
| 18 | 240 | 0.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 G4 (pitch=67) 力度=70 | vel=70 | t720@1#9 |
| 19 | 480 | 1.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 G4 (pitch=67) 力度=100 | vel=100 | t960@1#10 |
| 20 | 480 | 1.000 | src-track2:Bass (MIDI ch2) | 源 |  | Note On  声道2 E2 (pitch=40) 力度=95 | vel=95 | t960@2#5 |
| 21 | 720 | 1.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 G4 (pitch=67) 松键力度=60 | vel=60 | t1200@1#11 |
| 22 | 960 | 2.000 | src-track1:Piano (MIDI ch1) | 源 |  | CC       声道1 Sustain Pedal (延音踏板) = 0 | CC64=0 | t1440@1#12 |
| 23 | 960 | 2.000 | src-track2:Bass (MIDI ch2) | 源 |  | Note Off 声道2 E2 (pitch=40) 松键力度=64 | vel=64 | t1440@2#6 |
| 24 | 1080 | 2.250 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 G4 (pitch=67) 松键力度=64 | vel=64 | t1560@1#13 |
| 25 | 1200 | 2.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 F4 (pitch=65) 力度=88 | vel=88 | t1680@1#14 |
| 26 | 1440 | 3.000 | src-track0:Conductor (tempo/time) | 源 |  | Tempo    速度=80.0 BPM (750000 us/四分) |  | t1920@0#3 |
| 27 | 1440 | 3.000 | src-track1:Piano (MIDI ch1) | 源 |  | Note On  声道1 E4 (pitch=64) 力度=95 | vel=95 | t1920@1#15 |
| 28 | 1440 | 3.000 | src-track2:Bass (MIDI ch2) | 源 |  | Note On  声道2 A1 (pitch=33) 力度=100 | vel=100 | t1920@2#7 |
| 29 | 1680 | 3.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 D4 (pitch=62) 松键力度=66 | vel=66 | t2160@1#16 |
| 30 | 1680 | 3.500 | src-track1:Piano (MIDI ch1) | 源 |  | Note Off 声道1 E4 (pitch=64) 松键力度=64 | vel=64 | t2160@1#17 |
| 31 | 1920 | 4.000 | boundary | **补** | tail-close-note | 【片尾补足】声道1 F4 结束 力度=72 (终点 tick=2400 不含; 实例源按下 tick=1680, 源松键恰好落在终点 2400 (t1#18)) | vel=72 | — |
| 32 | 1920 | 4.000 | boundary | **补** | tail-close-note | 【片尾补足】声道2 A1 结束 力度=64 (终点 tick=2400 不含; 实例源按下 tick=1920, 源松键恰好落在终点 2400 (t2#8)) | vel=64 | — |

## 6. 输出流 FIFO 配对表 (固定配对规则的执行结果)

| 配对 | 声道/音高 | Note On | Note Off | 持续 tick |
| --- | --- | --- | --- | --- |
| 1 | ch1 C4 | #8@t0 (补) | #9@t0 (补) | 0 |
| 2 | ch2 A1 | #13@t0 (补) | #17@t0 (源) | 0 |
| 3 | ch1 G4 | #18@t240 (源) | #21@t720 (源) | 480 |
| 4 | ch2 E2 | #20@t480 (源) | #23@t960 (源) | 480 |
| 5 | ch1 G4 | #19@t480 (源) | #24@t1080 (源) | 600 |
| 6 | ch1 D4 | #10@t0 (补) | #29@t1680 (源) | 1680 |
| 7 | ch1 E4 | #27@t1440 (源) | #30@t1680 (源) | 240 |
| 8 | ch1 F4 | #25@t1200 (源) | #31@t1920 (补) | 720 |
| 9 | ch2 A1 | #28@t1440 (源) | #32@t1920 (补) | 480 |

## 7. 独立播放自洽性自检

- ✅ **输出所有 Note On 均有配对结束 (FIFO)**: 9 对音符全部闭合
- ✅ **片段片尾所有声道踏板均已抬起 (CC64<64)**: 全部抬起
- ✅ **事件刻度均在 [0, 片段长度] 内**: 最大事件刻度 1920 <= 1920
- ✅ **边界补事件已标注 provenance=boundary**: 边界补事件 18 条; 源事件 14 条

---
本核对单由 `midi_slicer` 本地生成; 源文件以只读方式打开, 未被修改。

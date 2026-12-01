# 演出章节转换报告

- 生成时间：2026-12-02 01:27:20
- 工具：chaptertool 1.0.0（Python + 本机 ffmpeg/ffprobe，离线）
- 成片：`examples/sample/final_offset.mp4`
- 画面：320×180，编码 h264，探测到 **670** 个呈现帧；平均帧率标称 3216/139（仅参考，落点不使用恒定帧率假设）
- 时间坐标：相对首帧时间轴；第一可见帧原始 PTS=1.250000s，末帧结束估计=28.958333s，相邻帧间隔中位数=41.67ms
- 运行命令：`python3 -m chaptertool convert --video examples/sample/final_offset.mp4 --chapters examples/sample/chapters.json --segments examples/sample/segments.json --outdir examples/sample/build_offset --copy examples/sample/build_offset/final_offset.chaptered.mp4`

## 结论：✅ 转换成功

输入章节 8 条；剪段 7 段（其中源段 6、无来源过场 1）；逐段映射记录 10 条；导出 ffmpeg 章节 **10** 条（同帧合并 1 组、重放组 1 个）。
报告问题分类计数：错误 0 / 警告 2 / 提示 6。

## 1. 异常与分类

### 1.1 两个剪段争用同一成片区间（`output_interval_overlap`，错误）
无。所有剪段的成片区间两两不重叠（端点相接的硬切不算争用）。

### 1.2 完全被剪掉的章节（`chapter_cut_away`，警告）
| 章节 ID | 标题 | 节目时钟区间(s) |
|---|---|---|
| `ch_cut` | 被剪掉的幕后桥段（应标记为完全剪失） | [18.000, 24.000) |

### 1.3 无来源的过场（`sourceless_transition`，提示）
| 剪段 | 标签 | 成片区间(s) | 首帧帧号 | 首帧时间(s) |
|---|---|---|---|---|
| `E2_TRANS` | 灯光过场(无来源) | [6.000, 7.000) | 144 | 6.000000 |

### 1.4 重放区间（`replay_interval`：同一源区间多次出现，各自独立跳转）
- 重放组 `RG1`：源区间 [12.000, 16.000) → 第1次 `E4_ENC1`@成片[13.000,17.000)；第2次 `E7_REP`@成片[25.000,29.000)

### 1.5 其他边界与提示
- **[info·nonzero_start]** 成片带非零起点：第一可见帧 PTS=1.250000s，已按第一可见帧归一化为时间轴 0 点（相对首帧时间轴）。
- **[warning·segment_beyond_video]** 剪段表最大成片终点 29.000s 超出探测到的视频时长 27.771s 超过 0.1s，部分界线可能落在视频之外。
- **[info·boundary_clamped]** 章节 ch_encore《返场特写：掌声里的特写镜头》在剪段 E7_REP 的界线落在末帧 PTS 附近（终点目标 29.000000s→帧 669），已吸附到真实帧，不会产生零长章节。
- **[info·boundary_clamped]** 章节 ch_rep_end《重放末帧：特写定格（末帧边界）》在剪段 E7_REP 的界线落在末帧 PTS 附近（终点目标 29.000000s→帧 669），已吸附到真实帧，不会产生零长章节。
- **[info·same_frame_titles]** 第 0 帧（0.000000s）上有 2 个标题（开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨；同帧双标题：演出存档 / Archive Card），已合并为一条章节《开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨ / 同帧双标题：演出存档 / Archive Card》，各标题在对照表中保留独立记录。

## 2. 导出的 ffmpeg 章节（已吸附到真实帧）

| # | 章节标题 | 起点(s) | 终点(s) | 交付片帧号 | 原始PTS(s) | 合并标题 | 来源记录 |
|---|---|---|---|---|---|---|---|
| 1 | 开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨ / 同帧双标题：演出存档 / Archive Card | 0.000000 | 6.000000 | 0 | 1.250000 | 是 | ch_open, ch_open_card |
| 2 | 过场 · 灯光暗转（无来源素材） | 6.000000 | 7.000000 | 144 | 7.250000 | 否 | E2_TRANS |
| 3 | 主持人登场：欢迎来到今晚的存档场 | 7.000000 | 13.000000 | 150 | 8.250000 | 否 | ch_host |
| 4 | 返场特写：掌声里的特写镜头 | 13.000000 | 16.950000 | 270 | 14.250000 | 否 | ch_encore |
| 5 | 重放末帧：特写定格（末帧边界） | 16.950000 | 17.000000 | 349 | 18.200000 | 否 | ch_rep_end |
| 6 | 返场特写：掌声里的特写镜头 | 17.000000 | 19.000000 | 350 | 18.250000 | 否 | ch_encore |
| 7 | 尾声·谢幕：大合唱 & 灯光 <终章> "Thank you!" #Final \\o/ 🎉 | 19.000000 | 24.000000 | 410 | 20.250000 | 否 | ch_finale |
| 8 | 片尾字幕：感谢每一位到场的你 | 24.000000 | 25.000000 | 560 | 25.250000 | 否 | ch_credits |
| 9 | 返场特写：掌声里的特写镜头 | 25.000000 | 28.950000 | 590 | 26.250000 | 否 | ch_encore |
| 10 | 重放末帧：特写定格（末帧边界） | 28.950000 | 29.021333 | 669 | 30.200000 | 否 | ch_rep_end |

> 章节文件为 `chapters.ffmeta`（`TIMEBASE=1/1000000`），可用 `ffmpeg -i 成片.mp4 -i chapters.ffmeta -map 0 -map_chapters 1 -c copy 副本.mp4` 写入容器。

## 3. 逐段映射对照（完整字段见 `mapping_table.csv`）

| 章节 | 剪段 | 重放 | 源重叠区间(s) | 映射成片起点(s) | 吸附帧号 | 落帧差(s) |
|---|---|---|---|---|---|---|
| ch_open《开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨》(1/1) | `E1_OPEN` | — | [0.000, 6.000) | 0.000000 | 0 | +0.000000 |
| ch_open_card《同帧双标题：演出存档 / Archive Card》(1/1) | `E1_OPEN` | — | [0.000, 2.000) | 0.000000 | 0 | +0.000000 |
| ch_host《主持人登场：欢迎来到今晚的存档场》(1/1) | `E3_PHONE` | — | [6.000, 12.000) | 7.000000 | 150 | +0.000000 |
| ch_encore《返场特写：掌声里的特写镜头》(1/3) | `E4_ENC1` | RG1#1 | [12.000, 16.000) | 13.000000 | 270 | +0.000000 |
| ch_encore《返场特写：掌声里的特写镜头》(1/3) | `E5_TAIL` | — | [16.000, 18.000) | 17.000000 | 350 | +0.000000 |
| ch_encore《返场特写：掌声里的特写镜头》(1/3) | `E7_REP` | RG1#2 | [12.000, 16.000) | 25.000000 | 590 | +0.000000 |
| ch_rep_end《重放末帧：特写定格（末帧边界）》(1/2) | `E4_ENC1` | RG1#1 | [15.950, 16.000) | 16.950000 | 349 | +0.000000 |
| ch_rep_end《重放末帧：特写定格（末帧边界）》(1/2) | `E7_REP` | RG1#2 | [15.950, 16.000) | 28.950000 | 669 | +0.000000 |
| ch_finale《尾声·谢幕：大合唱 & 灯光 <终章> "Thank you!" #Final \\o/ 🎉》(1/1) | `E6_FIN` | — | [24.000, 30.000) | 19.000000 | 410 | +0.000000 |
| ch_credits《片尾字幕：感谢每一位到场的你》(1/1) | `E6_FIN` | — | [29.000, 30.000) | 24.000000 | 560 | +0.000000 |

## 4. 从报告定位交付片的具体一帧

帧号是 ffprobe `-show_frames` 按呈现时间排序后的 0 基序号；样片全部以 `-bf 0` 编码，帧号与 ffmpeg `select=eq(n,K)` 一致。可用下面任一命令把该帧导出为 PNG 核对画面（画面内烧录了全局帧号与时间）：

```sh
ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n,<帧号>)" -vframes 1 locate_frame.png
# 或按时间定位（对含 B 帧的文件更稳妥）：
ffmpeg -y -ss <起点秒> -i "examples/sample/final_offset.mp4" -frames:v 1 locate_frame.png
```

关键锚点：
- 第 1 章《开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨ / 同帧双标题：演出存档 / Archive Card》→ **帧 0**，时间 0.000000s，来源 `ch_open::E1_OPEN`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,0)" -vframes 1 locate_01.png`
- 第 2 章《过场 · 灯光暗转（无来源素材）》→ **帧 144**，时间 6.000000s，来源 `E2_TRANS`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,144)" -vframes 1 locate_02.png`
- 第 3 章《主持人登场：欢迎来到今晚的存档场》→ **帧 150**，时间 7.000000s，来源 `ch_host::E3_PHONE`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,150)" -vframes 1 locate_03.png`
- 第 4 章《返场特写：掌声里的特写镜头》→ **帧 270**，时间 13.000000s，来源 `ch_encore::E4_ENC1`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,270)" -vframes 1 locate_04.png`
- 第 5 章《重放末帧：特写定格（末帧边界）》→ **帧 349**，时间 16.950000s，来源 `ch_rep_end::E4_ENC1`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,349)" -vframes 1 locate_05.png`
- 第 6 章《返场特写：掌声里的特写镜头》→ **帧 350**，时间 17.000000s，来源 `ch_encore::E5_TAIL`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,350)" -vframes 1 locate_06.png`
- 第 7 章《尾声·谢幕：大合唱 & 灯光 <终章> "Thank you!" #Final \\o/ 🎉》→ **帧 410**，时间 19.000000s，来源 `ch_finale::E6_FIN`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,410)" -vframes 1 locate_07.png`
- 第 8 章《片尾字幕：感谢每一位到场的你》→ **帧 560**，时间 24.000000s，来源 `ch_credits::E6_FIN`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,560)" -vframes 1 locate_08.png`
- 第 9 章《返场特写：掌声里的特写镜头》→ **帧 590**，时间 25.000000s，来源 `ch_encore::E7_REP`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,590)" -vframes 1 locate_09.png`
- 第 10 章《重放末帧：特写定格（末帧边界）》→ **帧 669**，时间 28.950000s，来源 `ch_rep_end::E7_REP`；提取：`ffmpeg -y -i "examples/sample/final_offset.mp4" -vf "select=eq(n\,669)" -vframes 1 locate_10.png`

## 5. 容器元数据副本与读回核对
核对结果：✅ 通过
- 副本路径：`examples/sample/build_offset/final_offset.chaptered.mp4`（sha256 `27fc2623dd68f748…`）
- 章节读回：期望 10 条 / 读回 10 条；标题逐字一致：True；全部正长度：True
- 章节起点对真实帧的最大偏差：0.000 ms（容差 5 ms）
- 原始流参数与包大小序列全部一致：True；副本新增流：['data:bin_data']
- 全片解码检查（`ffmpeg -xerror -f null -`）：通过

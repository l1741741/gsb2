# audio_redactor — 会议录音离线遮盖工具

把毫秒级遮盖区间应用到 PCM WAV 录音，输出**原版规格的遮盖成品**与**单声道播客试听版**，
并生成逐条标记的采样级报告与不含原声的边界试听片段。纯 Python 标准库实现，无第三方依赖。

## 目录结构

```
audio_redactor/
├── redact.py          # 主程序与核心库（区间规划、替换、下混、校验、报告）
├── make_samples.py    # 生成可复现的有声测试样本（立体声 16-bit / 单声道 24-bit）
├── tests/test_redact.py
├── examples/markers.example.json
├── sample_data/       # 运行期产物（已 gitignore）
└── demo_out/          # 运行期产物（已 gitignore）
```

## 使用

```bash
# 1. 生成有声样本（也可跳过，直接用自己的 WAV）
python3 make_samples.py sample_data

# 2. 准备标记文件（见 examples/markers.example.json）
#    {"markers":[{"id"可选,"start_ms":250.0,"end_ms":480.5,"mode":"silence"}]}
#    mode 支持 silence（静音，缺省）与 beep（本地生成提示音）

# 3. 执行遮盖
python3 redact.py input.wav markers.json --out-dir out \
    --beep-freq 1000 --beep-gain 0.3 --clip-ms 150
```

输出（`<stem>` 为输入文件名去扩展名）：

| 文件 | 内容 |
|---|---|
| `<stem>.redacted.wav` | 遮盖成品：声道数、采样率、位深、帧数与原文件完全一致 |
| `<stem>.preview.wav` | 播客试听版：下混为单声道，帧数与成品逐帧相同，时长一帧不少 |
| `<stem>.report.json` | 每条标记的最终采样位置、裁剪/合并/冲突处理、校验结果 |
| `<stem>.segN.head/tail/full.wav` | 边界试听片段，窗口完全落在遮盖区内，不含任何原声 |

## 关键规则

### 1. 区间分类（毫秒输入）

- **无效标记**（拒绝并在报告 `rejected_markers` 单独说明）：字段缺失/非有限数值、
  `end_ms <= start_ms`、未知 `mode`；
- **完全越界**（拒绝）：区间整体落在 `[0, 文件时长]` 之外；
- **压边界**（接受并裁剪）：部分越界时裁剪到文件边界，报告标记 `clipped` 与
  `boundary_touch`（`start` / `end`）；
- **重叠**：严格重叠（后一段 `start < 前一段 end`）才合并，相邻（首尾相等）不合并；
- **取整**：起点 `floor`、终点 `ceil`（外扩），保证请求的时间跨度被完整覆盖，
  交界处不会漏进原声。

### 2. 两种替换与交界处理

- `silence`：整段写入 PCM 零值；`beep`：按**绝对帧号**本地生成正弦提示音
  （默认 1000Hz、增益 0.3），双声道同时替换为同一波形；
- 交界按整采样硬切，遮盖区间 `[start_sample, end_sample)` 内不写入任何原版采样；
- 重叠区间模式冲突时，由**起始最早**（并列按输入顺序）的标记裁决，冲突逐条写入
  报告的 `mode_conflicts`。

### 3. 原版保留与试听版

- 成品保留完整时间轴与声道，未遮盖采样通过流式拷贝**逐字节不变**；
- 试听版只做声道下混（多声道取算术均值并按原位深取整），不裁剪、不伸缩遮盖片段。

### 4. 报告与校验

`report.json` 的 `verification` 由程序复算全部采样后给出：

- `gap_byte_mismatches`：未遮盖区与原文件逐字节比对（须为 0）；
- `mask_sample_mismatches`：遮盖区逐采样核对静音零值/提示音公式（须为 0）；
- `preview_mask_mismatches`：试听版遮盖区同样核对；
- `*_frame_count_equal`：成品与试听版帧数均与原文件相同。

边界试听片段从**成品**切出（不是原版），窗口完全包含在合并后的遮盖区间内；
区间短于两个窗口时整段导出（`full`）。

## 支持范围与限制

- 仅未压缩 PCM WAV：8/16/24/32-bit，单声道或立体声（多声道亦可按下混均值处理）；
- 压缩格式（MP3/AAC/FLAC 等）需先用 ffmpeg 转 WAV：
  `ffmpeg -i in.mp3 -c:a pcm_s16le in.wav`；
- 提示音为确定相位的本地正弦波，无外部素材、无网络访问。

## 测试

```bash
python3 -m unittest tests.test_redact -v
```

覆盖：区间包含、起点/终点边界贴合、部分/完全越界、无效标记、外扩取整、
重叠合并与模式冲突、双声道同时替换（静音与提示音逐采样）、未标记部分逐字节不变、
试听版下混、边界片段不含原声、24-bit 单声道通路、CLI 端到端。

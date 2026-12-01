# audiocutter — 练习提示分段配音批处理工具

教学组把长视频的练习提示整理成一张清单（cue sheet）。本工具按清单把成片
切成录音棚可直接照表配音的小段 WAV，在每段的**局部时间**上合成提示音，
同时在输出表格里报告每个提示音对应的**全片时间**，保证二次剪辑后的位置
与成片一致。

只依赖 Python 标准库和系统里的 `ffmpeg`/`ffprobe`，无需 pip 安装任何包。

## 解决的问题

1. **区间 + 前后余量 + 可选提示音**：每条任务给出练习区间 `start/end`、
   `pre_pad/post_pad` 和任意数量的提示音。提示音由工具按清单**重新合成**，
   只混入当前这条轨道，相邻任务的提示声永远不会串进来。
2. **片头片尾与相邻冲突**：
   - `edge_mode`：`pad`（默认，越过源边界的余量补真实静音）或
     `clamp`（直接裁掉越界余量）；
   - `conflict_mode`：`error`（默认，两条任务的余量相交时报错并跳过渲染）
     或 `trim`（在相交区间中点各退一半）。
   所有补静音、裁切都在 `plan.json` / `tracks.csv` 里标明实际来源帧与时间码。
3. **局部/全片双时间轴 + 声道兼容**：提示音按轨道局部时间放置，`cues.csv`
   同时给出局部帧、全片帧与两种时间码。源是 5.1 等多声道时按显式矩阵降混
   （LFE 半增益折叠），目标声道数与源相同时原样透传，不做无谓混音。
4. **独立 WAV + 表格 + 断点续跑**：每条任务一个 WAV，manifest 记录 sha256
   与计划签名；校验通过的产物在重跑时原样保留，出错的任务可 `--only` 单独
   重做，未通过校验的 WAV 会被删除而不是冒充成品。
5. **可复现的测试素材**：测试用标准库生成采样级定点脉冲 PCM，再由 ffmpeg
   封装成无损短视频（含立体声与 5.1 两种），覆盖边界、冲突与精确源段。

## 安装与要求

- Python 3.10+（仅标准库）
- ffmpeg / ffprobe 在 `PATH` 上

```sh
cd audiocutter
python3 -m audiocutter --help
```

## 清单格式

### JSON（推荐，见 `examples/cue-sheet.json`）

```json
{
  "source": "input/lesson-long.mov",
  "output_dir": "out",
  "sample_rate": 48000,
  "channels": 2,
  "bit_depth": 24,
  "edge_mode": "pad",
  "conflict_mode": "error",
  "tasks": [
    {
      "id": "take-01",
      "start": "00:00:10.000",
      "end": "00:00:18.500",
      "pre_pad": 0.5,
      "post_pad": 0.5,
      "cues": [
        { "id": "ready", "time": "00:00:10.200", "frequency": 2000 },
        { "id": "mark",  "time": 15.25, "channels": "0" }
      ]
    }
  ]
}
```

时间字段接受秒数（`15.25`）或时间码（`HH:MM:SS.mmm`、`MM:SS.mmm`）。
提示音可配 `frequency`（Hz）、`duration`（秒）、`gain_db`、`channels`
（`"all"` 或零基声道号如 `"0"`、`"0,1"`）。

### CSV（见 `examples/cue-sheet.csv`）

CSV 不含全局字段，源路径用 `--source` 传入：

```sh
python3 -m audiocutter build sheet.csv --source input/lesson.mov --output-dir out
```

`cues` 单元格语法：`id@时间|频率|时长|增益dB|声道`，多条用 `;` 分隔。

## 命令

```sh
# 全量批处理
python3 -m audiocutter build sheet.json

# 只重做一条（或几条），已通过校验的其他产物保持不动
python3 -m audiocutter build sheet.json --only take-02
python3 -m audiocutter build sheet.json --only take-01,take-03 --force

# 重新校验所有已记录 WAV（sha256 + 结构 + 提示音声学检测）
python3 -m audiocutter verify sheet.json

# 生成一份带注释的示例清单
python3 -m audiocutter init my-sheet.json
```

## 输出物

```
out/
├── wav/<task-id>.wav      # 每任务一条，16/24-bit PCM
├── plan.json              # 帧级计划：源段/静音段/提示音/警告/错误
├── tracks.csv             # 每条轨道一行：实际来源时间、静音帧数、状态
├── cues.csv               # 每个提示音一行：局部时间 ↔ 全片时间
├── manifest.json          # sha256、计划签名、校验结果、失败堆栈
└── .cache/                # 源媒体一次性解码出的 float32 PCM 缓存
```

关键列说明：

- `tracks.csv.source_start_tc/source_end_tc`：本轨道真实来源在全片上的
  时间码；`global_start_tc` 是局部帧 0 对应的全片位置（补头部静音时为负）。
- `silence_frames`：补出的静音总量，原因（head_pad/tail_pad）见 `plan.json`。
- `cues.csv.local_time_tc` 给录音棚对表；`global_time_tc` 给剪辑对成片。

## 准确性说明

- 源只解码一次到采样率/声道固定的无损 PCM，之后所有切片都是整数采样帧
  运算，输出与解码结果逐帧一致（端到端测试逐采样断言）。
- 混音在 64 位整数累加器中进行并在 WAV 合法范围内钳位，结果可逐位复现。
- 提示音是带短淡入淡出的正弦，相位相对轨道帧 0 连续，避免爆音。

## 测试

```sh
python3 -m unittest discover -s tests -v
```

28 个测试覆盖：时间码换算、片头片尾 pad/clamp、相邻区间 error/trim、
提示音越界与串音警告、16/24-bit 往返、钳位、5.1→立体声降混各声道存活、
采样级源段一致性、断点续跑与篡改检测、CSV 清单与完整 CLI 流程。

# audio_delivery — 多音轨教学视频批量交付检查工具

为“成批导出带多个音轨的教学视频”提供的**离线**命令行工具：读取片段清单，按
**输出语言 + 用途(purpose)** 把每段母版里的音轨归并到指定输出轨，统一音频
格式与时间线，输出带语言/默认轨标记的 MP4、音轨切点标记和逐段来源表，并可
用自生成的标识音样例做端到端交付检查。

只依赖 Python 3.9+ 标准库和本机 `ffmpeg`/`ffprobe`，不联网、不装第三方包。

## 它解决什么问题

母版片段之间，音轨的**语言标签、流顺序、default 标记、起点偏移、时长尾差**都
不统一。直接按流顺序拼接，可能把英文讲解送进中文轨、把某段的备选轨拼进去、
或让切点逐段累积偏移。本工具的安全策略：

1. **只按清单指定的语言 + 用途（或显式流选择）选轨**；母版的 `default`
   disposition 只记录在来源表中供审计，**绝不参与选轨**。
2. 同语言两条及以上可匹配轨、或存在无标签轨时，**强制要求在清单里明确选择**，
   否则 `plan/build` 以退出码 2 阻断并列出候选流。
3. 某段缺某语言轨时，按清单策略 `silence`（补**恰好等长**的静音块）或
   `stop`（中止）；**绝不借用其他语言的音轨**；每次补静音都在报告/来源表中
   逐段指出。
4. 所有音频统一为 48 kHz / 16-bit / 立体声（可配置），每段每轨裁成**整数样本
   精确的槽位块**，按片段顺序做 PCM 帧拼接；切点是累计样本数，不存在“越拼
   越偏”。
5. 交付后用 ffprobe **读回**每条音轨的语言标签、标题标记和 `default` 标志，
   与清单逐轨核对。
6. 自带标识音自检：用每个 `(片段, 输出轨)` 唯一频率的正弦 ID 音，验证不同
   流顺序下的归并正确性、切点时刻、显式选择是否生效、切尾是否干净、缺轨
   静音与语言隔离。

## 环境

- Python 3.9+（开发与验证使用 3.14）
- ffmpeg / ffprobe（验证使用 9.0.2，含 libx264；5.x/6.x/7.x 同样适用）
  - macOS: `brew install ffmpeg`
  - 如工具不在 PATH：设置 `AUDIO_DELIVERY_FFMPEG` / `AUDIO_DELIVERY_FFPROBE`

## 快速开始（3 分钟跑通自检演示）

在仓库根目录执行：

```bash
# 1) 生成一套带标识音的演示夹具(4 个刻意制造各种不一致的片段 + 3 份清单)
python3 -m audio_delivery.cli make-fixtures -o examples/demo_project

# 2) 只做选轨裁决, 查看每段每条输出轨将使用哪条源流
python3 -m audio_delivery.cli plan -m examples/demo_project/manifest.json

# 3) 完整构建(归一化 -> 精确拼接 -> 混流 -> 读回验证 -> 报告)
python3 -m audio_delivery.cli build -m examples/demo_project/manifest.json

# 4) 单独读回验证已产出的 MP4
python3 -m audio_delivery.cli verify -m examples/demo_project/manifest.json

# 5) 运行完整标识音场景矩阵(顺序/切点/歧义/缺轨/阻断)
python3 -m audio_delivery.cli selftest

# 或一键跑全部单元测试 + 端到端矩阵
bash scripts/run_checks.sh
python3 -m unittest discover -s tests -v
```

演示夹具里的 `manifest.blocked.json`（故意不裁决歧义/无标签）和
`manifest.stop.json`（缺轨策略 stop）可用来观察阻断行为：

```bash
python3 -m audio_delivery.cli plan  -m examples/demo_project/manifest.blocked.json   # 退出码 2
python3 -m audio_delivery.cli build -m examples/demo_project/manifest.stop.json        # 退出码 2
```

## 清单格式

完整字段见 [`examples/manifest.example.json`](../examples/manifest.example.json)。
最小结构：

```json
{
  "project": "lesson01",
  "missing_track": "stop",
  "tracks": [
    { "id": "zh", "language": "chi", "purpose": "narration",
      "role_aliases": ["讲解", "解说", "旁白"], "default": true },
    { "id": "en", "language": "eng", "purpose": "narration",
      "role_aliases": ["narration", "commentary"], "default": false }
  ],
  "segments": [
    { "id": "s01", "file": "masters/s01.mp4" },
    { "id": "s02", "file": "masters/s02.mp4",
      "picks": {
        "zh": { "audio_stream": 1, "slot_offset": 0.2 },
        "en": { "language": "eng", "purpose": "narration" }
      } }
  ]
}
```

路径相对于清单文件所在目录解析。

### 输出轨 `tracks[]`

| 字段 | 说明 |
| --- | --- |
| `id` | 输出轨唯一标识（ASCII，用于文件名/来源表/标题标记） |
| `language` | 语言，接受 `zh`/`chi`/`zho`/`zh-CN`、`en`/`eng` 等写法；写入 MP4 的规范三字母标签（中文→`chi`，英文→`eng`） |
| `purpose` | 用途键，如 `narration`（讲解）/`translation`/`music`/`ambient`；参与源轨用途匹配 |
| `role_aliases` | 源轨标签（`title`/`name`/`purpose`/`role`/`handler_name`/`comment` 等）中可能出现的用途同义词；中文按子串、拉丁词按整词边界匹配 |
| `title` | 写入 MP4 音频流标题（MP4 回读键常显示为 `name`）；默认含轨 `id`，读回验证据此核对 |
| `default` | **必须恰好一条**为 `true`，即交付默认轨；最终 MP4 只在该输出流上置 `disposition.default=1` |

### 片段 `segments[]`

| 字段 | 说明 |
| --- | --- |
| `id` | 片段唯一标识（也用作章节名） |
| `file` | 母版视频路径（含视频流与若干音频流） |
| `duration` | 可选槽位时长（秒）；省略时取归一化前视频流时长 |
| `missing_track` | 可选，覆盖顶层 `missing_track`：`silence` 或 `stop` |
| `picks.<track_id>` | 对某输出轨的显式选择与偏移（见下） |

### 选轨 `picks.<track_id>`

三种选择器互斥；都不填（或空对象）表示“自动按语言+用途归并，仅应用偏移”：

```jsonc
{ "audio_stream": 2 }                 // 第 N 条音频流(0 基, 按文件内音频流顺序) —— 最常用
{ "stream": 3 }                       // ffprobe 的绝对流索引(视频通常是 0)
{ "language": "eng", "purpose": "narration" }  // 显式匹配器, 仍要求唯一命中
```

可选偏移参数（单位秒，均为非负）：

- `source_trim`：从**源音频头部裁掉**的时长（处理母版音轨起点偏移/头部
  冗余）。裁后内容的 t=0 即期望内容起点。
- `slot_offset`：把（裁后的）内容在**片段槽位内延后**播放，槽首补等量静音
  （处理“讲解晚于画面起点”的排期）。

两者都会在来源表中记录；规范化块始终恰好等于槽位样本数。

### 顶层策略与格式

- `missing_track`：缺轨策略，默认 `stop`（fail-closed）；批量确认可设
  `silence`。片段级可覆盖。
- `allow_language_mismatch`：默认 `false`。显式 pick 到一条标签语言与目标
  不符的源流时直接判 `language_mismatch` 阻断（防止变相借用语言）；确属母版
  错标且要按显式选择交付时设 `true`，报告会留警告。
- `audio.sample_rate`（默认 48000）、`audio.channels`（1/2，默认 2）：
  所有块与主轨统一为此格式（s16 PCM）。
- `video.fps`（默认 30）、`video.width/height`（可同时给出以统一画布，
  `fit` 为 `contain`/`cover`/`stretch`；省略则仅保证宽高偶数、保留各段尺寸）。
  视频段统一重编码为 libx264/yuv420p/CFR 后再 concat copy。
- `output.audio_codec`：最终 MP4 音频编码，默认 `aac`（192k）；可选
  `pcm_s16le`。
- `output.embed_chapters`：把每个片段写成 MP4 章节（切点同 markers）。

## 选轨裁决规则与阻断码

对每个 `(片段, 输出轨)`：

1. 有显式选择器 → 校验流存在/匹配器唯一 → 语言冲突检查 → 采用；
2. 无选择器：
   - 语言+用途唯一命中 → `auto_language_purpose`；
   - 同语言同用途 ≥2 条 → `ambiguous_candidates`（阻断，附候选流）；
   - 同语言仅 1 条但用途不可识别 → `auto_language_only`（采用并记警告）；
   - 同语言 ≥2 条且用途无法区分 → `ambiguous_candidates`（阻断）；
   - 无同语言轨但有未标签音频 → `untagged_requires_pick`（阻断）；
   - 完全没有候选 → 按缺轨策略：`missing_silence`（补静音）或
     `missing_track`（阻断）；
3. 两条输出轨不得选中同一条源流 → `duplicate_source_stream`（阻断）。

阻断时 CLI 退出码 `2`，并写出 `report/resolved_plan.json` 与
`report/plan_report.md`；`build` 不会渲染任何交付视频。

常见阻断码：`ambiguous_candidates`、`untagged_requires_pick`、
`missing_track`、`language_mismatch`、`pick_stream_not_found`、
`pick_matcher_no_match`、`duplicate_source_stream`、`probe_failed`。

## 防漂移时间线（需求 3 的实现要点）

```
片段 i: 母版 -> 统一视频段( CFR fps=F ) -> ffprobe 实际帧数 F_i
        槽位样本 N_i = F_i * sample_rate / F      (48k/30fps 时每帧 1600 样本)
        音频块 = 源轨 -> atrim 头裁 -> 重采样统一 -> adelay 槽内偏移
                 -> apad(补短) -> atrim=end_sample=N_i(截尾) -> s16
        wave 读回断言块帧数 == N_i
每条输出轨: 块按片段顺序以 PCM 帧流直接拼接 -> audio/<track>.wav
        切点 C_k = Σ_{i<k} N_i  (整数样本)
最终: concat demuxer 拼视频段(-c:v copy) + 各轨 WAV 一次性 AAC 编码
      + 每流 language/title 元数据 + disposition.default + 章节
```

因为拼接环节是**同参数 PCM 的整数帧拼接**，切点不经过 AAC 编码延迟；AAC
priming 仅存在于最终 MP4 一次编码，由容器 edit list 处理，读回时长与时间线
差为 0 ms（自检夹具实测）。标识音核对在两层进行：编码前主轨（漂移 0 ms 量
级）与最终 MP4 解码（容差 200 ms）。

## 产物（默认在清单旁 `delivery_out/`）

```
delivery_out/
  <project>.multitrack.mp4      # 交付视频: 1 视频流 + T 条音频流(语言/标题/默认标记 + 章节)
  audio/<track_id>.wav          # 每条输出轨的无损拼接主轨(样本精确, 可单独交付/复查)
  markers/track_markers.json     # 输出轨标记 + 全片切点(样本/秒) + 每段来源映射
  report/
    source_table.csv            # 逐段来源表(每 片段×输出轨 一行, Excel 可开, utf-8-sig)
    source_table.json
    resolved_plan.json          # 探测到的全部流 + 裁决结果 + 问题
    plan_report.md              # plan/阻断阶段报告
    report.md                   # 交付检查报告(时间线/归并/问题/读回验证)
    verification.json            # ffprobe 读回验证明细
  .work/                        # 中间产物: 归一化视频段、音频块、concat 清单、章节、ffmpeg 日志
```

## 自检覆盖了什么（`selftest` / `tests/`）

`audio_delivery/fixtures.py` 用 Python 合成唯一频率 ID 音、再用 ffmpeg 封装
成多音轨母版；`audio_delivery/selftest.py` 跑 21 项检查：

- 富场景 4 段：流顺序中英互换、s2 双同语言中文轨（显式选第 2 条备选，验证
  备选频率出现而未选频率不混入）、s3 英文无标签（显式选择）、s4 缺英文；
- 起点头裁（0.4 s）、槽内偏移（0.15/0.3 s）、源短于槽（补静音）、源长于槽
  （尾部音被切点裁掉）；
- 主轨与最终 MP4 两层的事件级顺序/频率/起播漂移核对（实测漂移 0 ms）；
- 缺轨槽位 RMS=0 且不出现其他语言 ID 音（语言隔离）；
- 三种阻断清单的错误码与退出码；stop 策略不产出视频；
- 默认轨可落在任意输出序（把 en 设为默认时读回 `default` 仅在第 2 条音频流）；
- 顺序不变性：同一中英素材在两种相反流顺序夹具上自动归并，输出频率序列与
  切点完全一致；
- CLI `plan` 退出码；`tests/test_units.py` 另覆盖语言归一化、用途匹配、
  DSP 往返、静音块精确帧数、清单校验。

## 接入真实母版的建议流程

1. 用 `ffprobe -show_streams -show_format masters/xxx.mp4` 查看每段的音频流
   索引、`tags.language`、`tags.title`、`disposition.default`、采样率/声道/
   时长，整理出每段的 `picks`。
2. 先写清单（不确定的轨先不写 pick，让 `plan` 告诉你歧义/无标签候选）。
3. 跑 `plan`，按报告补全 `picks`；对缺轨段决定 `silence`/`stop`。
4. 跑 `build`，读 `report/report.md` 与 `verification.json`；必要时
   `verify --json` 机器可读。
5. 批量交付前，可用 `make-fixtures` + `selftest` 在本机确认 ffmpeg 与版本
   行为正常；真实项目若自带标识音/片头音，也可用 `tones.verify_timeline`
   按 `track_markers.json` 的切点做同样的核对。

## 模块与测试

```
audio_delivery/
  manifest.py      清单模型/校验/语言与用途归一化
  ffmpeg_tools.py  ffprobe 探测与 ffmpeg 调用
  select.py        选轨裁决(歧义/无标签/缺轨/语言冲突)
  timeline 逻辑在 build.py  槽位样本网格与防漂移拼接
  tones.py         ID 音合成、RMS burst 切分、Goertzel 识别、时间线核对
  build.py         编排: 视频归一化/音频块/PCM 拼接/混流/报告装配
  verify.py        交付件读回验证
  report.py        CSV/JSON/Markdown 报告与 markers
  fixtures.py      自检夹具生成
  selftest.py      场景矩阵
  cli.py           命令行
tests/             test_units.py / test_delivery_e2e.py
scripts/run_checks.sh
```

退出码约定：`0` 成功；`2` 清单或选轨裁决问题（改清单后重跑）；`3` 构建/
验证失败；`1` 其他运行错误。

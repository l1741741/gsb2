# replaymerge — 编码器分段 MP4 活动回放本地合片命令

档案员按外部采集清单，把“机器重启后时间戳归零”的编码器分段 MP4 排成一条可靠的
活动回放：自动仲裁段间重叠（先开始的段保留重叠）、在原位置保留空档（黑画面或
冻结前一画面 + 静音）、为无音轨段补等长静音，并按指定帧率/采样率输出帧与样点
严格同原点、结尾不多帧不多样点的可播放 MP4。

* 纯 Python 标准库实现，**无第三方 Python 依赖**；
* 只依赖本机 `ffmpeg` / `ffprobe`（在 PATH 上，开发验证使用 ffmpeg 9.0.2）；
* 全部处理在本地完成，不发起任何网络请求；
* 预检查与合成使用**同一份段计划**，材料打不开或区间越界会在写正式成片之前中止。

## 快速开始

```sh
# 1) 生成三来源对照小案例（重叠 + 无音轨段 + 45 帧缺口）并导出两版成片
bash examples/run_demo.sh

# 2) 或者只跑命令行
python3 examples/generate_case.py examples/case
python3 -m replaymerge check examples/case/manifest.json
python3 -m replaymerge merge examples/case/manifest.json \
    -o examples/case/out/replay_black.mp4 --gap-mode black
python3 -m replaymerge merge examples/case/manifest.json \
    -o examples/case/out/replay_hold.mp4  --gap-mode hold

# 3) 跑测试（含真实 ffmpeg 端到端集成测试，22 个用例）
python3 -m unittest discover -s tests -v
```

详细的案例对照方法见 [`examples/README.md`](examples/README.md)。

## 命令一览

```
python3 -m replaymerge check  <manifest.json> [--report plan.json] [--json] [输出选项...]
python3 -m replaymerge merge   <manifest.json> -o out.mp4 [--report plan.json] [输出选项...]
python3 -m replaymerge demo    [examples/case] [--width 1280] [--height 720] [--fps-num 30]
```

`check` 只做 ffprobe 预检查 + 生成计划并打印中文核对表（可写 JSON 报告），不合成；
`merge` 构建一次计划，先打印/落盘报告，校验通过后才调用 ffmpeg 合成，合成后再用
ffprobe 解码核对帧数、编码、采样率、声道。退出码：`0` 成功；`2` 清单/预检查错误；
`3` 合成或成片核对失败。

输出选项（`check` 与 `merge` 共用；命令行显式值优先于清单 `options`，再否则内置默认）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `--fps` | 清单 / `30` | 输出固定帧率，支持 `30`、`29.97`、`30000/1001` 等精确分数 |
| `--sample-rate` | 清单 / `48000` | 输出音频采样率（正整数） |
| `--audio-channels` | 清单 / `2` | `1` 或 `2` |
| `--gap-mode` | 清单 / `black` | 空档策略：`black` 黑画面；`hold` 冻结前一真实画面（开头无前帧时自动降级黑画面） |
| `--width` / `--height` | 首个有效源尺寸 / `1280x720` | 画布尺寸；源画面等比缩放后黑边补齐，不变形 |
| `--audio-codec` | `aac` | `aac`（通用）或 `pcm`（PCM s16le，样点逐点精确） |
| `--crf` / `--preset` | `20` / `veryfast` | libx264 编码参数 |
| `--ffmpeg` / `--ffprobe` | PATH 查找 | 自定义可执行文件路径 |
| `--keep-work` | 关 | 保留滤镜图脚本与 ffmpeg 日志的临时目录（排错用） |

`merge` 默认把计划 JSON 写到 `<输出.mp4>.plan.json`，可用 `--report` 改路径。

## 段清单格式

清单是 UTF-8 JSON。每段包含 **文件**、**采集起点 `origin`**（该文件自身时间戳 0
在采集时间轴上的位置；编码器重启后文件内时间从头开始，所以起点必须由外部记录给出）
和 **选用区间 `range.in/out`**（文件本地时间）：

```json
{
  "timeline_start": "0ms",
  "options": {
    "fps": "30",
    "audio_sample_rate": 48000,
    "audio_channels": 2,
    "gap_mode": "black",
    "audio_codec": "aac"
  },
  "segments": [
    {
      "id": "A",
      "label": "主摄像机 A",
      "file": "sources/source_a.mp4",
      "origin": "0ms",
      "range": { "in": "0", "out": "4.0" }
    },
    {
      "id": "B",
      "file": "../segments/b_encoder2.mp4",
      "origin": "3000ms",
      "range": { "in": "0", "out": "4" }
    },
    {
      "id": "C",
      "file": "sources/source_c.mp4",
      "origin": "17/2",
      "range": { "in": "0", "out": "7/2" }
    }
  ]
}
```

路径相对于清单文件所在目录解析（找不到时再试当前工作目录）。字段别名宽松：
`file/path/src`、`origin/collection_start`、区间可用 `range.{in,out}` 或
`{start,end}` / `{from,to}`，也可用 `range.duration` 代替 `out`。

### 时间写法（内部一律用 `fractions.Fraction` 精确计算）

| 写法 | 含义 | 示例 |
|---|---|---|
| JSON 数字 / 小数字符串 | 秒（按十进制精确解析，不经 float 误差） | `1.5`、`"4"` |
| `"1500ms"` / `"250 ms"` | 毫秒 | `"8500ms"` = 8.5s |
| `"1/30"` | 精确分数秒 | 帧边界、重启对齐场景无误差 |
| `"4s"` | 带秒后缀 | `"0ms"`、`"4s"` |
| `"00:00:01.500"` / `"1:02.5"` | 时:分:秒（可带小数） | |

## 合片计划语义

1. **映射**：段 `i` 的选用区间映射到采集轴
   `[origin + range.in, origin + range.out]`，时长保持不变。
2. **重叠仲裁**：所有段按采集起点排序（并列按清单顺序）扫描。先开始的有效段保留
   其覆盖部分；后开始的段与更早段重叠的**前缀**被裁掉，源内入点同步前移，从剩余
   区间接上。若整段落在更早段的覆盖内，则标记 `fully_covered`（报告中给出
   `covered_by` 与重叠区间），不进入时间线。
   - 例：A 采集轴 `[0,4]`，B `origin=3`、选用 `[0,4]` → B 原始映射 `[3,7]`，
     重叠 `[3,4]` 归 A；B 实际采用文件区间 `[1,4]`，落到目标 `[4,7]`。
3. **空档**：相邻有效段之间的空隙按原位置、原时长生成补齐项：
   - `black`：黑色画面 + 静音；
   - `hold`：冻结前一个真实源段的最后一帧 + 静音；若空档在开头、前面没有任何
     真实画面（例如清单用 `timeline_start` 留出了开头区间），自动降级为黑画面，
     并在计划 `note` 与报告中注明。
   - 缺少音轨的真实段照常保留全部画面，音频用与该段等长的静音填充。
4. **同一时间原点与网格闭合**：采集轴整体平移到输出轴，输出 `t=0` 对应
   `timeline_start`（若给了）或第一个有效段起点。每个计划边界用**同一条全局规则**
   （四舍五入到最近网格序号，0.5 向上）分别吸附到输出帧率网格与采样率网格；
   相邻项共享边界，因此各项帧数之和严格等于 `round(D·fps)`、样点之和严格等于
   `round(D·sr)`。渲染时每个分支再用整数帧/样点收口（不足补克隆末帧/静音，
   超出裁掉），最后还有全局 `trim` 与 `-frames:v` 双保险——多段分别舍入不会在
   结尾累积出一串帧或样点。
5. **预检查 = 合成计划**：`check` 与 `merge` 调用同一个 `build_plan`；`merge`
   只构建一次计划并直接交给渲染器。以下问题在调用 ffmpeg 之前收集并报错、
   退出码 2、不产生正式成片：清单结构错误、文件不存在、ffprobe 打不开/无流、
   选用区间越出素材时长、区间非法、输出参数非法、计划项舍入后为 0 帧/0 样点、
   `timeline_start` 晚于首个内容等。

## 计划报告（审计与核对）

`--report` 写出的 JSON 包含（`plan_to_dict`）：

* `options`：最终生效的 fps / 采样率 / 声道 / 画布 / 编码 / 空档策略（已解析优先级）；
* `time_origin`：输出 0 对应的采集轴时刻；
* `total`：总时长、`video_frames`、`audio_samples`、两条流的理论时长；
* `segments[]`：每个源的解析路径、ffprobe 元数据（时长、`r_frame_rate`、音轨
  采样率/声道）、采集起点、**请求区间**、**实际选用源区间**、采集区间、状态
  （`used` / `fully_covered` / `error`）、重叠审计（`overlap.kept_by`、
  丢失前缀区间；或 `fully_covered.covered_by`）与错误列表；
* `timeline[]`：按输出顺序的每一项：类型（源段/空档）、**目标区间**（秒与
  `M:SS.mmm` 时钟）、时长、分配帧数/样点数、源文件与实际源范围、空档策略、
  冻结来源项、音频来源（`source` / `silence_filled_no_audio_track` / `silence`）；
* `fill_strategies`：黑画面/冻结空档数量与时长、被静音填充的无音轨段清单；
* `validation`：`ok` 与全部 errors/warnings。

stdout 的中文表格是同一计划的人类可读版本（段预处理表 + 时间线表 + 补齐统计）。

## 渲染实现要点

`replaymerge/render.py` 把计划编译成一个 `filter_complex` 图：每个时间线项一条
规范化分支（源段按精确秒裁切 → `fps` 归一 → 等比缩放 + 黑边补齐到统一画布 →
`yuv420p` → 按计划整数帧数收口；音频按同一源区间裁切 → `aresample`/统一格式 →
按整数样点收口，无音轨或空档用 `anullsrc`），`concat` 后只编码一次 H.264 +
AAC/PCM。所有视频分支末尾用 `setpts=N/(FPS*TB)` 按帧序号重排时间戳，避免
裁切/冻结派生残留源 PTS 在 concat 边界造成跳变。合成后重新 ffprobe 并
`-count_frames` 解码核对：实际帧数必须等于计划帧数，编码/帧率/采样率/声道必须
匹配，否则抛错、命令以退出码 3 失败。

## 目录结构

```
replaymerge/            # 工具包（零第三方依赖）
  timeutil.py           # 精确时间解析 / 网格舍入
  manifest.py           # 清单加载与规范化
  probe.py              # ffprobe 封装 + 成片帧数核对
  plan.py               # 重叠仲裁 / 空档 / 网格分配 / 报告模型
  render.py             # filter_complex 图构建与 ffmpeg 合成
  report.py             # 中文计划表格
  pngfont.py            # 案例生成器用的纯标准库位图字体 + PNG 写出
  demo_case.py          # 三来源小案例生成器
  cli.py / __main__.py  # check / merge / demo 命令
examples/
  generate_case.py      # 案例生成脚本（也可 python3 -m replaymerge demo）
  run_demo.sh           # 一键生成 + 预检查 + 两版合成 + 核对
  README.md             # 案例对照指南（含逐帧核对命令）
  case/                 # 已生成的案例素材、清单与导出（可直接播放）
tests/                  # unittest：时间/计划纯逻辑 + 真实 ffmpeg 端到端
README.md
```

## 测试

```sh
python3 -m unittest discover -s tests -v
```

`tests/test_timeutil.py` 覆盖时间格式与网格闭合；`tests/test_plan.py` 用注入的
媒体元数据覆盖重叠、完全覆盖、并列起点、链状裁剪、空档、开头降级、越界/打不开与
选项优先级；`tests/test_integration.py` 在临时目录用 ffmpeg 生成小尺寸三来源案例，
走完整 CLI，断言 360 帧精确、黑版颜色段 `R120/B90/K45/G105`、冻结版
`R120/B135/G105`、PCM 音频严格 576000 样点、预检查失败时不写成片、`demo`
子命令可生成案例。

## 适用边界

* 面向**恒定帧率** MP4（清单场景即编码器分段）；可变帧率素材会在计划警告并由
  `fps` 滤镜归一到目标帧率。
* 时间清单以秒为单位的外部采集记录为准；工具不尝试从文件名或容器时间戳推断
  重启偏移——这正是清单 `origin` 的职责。
* 长清单（数百段以上）的滤镜图通过单个 argv 传入，远低于 macOS `ARG_MAX`；
  如需更大规模可改用分段中间件方案，计划与报告模型无需变动。

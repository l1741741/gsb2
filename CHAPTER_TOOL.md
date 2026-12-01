# chaptertool —— 演出连播视频离线章节转换工具

把导播按**节目时钟**记录的章节表，与剪辑交来的、**按成片顺序排列**的剪段表
（每段注明源区间与成片画面区间）对齐，将章节精确落到成片的**真实可见帧时间**上，
导出 ffmpeg 可读章节与「源段 / 成片时间 / 落帧差」对照表；可选生成只改容器
元数据的成片副本并读回核对。纯 Python 标准库 + 本机 `ffmpeg`/`ffprobe`，
全程离线，无第三方依赖。

- 运行环境：macOS / Linux，Python 3.9+（开发验证：Python 3.14 + ffmpeg 9.0.2）
- 依赖：`ffmpeg` 与 `ffprobe` 在 PATH 中（Homebrew：`brew install ffmpeg`）
- 不联网、不安装任何 pip 包

---

## 1. 三分钟复现样片

```sh
# 在仓库根目录执行；约 2 秒生成 29s 可复现短样片并跑通整条流水线
./scripts/run_sample.sh
# 等价于：
python3 -m chaptertool sample --dir examples/sample
```

该命令会：

1. 用内置点阵渲染器 + ffmpeg 生成样片 `examples/sample/final.mp4`
   （320×180、670 个真实帧、**帧间隔不等的 VFR**、含静音立体声音轨），
   并额外生成容器起点 +1.25s 的非零起点变体 `final_offset.mp4`；
2. 写出 `chapters.json`（8 条节目章节，含特殊符号标题、同帧双标题、
   完全剪失章节、末帧界线章节）与 `segments.json`（7 个剪段，含 1 个
   无来源过场、1 组同一源区间的重放）；
3. 编码后立即用 ffprobe 复核每帧 PTS 与设计的地面真值
   `frames_manifest.json` / `anchors.json` 完全一致；
4. 执行转换、生成章节副本并用 ffprobe 读回核对、逐项核对锚点帧号；
5. 导出 9 张关键锚点帧 PNG 到 `examples/sample/build/locate/`
   （画面内烧录了全局帧号、成片时间 `T=` 与源节目时间 `SRC=`）。

查看结果：

- 人读报告：`examples/sample/build/report.md`
- 机读报告：`examples/sample/build/report.json`
- 对照表：`examples/sample/build/mapping_table.csv`
- ffmpeg 章节：`examples/sample/build/chapters.ffmeta`
- 已核对副本：`examples/sample/build/final.chaptered.mp4`
- 核对明细：`examples/sample/build/verify.json`
- 场景说明与锚点表：`examples/sample/SCENARIO.md`

跑测试（18 个用例，含真实 ffmpeg 往返与 CLI 端到端）：

```sh
./scripts/run_tests.sh
# 或：python3 -m unittest discover -s tests -v
```

---

## 2. 转换你自己的片子

```sh
python3 -m chaptertool convert \
  --video        /path/to/deliver.mp4 \
  --chapters     /path/to/chapters.json \
  --segments     /path/to/segments.json \
  --outdir       ./chapter-output \
  --copy         ./chapter-output/deliver.chaptered.mp4 \
  --include-transitions
```

也可以用仓库根的便捷入口：`python3 chapter_tool.py convert ...`。

常用参数：

| 参数 | 说明 |
|---|---|
| `--video` | **成片视频**（交付片）。工具只探测它的真实帧时间；源素材不需要提供 |
| `--chapters` | 节目章节表，`.json` 或 `.csv` |
| `--segments` | 按成片顺序排列的剪段表，`.json` 或 `.csv` |
| `--outdir` | 产物目录（默认 `./chapter-output`） |
| `--copy PATH` | 可选：生成只改容器元数据的章节副本并读回核对；不指定则只出章节/报告/对照表 |
| `--time-origin first-frame\|container` | 表时间坐标，默认 `first-frame`：t=0 = 第一可见帧，自动消除非零 PTS 起点；`container` 表示表时间直接使用 ffprobe 原始 PTS |
| `--include-transitions` | 把无来源过场也导出为章节（剪段里逐条 `emit_chapter:true`/`title` 时无需此开关） |
| `--no-decode-check` | 副本核对时跳过全片解码检查（默认执行 `ffmpeg -xerror -f null -`） |
| `--ffmpeg` / `--ffprobe` | 指定可执行文件路径（也认环境变量 `CHAPTERTOOL_FFMPEG` / `CHAPTERTOOL_FFPROBE`） |

退出码：`0` 成功；`1` 运行期错误（找不到 ffmpeg、文件不可读等）；
`2` 输入校验未通过（如两个剪段争用同一成片区间），报告仍落盘但不导出章节/副本；
`3` 章节已导出但副本生成或读回核对失败（暂存副本已清理）。

### 2.1 章节表 schema（JSON）

```json
{
  "program_duration": 30.0,
  "chapters": [
    {"id": "c1", "title": "第一章：开场 \"序曲\" & 高光 <Live> ✨", "start": "00:00", "end": 6.0},
    {"id": "c2", "title": "主持人登场", "start": 6.0}
  ]
}
```

- 时间支持秒数（`12.5`）、`MM:SS`、`HH:MM:SS.mmm`（逗号小数也行），字符串或数字均可。
- `end` 可省略：自动取下一条章节的 `start`；最后一条取 `program_duration`，
  再退回剪段源区间并集的最大值。
- 允许章节区间重叠/嵌套（例如章节内部的特写小标），工具按起点各自映射。

CSV 表头接受英文键与常用中文列名，例如：
`id,title,start,end` 或 `编号,标题,开始,结束`（UTF-8/UTF-8-BOM/GB18030 均可）。

### 2.2 剪段表 schema（JSON）

数组顺序就是剪辑交来的成片顺序；几何分析另按 `out_start` 排序，并列裁决保留书写顺序。

```json
{
  "segments": [
    {
      "id": "s1",
      "label": "A 机开场",
      "source_file": "sources/cam_a.mp4",
      "src_start": 0.0, "src_end": 6.0,
      "out_start": 0.0, "out_end": 6.0
    },
    {
      "id": "t1",
      "label": "灯光转场",
      "src_start": null, "src_end": null,
      "out_start": 6.0, "out_end": 7.0,
      "title": "过场 · 灯光暗转",
      "emit_chapter": true
    },
    {
      "id": "s2_replay",
      "label": "返场特写重放",
      "src_start": 12.0, "src_end": 16.0,
      "out_start": 25.0, "out_end": 29.0
    }
  ]
}
```

- `src_*` 是**节目时钟**（与章节表同一坐标系）；`out_*` 是**成片时间轴**秒。
- `src_start/src_end` 同时为 `null`（或 CSV 留空）= **无来源过场**；只给一个会报校验错误。
- 同一 `(src_start, src_end)` 被多个剪段引用即识别为**重放组**
  （`replay_group`），每次出现分别生成章节、各自跳转；源区间部分重叠也会提示。
- 映射为线性重映射：`out = out_start + (src - src_start) * (out_end-out_start)/(src_end-src_start)`，
  正常剪辑比率为 1，也兼容变速/帧率转换。

CSV 列名别名包括：`源开始/源起点/src_start`、`成片开始/成片起点/out_start`、
`emit_chapter/出章节`（`1/true/yes/是` 视为真）等，见 `chaptertool/model.py`。

---

## 3. 输出物

| 文件 | 内容 |
|---|---|
| `chapters.ffmeta` | ffmpeg 可读章节（`;FFMETADATA1` 魔数、`TIMEBASE=1/1000000` 微秒、UTF-8 标题，反斜杠已转义）。可直接 `ffmpeg -i 成片.mp4 -i chapters.ffmeta -map 0 -map_chapters 1 -c copy 副本.mp4` |
| `mapping_table.csv` | 逐段对照表（UTF-8-BOM，Excel 可开）。每行一个「章节×剪段」映射块或一条过场，含源区间、成片区间、线性映射目标时间、吸附帧号/原始 PTS/相对时间/带符号落帧差、本地帧间隔、对应导出章节序号与微秒时间、状态/备注 |
| `report.md` | 中文人读报告：结论、三类异常分类、导出章节表、逐段映射摘要、**每章定位帧的 ffmpeg 命令**、副本核对结果 |
| `report.json` | 完整机读计划（探测帧表、全部 piece、导出章节、findings、计数）+ 核对报告 |
| `verify.json` | 副本读回核对明细（章节逐条时间/标题/正长度/帧落点、流参数与包大小序列比对、解码检查、sha256） |
| `*.chaptered.mp4`（可选） | 仅追加容器章节轨的副本（`-c copy`，码流逐包复制） |

CSV 关键列：`snap_start_frame`（交付片 0 基帧号，即报告定位帧）、
`snap_start_time_sec`（相对首帧的真实 PTS）、`snap_start_delta_sec`
（吸附帧时间 − 映射目标时间，即**落帧差**，带符号秒）、
`replay_group`/`replay_occurrence`、`export_chapter_index`。

---

## 4. 边界处理与正确性要点

1. **不假设恒定帧率**：用 `ffprobe -show_frames` 取每一帧的呈现 PTS 并排序去重，
   章节目标时间用最近帧吸附（并列取较早帧）；VFR、手机拍摄的不规则帧间隔
   由真实 PTS 决定。`avg_frame_rate` 只写进报告作参考，不参与落点。
2. **非零起点**：默认以第一可见帧 PTS 为时间轴 0 点（表时间按编辑器时间轴理解），
   探测到 `base_pts>0` 时在报告记录 `nonzero_start`；需要按容器原始 PTS 制表时
   用 `--time-origin container`。
3. **同一帧上的多个标题**：多个章节起点吸附到同一帧时合并为一条 ffmpeg 章节，
   标题以 ` / ` 连接（原始标题在 CSV/JSON 中逐条保留）。原因：MP4 章节表只存
   起点，ffprobe 把每条非末章的终点推导为下一章起点，重复起点会被读回成零长章节。
4. **末帧附近界线 / 零长防护**：导出章节按吸附帧分组、起点严格递增；
   组终点取下一帧时间，末章取媒体时长与末帧结束估计的较大值；
   时间用微秒整数写出并兜底 `END > START`。读回核对额外断言每条章节 `end>start`。
5. **章节跨越剪段**：按「章节区间 × 每个剪段源区间」的重叠块逐块映射，
   一块一条对照表记录、一个可跳转章节点；跨硬切的同一章节会在相邻帧各有一条
   （标题相同，CSV 用 `piece_index/piece_count` 与剪段 id 区分）。
6. **三类必须区分的情况**（报告 `findings` 与 Markdown 第 1 节）：
   - `output_interval_overlap`（**错误**，退出码 2）：两个剪段成片区间正重叠，
     映射有歧义；报告列出剪段对与重叠区间，不导出章节/副本；
   - `chapter_cut_away`（警告）：章节节目区间与所有保留源区间都不重叠 = 完全剪掉；
     另有 `chapter_partially_cut` 列出未保留的节目缺口；
   - `sourceless_transition`（提示）：`src` 为空的过场及其首帧帧号；
   - 另报 `replay_interval`（重放组）、`same_frame_titles`（同帧合并）、
     `nonzero_start`、`boundary_clamped`、`uncovered_final_range` 等。
7. **副本安全**：先在目标同目录的隐藏暂存目录生成 `.<name>.stage-*`，
   ffmpeg 仅 `-c copy`（`-map 0 -map_metadata 0 -map_chapters 1`）；
   读回核对章节数/时间/逐字标题（含 `\ & < > " # ; =`、emoji、中文）、
   全部正长度、章节起点对真实帧偏差 ≤5ms、源/副本每条流参数一致且
   **每流包大小序列完全相同**（码流复制证据）、可选全片解码；
   全部通过才 `os.replace` 原子发布。任何失败都删除暂存目录，
   目标路径不会出现半成品，原片永不被写。

> 本机 ffmpeg 9 会把章节同时写成 MP4 的 `text/bin_data` 章节数据轨
> （流索引追加在原流之后）与容器章节原子；核对器允许这一新增章节轨，
> 但要求源片的每条流（视频/音频/字幕…）按索引、参数、包序列原样保留。

---

## 5. 样片场景与帧锚点（要求 5 的证据）

`examples/sample` 由 `chaptertool/sample.py` 确定性生成（固定配色/节律，无随机源）。
全量样片 29.0s、670 帧；关键锚点（报告与 `anchors.json` 一致，
`build/locate/` 有对应 PNG）：

| 特征 | 位置 | 交付片帧号 | 时间(s) |
|---|---|---|---|
| 同帧双标题（`ch_open`+`ch_open_card`，含特殊符号） | E1_OPEN 首帧 | 0 | 0.000 |
| 无来源过场 `E2_TRANS`（不规则 6 帧） | 过场首帧 | 144 | 6.000 |
| 主持人章节 `ch_host`（手机 VFR 段首帧） | E3_PHONE | 150 | 7.000 |
| 返场特写**首次** `ch_encore` | E4_ENC1 首帧 | 270 | 13.000 |
| 末帧界线 `ch_rep_end`（首次段末帧，烧录 SRC 15.950） | E4_ENC1 末帧 | 349 | 16.950 |
| 跨段延续 `ch_encore` 第二段 | E5_TAIL 首帧 | 350 | 17.000 |
| 尾声特殊符号标题 `ch_finale`（含 `\o/ 🎉`） | E6_FIN 首帧 | 410 | 19.000 |
| 片尾章节 `ch_credits`（节目 29s） | E6_FIN 局部 150 帧 | 560 | 24.000 |
| 返场特写**重放** `ch_encore`（同一源 [12,16)） | E7_REP 首帧 | 590 | 25.000 |
| 全片末帧 / `ch_rep_end` 重放落点 | E7_REP 末帧（画面烧 `T 28.950 / SRC 15.950`） | 669 | 28.950 |

完全剪失章节 `ch_cut`（节目 [18,24)）只出现在报告异常表中，无章节条目。
非零起点变体 `final_offset.mp4`（起点 1.25s）用同一套表转换，
`build_offset/report.json` 中 `base_pts=1.25` 且导出帧号与主片完全一致。

人工定位任意报告帧：

```sh
ffmpeg -y -i examples/sample/final.mp4 \
  -vf "select=eq(n\,669)" -vframes 1 /tmp/frame669.png
# 或按时间：ffmpeg -y -ss 28.95 -i examples/sample/final.mp4 -frames:v 1 /tmp/f.png
```

---

## 6. 代码结构

```
chaptertool/
  cli.py        # argparse 入口（convert / sample）与退出码
  pipeline.py   # 编排：加载 → 探测 → 映射 → 产物 → 副本核对
  model.py      # 章节/剪段数据模型与 JSON/CSV 加载、列名别名、校验
  timeparse.py  # 秒 / MM:SS / HH:MM:SS.mmm 解析
  probe.py      # ffprobe 帧 PTS / 流 / 包探测，ffmpeg 执行封装
  mapping.py    # 核心：逐段映射、帧吸附、异常分类、同帧合并、导出调度
  ffmeta.py     # ffmetadata 渲染与转义
  csvout.py     # 对照表 CSV
  verify.py     # 副本暂存/原子发布 + 读回核对 + 流复制证据
  report.py     # report.json / report.md
  frameart.py   # 零依赖点阵帧渲染 + VFR MP4 编码（样片生成）
  sample.py     # 样片场景、工作区生成、锚点自检、定位帧导出
tests/          # 18 个 unittest（时间解析/映射边界/ffmeta 往返/CLI 端到端/失败清理/全样片）
scripts/
  run_sample.sh # 一键样片
  run_tests.sh  # 一键测试
chapter_tool.py # 仓库根便捷入口（python3 chapter_tool.py ...）
examples/sample/# 生成的可复现样片与产物（可随时用 run_sample.sh 再生）
```

## 7. 离线与隐私

工具只在本机读取指定的视频/表格并调用本机 ffmpeg/ffprobe，
不发起任何网络请求，不上传任何素材；样片与测试均使用合成画面。

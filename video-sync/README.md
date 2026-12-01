# vsync — 离线多机位节目时钟查找与分屏代理工具

剪室要把两个拍摄组（可扩展到多台机位）的素材统一到**节目回放时钟**。
镜头内容不做剪辑，只回答一个问题：**同一个节目时间，在每台机位的哪个文件、
哪一帧画面里**。本工具读取本地视频和人工标注的节目时码，完成：

1. 时码解析（整数 / 非整数帧率、SMPTE 丢帧、跨午夜日期规则）；
2. 每机位多文件的时间段管理（间隙、重叠；重叠只列候选，不替用户选）；
3. 按节目时码导出各机位的**真实解码画面**（按真实时间/帧率映射，
   不拿节目时码的标称帧号当文件帧号）；
4. 选定区间生成低分辨率分屏代理片，缺段生成带时间来源的占位卡，
   音视频输出总长严格对齐；
5. 用程序自生成、烧录帧号的画面做分段边界与跨午夜的像素级验证。

纯离线、无第三方 Python 依赖；媒体处理全部通过本机 `ffmpeg`/`ffprobe`。

## 环境要求

- Python 3.9+（只用标准库；开发与验证环境为 Python 3.14 / macOS）。
- `ffmpeg` 与 `ffprobe` 在 `PATH` 中（验证环境为 ffmpeg 9.0.2，
  含 libx264、AAC；不需要 drawtext——文字由内置点阵字库绘制）。
- 可用环境变量 `VSYNC_FFMPEG`、`VSYNC_FFPROBE` 指定二进制路径。

无需 `pip install`。所有命令在本目录 `video-sync/` 下执行；
也可以直接用 `./vsync.sh <命令>`（等价于 `python3 -m vsync`）。

## 30 秒体验（仓库自带自生成样例）

`samples/` 是工具自己生成的样例数据集：两台机位、6 个片段、全部画面烧录了
机位/文件 id 与实际解码帧号，窗口 `2026-11-30 23:59:58 → 2026-12-01 00:00:18`
跨午夜，包含重叠与间隙。

```sh
cd video-sync

# 查看标注如何被解析、每机位的段/间隙/重叠
python3 -m vsync validate samples/manifest.json

# 查一个跨午夜的节目时码：列出每机位命中的文件候选与真实帧
python3 -m vsync find samples/manifest.json --tc 2026-12-01T00:00:00:00

# 导出该时刻各机位实际画面（重叠候选全部导出）+ HTML 图文报告
python3 -m vsync grab samples/manifest.json --tc 2026-12-01T00:00:00:00 \
  --outdir out/frames-midnight --html

# 生成 20 秒双机位分屏代理（重叠未指定选择时会先列出候选并退出）
python3 -m vsync proxy samples/manifest.json \
  --from 2026-11-30T23:59:58:00 --to 2026-12-01T00:00:18:00 \
  --out out/proxy-first.mp4 --policy first

# 或显式指定重叠候选后成片
python3 -m vsync proxy samples/manifest.json \
  --from 2026-11-30T23:59:58:00 --to 2026-12-01T00:00:18:00 \
  --out out/proxy-pick.mp4 --pick A=A1 --pick B=B1
```

重新生成样例（会覆盖 `samples/` 中同名文件）：

```sh
python3 -m vsync demo samples
```

## 自检与验证（对应要求 5）

```sh
python3 tools/selftest.py          # 19 项端到端检查，产物在 tmp/selftest/
python3 -m unittest discover -s tests -v
bash check.sh                      # 单测 + 完整自检
```

自检不是只看退出码：它用纯 Python 绘制带帧号的画面并编码成 H.264，
再把导出/代理帧解码回 RGB，用同一套点阵字模板做 OCR 读回帧号。
当前 19/19 通过，关键证据：

- 午夜瞬间 `2026-12-01T00:00:00:00`：A 机重叠候选 `A1#100`、`A2#50`
  （像素读回均与烧录帧号一致）；B 机 29.97fps 的真实显示帧是 `B1#149`
  （该帧自身的节目时码是 `23:59:59:24`，差不到一帧——这正是不能按
  标称帧号取帧的原因）。
- 边界 `00:00:02`：A1/A2 区间恰好结束 → A 机缺段；B 机处于 B1/B2
  重叠，候选 `B1#209`、`B2#29`。
- 标称帧号陷阱对照：一段 23.976fps 素材，节目按 24 格时码标注
  `00:00:05:00`；时间映射得到真实帧 **119**，而朴素的标称帧号 `5×24=120`
  是下一帧；两张导出画面的烧录号分别被 OCR 读成 `000119` 与 `000120`。
- 29.97 丢帧（`;`）跨午夜：查询 `2026-12-01T00:00:00;00` 命中的片段帧
  像素读回与公式计算的帧号一致；DF 标签步行 30 帧正反闭合。
- 代理片：960×342（双 480×270 瓦片 + 顶/底信息条），视频 20.000s、
  音频 20.0s（ffprobe 实测）；第 51 帧底栏 OCR 为
  `PROG 2026-12-01 00:00:00:00`，A/B 瓦片内烧录帧号 OCR 为 `000100`/`000149`；
  第 201 帧 A 瓦片是占位卡，OCR 读到 `NO COVERAGE`、
  `GAP 00:00:02 -> 00:00:12`、`2026-11-30 TO 2026-12-01`、
  `PREV A2 NEXT A3`、`NOW 2026-12-01 00:00:06:00`。
- 代理在重叠且未给选择时以退出码 2 拒绝产出，并打印每个候选对应的
  `--pick 机位=文件` 命令。

## 标注文件

支持两种人工标注，内容等价（自检会交叉加载比对）。

### JSON（推荐，信息完整）

```json
{
  "project": "晚会回放对齐",
  "program": { "date": "2026-11-30", "fps": "25", "drop_frame": false },
  "cameras": [
    {
      "id": "A",
      "label": "一组主机位",
      "files": [
        {
          "id": "A1",
          "path": "media/camA_A1.mp4",
          "program_start": "2026-11-30 23:59:56:00",
          "fps": "25",
          "notes": "首段"
        }
      ]
    },
    {
      "id": "B",
      "label": "二组副机位",
      "files": [
        { "id": "B1", "path": "media/camB_B1.mp4",
          "program_start": "2026-11-30T23:59:55;00", "fps": "29.97" }
      ]
    }
  ]
}
```

- `program.date`：**节目日**（当地日历日），是整条节目时钟连续坐标的零点。
- `program.fps`：节目回放时钟的帧率，接受 `24`、`25`、`30`、`50`、`60`、
  `23.976`（=24000/1001）、`29.97`（=30000/1001）、`59.94`（=60000/1001）
  或 `30000/1001` 这样的分数。
- `program.drop_frame`：29.97/59.94 是否按 SMPTE 丢帧计数；时码里用 `;`
  分隔帧号也会自动按丢帧解析。
- 每个文件的 `program_start` 是**该文件第一帧（解码序第 0 帧）对应的节目
  时码**——人工标注只需锚定一个已知点（如现场可见的节目钟、打板/同步标记）。
- `path` 相对于 manifest 所在目录；`fps` 可省略，省略时用 ffprobe 探测的
  真实帧率（`r_frame_rate`）与帧数计算段长。文件级 `fps` 仅在探测不可信时
  作为覆盖。
- 同一机位的文件按节目时间排序后允许任意间隙与重叠；文件 `id` 全局唯一。

### CSV（人工表格，适合Excel/Numbers 填写）

列头（中英文别名均可）：

```
camera_id,camera_label,file_id,path,program_start,fps,program_date,program_fps,notes
```

见 `samples/annotation.csv`。`program_date`、`program_fps` 至少在一行填写；
`path` 相对 CSV 所在目录。29.97 节目默认按丢帧处理（可用 `program_drop`
列显式控制）。

## 时码与跨午夜日期规则

1. 内部统一用**连续秒坐标**（精确分数 `Fraction`）：零点是
   `program.date` 当天 00:00（场地本地时间，工具不做时区换算——所有标注与
   素材都在同一台时钟的本地日历里）。
2. 时码可带日期前缀：`YYYY-MM-DD HH:MM:SS:FF`、
   `YYYY-MM-DDTHH:MM:SS:FF`、`YYYY/MM/DD ...`；不带日期时归属
   `program.date`（查询命令可用 `--date` 指定默认日期）。
3. 跨午夜后坐标继续累加（≥86400），**日历日期滚动到次日，HH 字段按 24
   取模显示**；`24:00:00:00` 接受为边界 instant，等同次日 `00:00:00:00`
   （坐标 86400）。
4. 一个跨午夜的文件段，结束坐标由锚点加真实时长得到；即使结束时码显示为
   次日凌晨，区间也不会回绕成当天而倒挂。
5. 丢帧时码按 SMPTE ST 12-1 标准跳号：非整十分钟的分钟开头跳过帧
   `0,1`（29.97）或 `0..3`（59.94）；`00:01:00;00` 这种被跳掉的标签会
   直接报错而不是静默解析。
6. 坐标↔标签的反格式化按“该瞬间节目网格上正在显示的帧”取整，因此非整数
   帧率下显示的帧字段可能与输入标签相差 0–1 帧，这是正确行为。

### 为什么不能直接用标称帧号

节目时码的帧字段是**节目时钟网格**的编号；机位文件有自己的真实帧率
（例如节目 25fps、机位 29.97fps，或节目按 24 格标注 23.976 素材）。
朴素做法 `文件帧号 = 时码总帧数` 会把别的网格的编号塞进文件。本工具的映射是：

```
节目坐标 Q（秒，连续）
  → 文件内目标媒体时间 t = 文件首帧 PTS + (Q - 锚点节目坐标)
  → 文件解码帧 k = floor((Q - 锚点) × 文件真实 fps)
  → 用 ffmpeg select=eq(n,k) 抽取该真实解码帧，并在结果里记录
    frame_index / frame_pts / 文件帧率 / 该帧对应的节目时码
```

代理瓦片用同一映射，并对抽帧窗口加 `-fps_mode passthrough`，避免 ffmpeg
默认 CFR 同步为选中窗口补重复帧。

## 命令参考

| 命令 | 作用 |
|---|---|
| `tc <时码> [--fps R] [--df] [--date D]` | 解析/反格式化一个时码，查看连续坐标与日期 |
| `probe <视频>` | ffprobe 真实编码/帧率/帧数/时长/音频流 |
| `validate <manifest>` | 加载标注、探测素材，列出每机位段、间隙、重叠及候选 |
| `find <manifest> --tc T [--date D] [--json F]` | 查找节目时码在各机位的文件/帧候选（重叠全列） |
| `grab <manifest> --tc T --outdir D [--camera C] [--pick C=F] [--html]` | 导出实际画面 PNG + `grab_report.json` + 可选 HTML 报告 |
| `proxy <manifest> --from T --to T --out M.mp4 [--cameras A,B] [--pick C=F] [--policy ask\|first\|last] [--fps 25] [--tile 480x270] [--audio mix\|silence]` | 生成分屏代理 + `<out>.plan.json` 时间来源清单 |
| `demo <dir>` | 生成自包含带帧号样例数据集 |
| `selftest [--workdir D]` | 运行 19 项端到端自验证 |

退出码约定：`0` 成功；`1` 运行/渲染错误；`2` 标注/时码参数错误或重叠需要
选择；`3` ffmpeg/媒体读取失败；`4` grab 无任何可导出画面。

## 代理片与缺段占位

- 输出固定布局：顶部信息条（项目范围、输出帧率）、每机位一个等宽瓦片
  （默认 480×270，源画面按比例缩放并补黑边）、底部全局节目时钟与输出帧号。
- 输出帧网格默认 25fps；帧数 `N = floor(区间秒数 × fps)`，视频时长
  `N/fps`；音频床按 `N × 48000/fps` 生成精确样本数的 PCM WAV 再编码 AAC，
  混合所选片段的音频（`--audio mix`，按锚点偏移放置、重叠处饱和混音）或
  静音（`--audio silence`）。ffprobe 实测音视频时长差在一帧以内。
- 无文件覆盖的时隙渲染琥珀色占位卡，内容包括：机位 id、`NO COVERAGE`、
  缺口的节目时间边界（含日期）、紧邻的前/后文件 id、当前节目时间；
  同时写入 `<out>.plan.json` 的 `cameras[].gaps/runs`，逐条记录每个输出
  帧段用了哪个源文件的哪个帧窗口，或哪个缺口及其来源。
- 重叠处理：默认 `--policy ask`，检测到范围内重叠且该机位没有 `--pick`
  时，列出每个重叠区间的全部候选文件与对应命令并退出，不生成代理；
  `--policy first/last` 采用确定性顺序（按锚点时间、文件 id）；
  `--pick A=A1` 为指定机位指定候选文件（可重复）。

## 在真实素材上使用的建议流程

1. 用 `ffmpeg -i`/`vsync probe` 确认每台机位文件的真实帧率与是否有音频。
2. 与现场节目钟/同步标记核对，为每个文件填写一个 `program_start`
   （CSV 最快）；同一机位多文件直接逐行列出，不用预先整理成无重叠。
3. `vsync validate` 检查路径，并查看工具自动算出的间隙/重叠是否与现场
   认知一致；重叠区间应通过人工比对画面/声音后用 `--pick` 决定。
4. 对关键节目时间点跑 `find` + `grab --html`，打开 HTML 报告逐机位核对
   导出画面（报告里嵌了 PNG 与定位元数据）。
5. 选定要预审的范围跑 `proxy`，先用 `--policy ask` 看候选，再带
   `--pick` 或 `--policy first` 出片；用 ffprobe 或播放器核对时长与占位段。

## 目录结构

```
video-sync/
├── README.md              # 本文件
├── check.sh               # 单测 + 自检一键脚本
├── vsync.sh               # 启动包装（设置 PYTHONPATH 后 python3 -m vsync）
├── vsync/                 # Python 包（包目录与启动脚本同名前缀，互不冲突）
│   ├── timecode.py        # 时码/帧率/丢帧/跨午夜日期规则（精确 Fraction）
│   ├── font.py            # 5x7 点阵字、RGB Canvas、模板 OCR、帧差
│   ├── media.py           # ffprobe 探测、ffmpeg 精确抽帧/抽音频/编码
│   ├── manifest.py        # JSON/CSV 标注加载与校验
│   ├── timeline.py        # 段模型、时间→真实帧映射、间隙/重叠分析
│   ├── sample.py          # 自生成带帧号样例数据集
│   ├── proxy.py           # 分屏代理规划、占位卡、混音、合成编码、plan JSON
│   ├── report.py          # JSON/HTML 查找报告
│   ├── selftest.py        # 19 项端到端像素级验证
│   └── cli.py / __main__.py
├── tests/                 # unittest：时码向量、时间线、字体、E2E 自检
├── tools/selftest.py      # 自检命令行入口
└── samples/               # 随仓库提供的自生成样例（6 片段 + manifest + CSV）
```

仓库根目录原有的 `renderer/`（独立 Canvas 2D 场景基线，与本工具无关）
未被修改，其 `npm test` 仍为 6/6 通过。

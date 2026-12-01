# 时间接触表离线生成器（contact_sheet）

为月度片库的后期特效片生成**按编辑速度曲线取关键画面**的时间接触表：输入原片、
输出时间点与分段速度曲线，支持停格、倒放、再次经过同一位置（含 VFR 变帧率），
输出接触表、单帧、映射明细与中文报告，并用烧录帧编号的可生成测试片自动校验取帧。

- 语言：Python 3.9+（**仅标准库**，不需要 pip 安装任何包）
- 外部依赖：本机 `ffmpeg` / `ffprobe`（PATH 中，或用 `--ffmpeg/--ffprobe`、
  `FFMPEG/FFPROBE` 环境变量指定）。已在 macOS + ffmpeg 9 + Python 3.14 验证。
- 不依赖 Pillow，也不依赖 ffmpeg 的 `drawtext`（部分 Homebrew ffmpeg 未编译
  libfreetype）：帧编号、接触表标注全部由内置 5×7 位图字体 + 纯 Python PNG
  编解码/合成完成。

仓库里的 `renderer/` 是任务初始快照自带的 Canvas 2D 场景基线（Node 测试），
与本工具相互独立，未做改动。

---

## 一条命令看完整效果

```sh
bash tools/demo.sh        # 或: make demo
```

它会：

1. 用 `contact_sheet fixture` 生成带帧编号的测试原片到 `work/demo/fixture/`：
   - `masters/frame_000000.png …`：逐帧母版（画面里烧录大号十进制帧号 +
     12-bit 帧号条码 + 运动标记点）；
   - `numbered_cfr.mp4`：30fps 恒定帧率 H.264（贴近真实交付片）；
   - `numbered_vfr.mkv`：FFV1 无损 + 真实三段变帧率时间戳
     （30 / 15 / 10 fps，`setpts` 分段斜率生成，不是丢帧模拟）；
   - `layout.json`：帧号/条码位置规格，供自动识别。
2. 用 `examples/plan_demo.json`（CFR，29 个输出时刻、8 个曲线段）跑
   `generate --check-video`，覆盖正放、smoothstep 缓动、停格（同一帧连出 5 格）、
   三段倒放、跨段回访同一源帧、曲线空隙、边界映射跳变、倒越过首帧、正越片尾。
3. 用 `examples/plan_vfr.json`（VFR，25 个时刻）跑第二条曲线并做**母版逐像素
   精确校验**。
4. 对 CFR H.264 结果做**烧录帧号 OCR + 条码识别校验**。
5. 运行 `python3 -m unittest discover -s tests -v`（25 个测试，含 4 个真实
   ffmpeg 端到端测试）。

所有产物在 `work/demo/`（已被 `.gitignore` 忽略）。预期校验结论：
VFR 24/24 个有效格与母版像素完全一致；CFR 26 个有效格的帧号 OCR 与条码
全部等于映射帧号；缺失格（空隙 / 越界）只出红色占位，不抽取邻帧。

只想跑测试：`make test`（或 `PYTHONPATH=. python3 -m unittest discover -s tests -v`）。

不想先生成测试片也可以直接试：示例计划的默认源指向仓库自带的 82KB 帧编号
样例片 `examples/sample_output/frame_numbered_source_sample.mp4`：

```sh
python3 -m contact_sheet generate --plan examples/plan_demo.json --outdir work/quick
```

`examples/sample_output/` 还附有一次完整运行的接触表、重复帧汇总图、中文报告、
CSV 明细与校验报告快照。

---

## 日常用法

```sh
# 1) （可选）生成自己的帧编号校验片
python3 -m contact_sheet fixture --outdir work/fixture --frames 150

# 2) 按计划生成接触表
python3 -m contact_sheet generate \
  --plan examples/plan_demo.json \
  --source /path/to/源片.mp4 \
  --outdir work/out_demo \
  --check-video

# 3) 校验取帧（无损片用母版逐像素；测试片可用 layout 做 OCR/条码）
python3 -m contact_sheet verify --outdir work/out_demo \
  --masters work/fixture/masters --check exact
python3 -m contact_sheet verify --outdir work/cfr_out \
  --layout work/fixture/layout.json --check glyph

# 4) 生成带映射标注的帧序核对视频（每格默认 1 秒）
python3 -m contact_sheet check-video --outdir work/out_demo --fps 1

# 5) 查看源片帧表摘要（帧率/PTS/帧数）
python3 -m contact_sheet probe --source /path/to/源片.mp4
```

`generate` 常用覆盖参数：`--times "0,0.5,1.25"`（临时替换采样点）、
`--columns 4`、`--cell-width 960`（格子画面像素宽；`0`=源原生）、
`--cells-per-sheet 24`（分页）、`--label-scale 2`、`--snap-eps 0.000001`、
`--strict`（有缺失时刻时退出码 2，便于 CI）。

也可以用根目录的薄封装 `python3 tools/make_test_footage.py` 生成测试片，
或直接 `python3 contact_sheet/cli.py ...`（会自动把仓库根加入 `sys.path`）。

---

## 计划文件格式（编辑器速度曲线）

计划是一个 UTF-8 JSON。时间单位全部为**秒**；源时间时钟与
`ffprobe -show_frames` 的 `pts_time` 一致（即源片真实呈现时间轴，
VFR 也按实际 PTS）。

```json
{
  "title": "可选的中文标题（只进 report.md，不进接触表位图）",
  "source": "path/to/source.mp4",          // 可被 --source 覆盖；相对路径相对当前目录，
                                           // 找不到时再相对计划文件目录解析
  "snap_eps": 0.000001,                    // 帧边界浮点贴边容差(秒)
  "jump_eps": 0.0001,                      // 曲线跳变判定容差(秒)
  "samples": [                             // 输出时间点 = 接触表格子，按 t 排序编号
    {"t": 0.10, "id": "s1", "note": "可选备注（进 CSV/报告）"},
    0.5                                      // 也允许直接写数字
  ],
  // 也可以不写 samples，改用 "sample_step": 0.25 或 "sample_count": 40 自动生成
  "segments": [ /* 分段速度曲线，按 start 排序，不允许时间重叠 */ ],
  "sheet": {
    "title": "SHEET HEADER TITLE (ASCII 位图字体)",
    "columns": 3,            // 0 = 按 max_sheet_width 自动
    "cell_width": 0,        // 格子画面宽；0 = 源原生宽度（超过 max_cell_width 才缩小）
    "max_cell_width": 1280, // 原生帧过宽时的布局上限；单帧始终导出原生分辨率
    "max_sheet_width": 2600,
    "cells_per_sheet": 12,  // 每页格子数，超出分页 contact_sheet_02.png ...
    "label_scale": 2,       // 标注位图字号 1..4
    "margin": 24, "gap": 18
  }
}
```

### 段（segment）的四种形态

每段把输出时间 `t_out` 映射为源时间 `t_src = S(t_out)`：

1. **恒定速率 `rate`**（速度曲线的基本段）

   ```json
   {"id": "fwd", "kind": "rate", "start": 0.0, "end": 2.0,
    "source_at_start": 0.0, "rate": 1.0}
   ```

   `S(t) = source_at_start + rate*(t-start)`。`rate > 0` 正放（2=快放，
   0.5=慢放），`rate < 0` 倒放（-1 正常倒放），`rate = 0` 退化为停格并在
   诊断中标出。也可以不给 `rate`，改给 `source_end`，由源跨度/输出时长反推。

2. **显式停格 `freeze`**

   ```json
   {"id": "hold", "kind": "freeze", "start": 3.0, "end": 4.2, "source": 2.5}
   ```

   整段保持源时间 2.5s（命中该时刻所在帧）；段内多个采样点会复用同一源帧，
   接触表逐格标注并进入重复帧汇总。

3. **缓动曲线 `ease`**（速度随时间变化的分段）

   ```json
   {"id": "slow", "kind": "ease", "start": 2.0, "end": 3.0,
    "source_start": 2.0, "source_end": 2.6, "easing": "smoothstep"}
   ```

   `easing` 可选 `linear / ease_in / ease_out / ease_in_out / smoothstep`；
   `source_end < source_start` 即倒放缓动。段内瞬时速度（导数）写入映射明细。

4. **关键点折线 `keyframes`**（一段内任意变速、换向、多次经过同一位置）

   ```json
   {"id": "tour", "kind": "keyframes", "start": 0.0, "end": 4.0,
    "keyframes": [
      {"t": 0.0, "src": 0.0}, {"t": 1.0, "src": 2.0},
      {"t": 2.0, "src": 0.0}, {"t": 3.0, "src": 2.0}, {"t": 4.0, "src": 1.0}
    ]}
   ```

   关键点按输出时刻排序、不可重复；`start/end` 可省略（默认取首末关键点）。
   折线上同一 `src` 会在不同输出时刻被再次经过，重复帧分组自动处理。

### 边界与断点语义

- 相邻段首尾相接时，边界时刻归**从该点开始的后一段**（与播放器在切点的
  取帧一致）；最后一段的终点按闭区间处理。
- 段与段之间允许留空：空隙内的采样状态为 `missing / no_curve_coverage`，
  诊断报告记为 `coverage_gap`（含首段之前、末段之后的采样范围缺口）。
- 相接两段在边界的映射源时间不一致时，记为 `mapping_jump`（剪辑/曲线断点，
  给出两侧源时间与 Δ）；速度符号反转记为方向变化（正放/倒放切换）。
- 零时长段、零源跨度的“运动”段、`rate=0`、关键点相邻源时间不变等，
  进入报告的**退化曲线**清单（合法停格另列 `freeze_segments`）。

---

## 帧边界与“查不到就不取邻片”

1. `ffprobe -show_frames` 枚举视频流全部帧，按 `pts_time` 排序并赋予 0 基
   帧序号；该序号与 ffmpeg `select=eq(n,N)` 过滤器看到的帧序号一致
   （端到端测试用烧录帧号 + 母版像素比对验证，含 H.264 B 帧与 VFR）。
2. 帧 `i` 的真实呈现区间为 `[pts_i, pts_{i+1})`，末帧到片尾边界
   （优先末帧 duration，其次容器 duration，再其次中位间隔/平均帧率推算）。
3. 曲线请求的源时间 `t` 用二分落入对应区间：`t == pts_i` 归帧 `i`
   （边界归新帧）；`snap_eps` 只用于吸收浮点噪声的贴边修正，并在
   `near_boundary` / `snap_delta` 中透明记录。
4. `t < 首帧 PTS - eps` → `missing / before_source_start`；
   `t > 片尾边界 + eps` → `missing / after_source_end`；
   输出时刻无曲线 → `missing / no_curve_coverage`。
   **缺失格不参与抽帧、没有单帧文件、接触表显示红色 NO FRAME 占位**，
   代码路径中不存在“最近邻帧回退”。测试明确断言缺失槽位无帧文件。
5. 抽帧用单次（或每 128 帧分块的）`select=eq(n\,…)` 扫描，
   `-fps_mode passthrough -pix_fmt rgb24` 输出 PNG 序列，按升序与请求帧号
   一一对应并校验输出数量；唯一源帧存 `by_source/frame_{index:06d}.png`，
   每个输出格子硬链/复制到 `frames/slot_{slot:04d}.png`（同帧多格内容相同）。

---

## 同一源帧多次出现与文字可读性

- 按 `(源片, 帧序号)` 分组重复：主接触表中重复格用**琥珀色加粗边框**，
  标注行 `DUP SAME Fxxxxx AT #003,#007,…` 写明同帧的全部其它格子；
- 额外生成 `duplicates_sheet.png`：每个重复帧一张大图 + 全部出现位置
  （格子号、输出时刻、曲线段），并导出长表 `duplicates.csv`；
- 每个格子的标注带在画面**下方**，不遮挡片中文字；
- 格子画面默认按源原生宽度绘制（测试片 640px 即 1:1，帧号清晰可读），
  只有源宽超过 `max_cell_width` 或显式 `--cell-width` 时才缩放
  （缩小用盒式平均，对文字更友好）；
- 所有单帧始终以原生分辨率导出在 `frames/`，需要逐帧核对文字时直接看单帧。

---

## 输出目录

```
<outdir>/
├── contact_sheet_01.png …      # 分页接触表（单页时另有 contact_sheet.png 副本）
├── duplicates_sheet.png        # 重复源帧汇总（无重复时不生成）
├── mapping.csv                 # 每格一行全字段明细（UTF-8 BOM，Excel 可开）
├── duplicates.csv              # 重复帧长表（每出现一次一行）
├── mapping.json                # 全量映射 + 完整帧表 + 诊断 + 产物清单
├── report.md                   # 中文报告：边界表/重复/片尾/断点/退化曲线/产物
├── frames/slot_XXXX.png        # 每个输出格子一张原生分辨率单帧（缺失格无文件）
├── by_source/frame_XXXXX.png   # 每个唯一源帧一张（抽帧产物）
└── verification/
    ├── verify_report.json/.md  # verify 结果
    ├── labeled/slot_XXXX.png   # check-video 的带标注帧
    └── mapping_check.mp4       # check-video 生成的帧序核对视频
```

`mapping.json` 的 `slots[]` 每格含：输出时刻、采样 ID/备注、曲线段/类型/速度、
曲线请求源时间、状态与缺失原因、真实帧序号、帧 PTS、画面边界起止、贴边修正、
是否贴边界/片尾窗口、同帧其它格子、文件相对路径。

---

## 校验体系（任务要求 5 的落地）

- `contact_sheet fixture` 生成的测试片把**帧编号烧进画面**（人眼可读）并附带
  12-bit 条码（机器可读）；`layout.json` 记录版式。
- `contact_sheet verify` 三种检查：
  - `exact`：导出帧与渲染母版逐像素比对（对 FFV1 无损 VFR 片应完全一致）；
  - `glyph`：用内置字模对烧录帧号做模板匹配 OCR（对 H.264 有损片鲁棒，
    同时解码角落条码）；
  - `auto`：按提供的 `--masters/--layout` 自动选择。
- `tests/` 共 25 个测试：字模完整性与绘制-识别往返、PNG 编解码/缩放、
  曲线四种段型/边界归属/空隙/跳变/退化/重叠拒绝、合成 CFR/VFR 帧表落帧与
  严格缺失/重复分组/片尾事件，以及 4 个真实 ffmpeg 端到端测试
  （VFR 映射断言、9 格母版像素一致、核对视频帧数=格子数、H.264 OCR+条码全过）。
- `tools/run_demo.py` 与 `tools/demo.sh` 是可重复的验收脚本；
  本次开发机上 `bash tools/demo.sh` 与 `python3 -m unittest discover -s tests`
  均全部通过。

在自己的素材上做人工校验时：先用 `probe` 看帧表，再用小段计划 +
`--cells-per-sheet` 少格子试跑，对照 `frames/` 单帧与 `report.md` 的边界表；
VFR 素材无需任何特殊参数，引擎以 ffprobe PTS 为唯一时钟。

---

## 目录结构

```
contact_sheet/          # 生成器包
  __main__.py / cli.py  # python3 -m contact_sheet 入口与子命令
  curve.py              # 计划 schema、四种速度曲线求值、断点/退化诊断
  ffprobe.py            # ffmpeg/ffprobe 调用、视频信息与帧边界表
  mapping.py            # 曲线时间 -> 真实帧区间落帧、缺失、重复分组、片尾事件
  extract.py            # ffmpeg select 批量精确抽帧与单帧落位
  bitmapfont.py         # 5x7 ASCII 位图字体 + 数字模板匹配
  pngcodec.py           # 纯标准库 PNG 读写（RGB/RGBA/灰度/调色板）
  gfx.py                # 画布图元、文字、图像缩放
  compose.py            # 接触表 / 重复帧汇总图排版绘制
  report.py             # mapping.csv/json、duplicates.csv、report.md
  verify.py             # 母版像素 / 帧号 OCR / 条码校验
  checkvideo.py         # 带映射标注的核对视频
  fixture.py            # 帧编号测试片（CFR H.264 + VFR FFV1）生成器
tools/
  make_test_footage.py  # fixture 的薄封装
  run_demo.py           # 端到端演示驱动
  demo.sh               # 一键演示 + 测试
examples/
  plan_demo.json        # CFR 全行为演示计划（配合 fixture 默认参数）
  plan_vfr.json         # VFR 三段帧率演示计划
tests/                  # 25 个 unittest（含 ffmpeg 端到端）
Makefile / README.md / .gitignore
renderer/               # 初始快照自带的 Canvas 2D 基线（Node，与本工具无关）
```

## 设计边界

- 只处理视频流；音频不参与取帧（接触表是画面产物）。
- 帧序号对应 ffmpeg 解码/过滤器帧序；对极少数带异常编辑列表/旋转元数据的
  素材，画面尺寸以抽出的 PNG 实际尺寸为准，帧顺序仍以 ffprobe PTS 排序为准；
  如需要可对该素材先用 ffmpeg 归一化（重编码为 CFR/标准 MP4）再跑。
- 计划与产物路径建议用相对仓库根或绝对路径；报告中的时间全部来自源片 PTS 时钟，
  不要把输出时间轴与源时间轴混为一谈——二者由曲线段显式映射。

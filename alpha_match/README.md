# alpha_match —— 彩色画面 / 灰度遮罩双片离线核对与 RGBA 合成

特效组把**彩色画面**和**透明度（灰度短片）**分成两份文件交付，两份素材可能相差一两帧。
直接按解码顺序两两合并，透明边缘就会和画面错位。本工具用 Python 标准库 + 本机
`ffmpeg/ffprobe` 把两份素材放到**各自的显示时间轴（PTS）**上做带约束的最近匹配，
产出核对记录、首处错位预览和逐帧 RGBA PNG。

- 零第三方 Python 依赖（只需 Python 3.9+ 与本机 ffmpeg/ffprobe）。
- 输入容器支持 MP4 / MOV（编码不限：H.264、ProRes、qtrle、PNG-in-MOV 等，
  只要本机 ffmpeg 能解码）。
- 匹配规则完全确定、可审计；不做任何“用上一帧遮罩补齐”的隐式行为。

## 目录内容

```
alpha_match/
  alpha_match.py      # 工具本体（单文件 CLI）
  make_fixtures.py    # 生成 9 组确定性小素材（覆盖全部规定场景）
  selftest.py         # 端到端自检（生成素材→跑 CLI→断言像素/记录/报错）
  test_alpha_match.py # 核心匹配/范围/PNG/路径规则的单元测试
  README.md           # 本文档
```

## 1. 环境检查

```sh
python3 --version          # 需要 3.9+（开发验证环境为 Python 3.14）
ffmpeg -version | head -1  # 需要本机 ffmpeg（开发验证版本 9.0.2）
ffprobe -version | head -1
# macOS 如未安装：brew install ffmpeg
```

在仓库根目录下，以下命令均使用 `tmp/alpha_fixtures/` 作为素材目录
（`tmp/` 已在 `.gitignore` 中，生成的媒体不会进仓库）。

## 2. 30 秒快速开始

```sh
# 1) 生成全部演示素材（约几秒钟，全部为 160x120 小文件）
python3 alpha_match/make_fixtures.py

# 2) 只核对：时间表 + 报告 + 首处错位预览，不写 PNG
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/aligned/color.mov \
  --mask  tmp/alpha_fixtures/aligned/mask.mov \
  -o tmp/alpha_out/aligned_check

# 3) 核对并导出逐帧 RGBA PNG（默认遇缺失即停在检查阶段）
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/aligned/color.mov \
  --mask  tmp/alpha_fixtures/aligned/mask.mov \
  -o tmp/alpha_out/aligned_export
# 产物：
#   tmp/alpha_out/aligned_export/rgba/color_0000.png ... color_0007.png
#   timeline.csv / mask_timeline.csv / report.json / preview_contact.png
```

## 3. 时间轴与遮罩偏移约定（重要）

- 每一帧的显示时间来自 `ffprobe -show_frames` 的 `pts_time`（秒），
  帧顺序即 ffmpeg/ffprobe 的解码输出（显示）顺序。
- 用户提供的 `--mask-offset δ` 是**带符号秒数**，施加在遮罩时间轴上：

  ```
  遮罩公共时间 m'_j = mask_pts_j + δ
  匹配距离 = |color_time_i − m'_j|
  记录差值 delta = color_time_i − m'_j
  ```

  - `δ > 0`：遮罩时间轴整体向后推（遮罩帧在公共时间轴上更晚出现）。
    例如两份都是 30fps、同序号对齐，而遮罩比画面**早到 10ms** 交付时，
    用 `--mask-offset +0.01` 把遮罩推回；此时 `delta ≈ −0.010s`。
  - `δ < 0`：遮罩整体提前。
  - 偏移可以是小数（非整帧），如 `0.01`、`0.0166666667`（半帧）。
- 当 `|δ|` 小于半个帧间隔时，同序号帧仍是最近匹配；超过半帧后最近序号
  会自然重映射——这正是“按时间轴而不是按解码顺序合并”的意义。

## 4. 匹配规则（与代码、单元测试一致）

对彩色帧按播放顺序 `i = 0..Nc-1` 依次处理：

1. 候选遮罩 = 所有**尚未使用**且 `|c_i − (m_j + δ)| ≤ --tolerance`
   （默认 0.05s）的遮罩帧；
2. 取候选中 `(距离升序, 遮罩序号升序)` 最小者 —— 每帧取实际时间最近的
   可用遮罩；**等距时固定取序号更小（更早）的遮罩**，结果唯一、可复现；
3. 每个遮罩**至多使用一次**，命中后标记占用；
4. 若不考虑占用时的全局最近遮罩 `preferred` 已被更早的彩色帧拿走，
   该行标记 `contested`，并在报告 `contention_events` 中记录竞争双方；
5. 窗口内没有可用遮罩时该彩色帧记为 `missing`，原因：
   - `tolerance_exceeded`：容差内根本没有遮罩；
   - `mask_frames_already_used`：容差内有遮罩，但都已被前面的彩色帧占用
     （连续帧竞争同一遮罩的典型结果）。

遮罩侧审计（`mask_timeline.csv` 与 `report.json.anomalies`）把每段
连续未使用遮罩聚成 run，三类问题分别可见：

| 现象 | 记录位置 | 分类/字段 |
|---|---|---|
| 遮罩早到（头部多出） | `mask_timeline.csv` / `early_mask_runs` | `category=early_head` |
| 末尾缺帧（遮罩提前结束） | `timeline.csv` 缺失行 / `tail_missing_color_frames` | `zone=after_mask_end` |
| 遮罩末尾多出整段 | `mask_timeline.csv` / `extra_tail_mask_runs` | `category=extra_tail`（含起止序号、帧数、时间） |
| 时间跨度内多余遮罩段 | `unused_middle_mask_runs` | `category=unused_middle` |

## 5. 灰度 → 透明度

`--mask-range` 声明灰度值的范围（工具按 8-bit 灰度字节解释 ffmpeg 解码结果）：

- `full`（默认）：全范围，`g=0→alpha=0`，`g=255→alpha=255`，线性映射；
- `limited`：有限/TV 范围，黑场 16、白场 235
  （`alpha = clamp(round((g−16)×255/(235−16)))`），越界钳到 0/255；
- `custom --mask-black B --mask-white W`：自定义端点，要求
  `0 ≤ B < W ≤ 255`，否则报“灰度范围非法”；
- 任何模式下都可用 `--mask-black/--mask-white` 显式覆盖端点；
- `--invert`：映射后 `alpha = 255 − alpha`（灰度越暗越不透明）。

判断素材实际范围可参考：

```sh
ffprobe -v error -select_streams v:0 \
  -show_entries stream=color_range,pix_fmt,codec_name -of csv=p=0 mask.mov
# 也可直接看解码灰度的 min/max（下面一次性统计，仅诊断用）：
ffmpeg -hide_banner -loglevel error -i mask.mov -f rawvideo -pix_fmt gray - \
  | python3 -c "import sys; d=sys.stdin.buffer.read(); print('gray min/max:', min(d), max(d))"
```

## 6. 输出文件

以 `-o OUT` 为输出目录：

| 文件 | 内容 |
|---|---|
| `timeline.csv` | **按原彩色帧顺序**的逐帧时间表。列：`color_index, color_time, mask_index, mask_time_raw, mask_time_shifted, delta_color_minus_mask, abs_delta, status, zone, reason, preferred_mask_index, preferred_delta, tie_break, contested, notes` |
| `mask_timeline.csv` | 按遮罩帧顺序的审计表：每帧时间、偏移后时间、是否被用、被哪个彩色帧使用、分类、所属 run_id |
| `report.json` | 输入探测信息、本次选项、计数汇总、四类异常 run/列表、竞争事件、首处错位锚点、导出状态 |
| `preview_contact.png` | 首处错位锚点前后各 `--preview-frames`（默认 2）帧的接触表；每一行一个彩色帧，三栏为 **原画面（叠黄色遮罩边界）/ 灰度遮罩（青色边界，缺失行显示未被使用的候选并红框标注）/ 棋盘格上的合成结果（红色合成边界）**；行内标注帧号、时间、匹配遮罩、差值或缺失原因 |
| `rgba/color_XXXX.png` | 仅 `export` 且导出继续时写出：逐帧 160… 实际为输入同尺寸 RGBA PNG，序号为**原彩色帧序号**补零 |

自定义路径：`--timeline`、`--mask-timeline`、`--report`、`--preview-path`；
`--no-preview` 关闭预览；`--frame-prefix` 改 PNG 前缀。

## 7. 缺失遮罩的两种策略（`export --on-missing`）

- `fail`（**默认**）：只要存在缺失彩色帧，导出停在**检查阶段**——
  仍写出 `timeline.csv`、`mask_timeline.csv`、`report.json` 和预览图，
  但**不创建/不写 `rgba/` PNG**，进程以退出码 `2` 结束，stderr 列出
  末尾缺帧序号与早到/多出段，并提示调整偏移、容差或改用 empty。
  `check` 子命令永远只做核对、不写 PNG。
- `empty`：继续导出全部彩色帧；缺失帧写出**全透明 RGBA PNG**
  （alpha 全 0），文件名保留原帧序号（如 `color_0004.png`），
  时间与序号仍在 `timeline.csv` 中可查。**不会**用前一帧遮罩补齐，
  也不会复制相邻帧。

## 8. 可定位报错（均以退出码 2 结束）

| 触发条件 | 报错要点 |
|---|---|
| 输入路径不存在 / 不是文件 | `输入素材不存在或不是文件: <绝对路径>` |
| 彩色与遮罩宽高不一致 | `尺寸不合：彩色素材为 WxH（路径），遮罩为 WxH（路径）`，并给出 ffmpeg 缩放命令 |
| 范围端点非法 / custom 缺端点 | `灰度范围非法：--mask-black=.. 必须严格小于 --mask-white=..` 等，带选项名与取值 |
| 两个输出路径解析为同一文件 | `输出路径重叠：<角色A> 与 <角色B> 解析为同一路径: <路径>` |
| 输出路径等于输入素材 | `输出路径与输入素材重叠，可能覆盖源文件：<角色> -> <路径>` |
| 输出路径类型冲突（文件位是目录 / 目录位是文件） | `输出路径类型冲突：...` |
| `--tolerance < 0`、偏移非有限数、预览帧数为负 | 对应参数校验消息 |
| 找不到 ffmpeg/ffprobe | 提示安装或用 `--ffmpeg-bin/--ffprobe-bin` 指定 |

## 9. 规定场景：素材生成办法与命令

推荐用生成器一次性产出 9 组带确定性图案和精确帧数/帧率的素材
（彩色主体与遮罩主体几何一致，便于肉眼核对边界；遮罩为无损
PNG-in-MOV gray，灰度值逐字节可控）：

```sh
python3 alpha_match/make_fixtures.py
# 自定义输出目录：
python3 alpha_match/make_fixtures.py --out "$TMPDIR/alpha_fixtures"
```

下面三条命令对应题目要求覆盖的三种情况（均已在本机验证；
自检脚本 `alpha_match/selftest.py` 对每条都有断言）。

### 场景 A：非整帧偏移（`offset_noninteger/`，12+12 帧 @30fps）

```sh
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/offset_noninteger/color.mp4 \
  --mask  tmp/alpha_fixtures/offset_noninteger/mask.mov \
  -o tmp/alpha_out/A_offset \
  --mask-offset 0.01            # 10ms ≈ 0.3 帧（30fps 帧间隔 33.3ms）
```

预期：12/12 命中、同序号匹配；`timeline.csv` 每行
`delta_color_minus_mask ≈ -0.010000`；`report.json.first_mismatch.kind
= "timing_offset"`，锚点 C0000；预览中黄色遮罩边界相对彩色主体有
约 0.3 帧的系统性错位。符号反向验证：把 `0.01` 换成 `-0.01`，
差值变为 `≈ +0.010000`。

### 场景 B：连续两帧竞争同一个遮罩（`compete/`，彩色 6 帧 @30、遮罩 3 帧 @15）

遮罩时间点为 `0, 1/15, 2/15`；加 `--mask-offset 0.0166666667`
（= 半帧）后，每个遮罩恰好落在一对相邻彩色帧的中间，是这两帧共同的
最近遮罩。容差收紧到 20ms：

```sh
# 默认 fail：C1/C3/C5 竞争失败 -> 停在检查阶段，退出码 2，不写 PNG
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/compete/color.mp4 \
  --mask  tmp/alpha_fixtures/compete/mask.mov \
  -o tmp/alpha_out/B_compete_fail \
  --mask-offset 0.0166666667 --tolerance 0.02
# 记录要点：
#   C0 -> M0 命中；C1 missing reason=mask_frames_already_used,
#   preferred_mask_index=0, contested=true（M0 已被 C0 占用）
#   report.anomalies.contention_events = [C1->M0, C3->M1, C5->M2]
#   预览锚点 C0001/missing：C1 行面板 C 为纯棋盘格（空帧），
#   面板 B 红框展示未被使用的候选 M0。

# 改用 empty：6 帧 PNG 全写出，C1/C3/C5 为全透明空帧且保留序号
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/compete/color.mp4 \
  --mask  tmp/alpha_fixtures/compete/mask.mov \
  -o tmp/alpha_out/B_compete_empty \
  --mask-offset 0.0166666667 --tolerance 0.02 --on-missing empty

# 放宽容差到 60ms：竞争失败的后一帧改配下一个遮罩（contended matched）
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/compete/color.mp4 \
  --mask  tmp/alpha_fixtures/compete/mask.mov \
  -o tmp/alpha_out/B_compete_wide \
  --mask-offset 0.0166666667 --tolerance 0.06
# C1 -> M1，status=matched 且 contested=true（preferred 仍是 M0）
```

等距固定规则另有单元测试 `test_equidistant_tie_picks_earlier_mask_deterministically`
覆盖（两遮罩与彩色帧等距时永远取序号小者，重复运行结果一致）。

### 场景 C：遮罩在末尾提前结束（`tail_early/`，彩色 8 帧、遮罩 4 帧 @30）

```sh
# 默认 fail：C4..C7 末尾缺帧 -> 退出码 2，记录 tail_missing_color_frames=[4,5,6,7]
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/tail_early/color.mp4 \
  --mask  tmp/alpha_fixtures/tail_early/mask.mov \
  -o tmp/alpha_out/C_tail_fail

# empty：8 帧 PNG 全部写出；color_0004..color_0007.png  alpha 全 0，
# 文件名/序号/时间表时间与原彩色帧一致，没有用上一帧遮罩补齐
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/tail_early/color.mp4 \
  --mask  tmp/alpha_fixtures/tail_early/mask.mov \
  -o tmp/alpha_out/C_tail_empty --on-missing empty
```

### 另外两类记录的命令

```sh
# 遮罩多出整段：彩色 4 帧 / 遮罩 8 帧 -> extra_tail_mask_runs: M4..M7 (count=4)
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/extra_segment/color.mp4 \
  --mask  tmp/alpha_fixtures/extra_segment/mask.mov \
  -o tmp/alpha_out/D_extra

# 遮罩早到：6+6 帧并把遮罩整体提前 70ms -> early_mask_runs: M0..M1
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/head_early/color.mp4 \
  --mask  tmp/alpha_fixtures/head_early/mask.mov \
  -o tmp/alpha_out/E_early --mask-offset -0.07 --tolerance 0.05

# 有限范围 + 反相 + 双 MP4 + 尺寸报错
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/range_limited/color.mp4 \
  --mask  tmp/alpha_fixtures/range_limited/mask_limited.mov \
  -o tmp/alpha_out/F_limited --mask-range limited        # 16->0, 235->255, 128->130
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/aligned/color.mov \
  --mask  tmp/alpha_fixtures/aligned/mask.mov \
  -o tmp/alpha_out/F_invert --invert                       # 0->255, 255->0
python3 alpha_match/alpha_match.py export \
  --color tmp/alpha_fixtures/mp4_pair/color.mp4 \
  --mask  tmp/alpha_fixtures/mp4_pair/mask.mp4 \
  -o tmp/alpha_out/F_mp4pair
python3 alpha_match/alpha_match.py check \
  --color tmp/alpha_fixtures/aligned/color.mov \
  --mask  tmp/alpha_fixtures/bad_size/mask_64x48.mov \
  -o tmp/alpha_out/G_badsize                               # 退出码 2：尺寸不合
```

## 10. 只用 ffmpeg 手工造最小素材（可选）

生成器之外，也可以用 lavfi 直接造“只看时间关系”的极简素材
（纯色/测试图案，适合验证帧计数与匹配；要肉眼看边界错位请用
`make_fixtures.py` 的图案素材）：

```sh
mkdir -p tmp/lavfi && cd tmp/lavfi
# 场景 A 的底子：两份同帧率 12 帧（偏移由工具 --mask-offset 给出）
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "testsrc2=size=160x120:rate=30:duration=0.4" \
  -frames:v 12 -c:v libx264 -pix_fmt yuv420p color12.mp4
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "color=c=white:size=160x120:rate=30:duration=0.4" \
  -frames:v 12 -c:v png -pix_fmt gray mask12.mov

# 场景 B 的底子：彩色 30fps 6 帧 / 遮罩 15fps 3 帧
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "testsrc2=size=160x120:rate=30:duration=0.2" \
  -frames:v 6 -c:v libx264 -pix_fmt yuv420p c30_6.mp4
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "color=c=white:size=160x120:rate=15:duration=0.2" \
  -frames:v 3 -c:v png -pix_fmt gray m15_3.mov
# 工具侧：--mask-offset 0.0166666667 --tolerance 0.02

# 场景 C 的底子：彩色 8 帧 / 遮罩只有 4 帧
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "testsrc2=size=160x120:rate=30:duration=0.3" \
  -frames:v 8 -c:v libx264 -pix_fmt yuv420p c8.mp4
ffmpeg -y -hide_banner -loglevel error -f lavfi \
  -i "color=c=white:size=160x120:rate=30:duration=0.15" \
  -frames:v 4 -c:v png -pix_fmt gray m4.mov

# 如需把偏移直接烤进遮罩文件（等价于工具偏移的另一种做法）：
ffmpeg -y -i mask12.mov -vf "setpts=PTS+0.01/TB" -c:v png -pix_fmt gray mask_shifted.mov
```

## 11. 测试与自检

```sh
# 纯规则单元测试（17 项，不需要 ffmpeg）
python3 alpha_match/test_alpha_match.py -v

# 端到端自检：自动生成素材、跑真实 CLI、逐字节校验 PNG、断言全部场景与报错
python3 alpha_match/selftest.py
```

`selftest.py` 会在系统临时目录下保留一份完整工作产物并打印路径，
结尾输出 `N 通过 / M 失败`，全部通过时退出码 0。

## 12. 实现说明与边界

- 解码：彩色以 `rgb24`、遮罩以 `gray8` 原始流逐帧管道读取
  （`ffmpeg -i ... -f rawvideo -pix_fmt ... -`），帧序号与
  `ffprobe -show_frames` 的时间轴下标对齐并做帧数交叉校验；
  预览只按 `select=between(n,a,b)` 抽取锚点附近帧，不全片落盘。
- 导出：遮罩 alpha 平面按遮罩序号写入临时定长槽文件（内存只持有
  当前帧），彩色帧流式解码、按匹配结果取槽交织成 RGBA，PNG 由
  标准库 `zlib` 直接编码；临时文件用完即删。
- 时间一律以秒为单位的浮点 PTS 计算，CSV 保留 6 位小数；
  相等判定带 1e-6s 微扰（ffprobe 的 pts_time 只打印 6 位小数）。
- 假定两份素材的像素宽高一致（不做 SAR 变形/缩放；尺寸不一致直接报错
  并给出缩放命令）。若素材带旋转/非方形像素，先在交付前转成同尺寸
  方形像素即可。
- 工具只做时间轴匹配与合成，不做光流/运动估计；“最近时间”是唯一
  匹配依据，这与需求规定的规则一致。

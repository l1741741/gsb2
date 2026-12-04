# fieldcheck — 离线隔行场序取样检查工具

面向旧演出数字化素材的修复前核查工具：**Python 标准库 + 本机 ffmpeg/ffprobe**，
不联网、不装第三方 Python 包。修复师先对短区间取样、用画面运动核对场序，
确认后再人工选定场序导出逐行（逐场）检查片。

它解决的问题：隔行素材的登记场序（或片头标签/码流标记）可能与实际素材相反，
直接转换会让运动物体“前进一下又退回来”。本工具对**每个检查区间独立**判定，
不依据片头标记给整片强行指定同一场序。

---

## 1. 能力与需求对照

| 需求 | 实现 |
| --- | --- |
| 固定帧率隔行素材，按请求时间取完整源帧 | `sample` / `analyze` / `report`：时间区间换算为源帧索引 `[i0,i1)`，ffmpeg 输入精确跳转 + `-copyts` + `showinfo` 绝对时间戳交叉核对帧号 |
| 两种场序候选分别形成逐场预览，可追溯源帧号与奇偶场 | `sample` 产出 `candidate_tff/`、`candidate_bff/` 两套有序 PNG 画廊；每张图烧录 `SRC FRAME 000025 TOP/BOTTOM T=…`，文件名含源帧号与 parity，`manifest.json` 记录边界与帧数 |
| 同一小段两种候选逐步对照 + 运动推荐/无法判定 | `compare.html`：同一步号左右并排两个候选的场，可播放/步进；纯 Python 场间 MAD + 块匹配方向，输出 `recommend_tff / recommend_bff / static / scene_cut / ambiguous` 五类 |
| 人工选定场序导出逐行检查片，时间轴等长、每源帧两个时刻 | `export --order tff\|bff`：每场拉伸为完整帧，按选定顺序以 **2× 源帧率** 编码（25fps 源 → 50fps 逐场），N 个源帧 → 2N 个场帧，时长不变；仅视频（`-an`），同名 `.fieldcheck.json` 记录取样边界、实际可用帧数、时长核对、sha256 |
| 同一文件多个区间，定位意见不一致；越界/空区间明确处理 | `report --spec-file`：汇总 `report.md/json`，列出区间间 TFF↔BFF 冲突、切换段内部冲突、静止/切换/歧义分桶、`out_of_range`/`empty` 状态 |
| 已知场序小样 + 全流程走查 | `make-sample` 生成运动方块+静止条带的 `known_tff.mp4` / `known_bff.mp4`（像素来源决定 ground truth），另有 `static_stripes.mp4`、多段相反场序的 `mixed_order.mp4`；`demo` 与 `examples/demo.sh` 自动走通并自检 10 项 |

## 2. 环境

- Python 3.10+（开发验证于 macOS 自带 Python 3.14，仅用标准库）
- 本机已安装 `ffmpeg` 与 `ffprobe` 并在 `PATH` 中（验证版本 ffmpeg 9.0.2；
  用到 `field`、`scale`、`showinfo`、libx264，常见 homebrew/官方构建均含）
- 不需要 numpy/PIL，不需要网络

在仓库根目录执行：

```sh
python3 -m fieldcheck --help
```

## 3. 五分钟走一遍（推荐先跑）

```sh
bash examples/demo.sh                 # 产物在 demo-work/，退出码 0 表示 10 项自检全过
# 或指定工作目录：bash examples/demo.sh /path/to/work
```

脚本会：

1. 用确定性渲染生成小样到 `demo-work/samples/`
   （`known_tff.mp4`、`known_bff.mp4`、`static_stripes.mp4`、`mixed_order.mp4`
   与 `sample-manifest.json`）；
2. 对两个已知场序文件取样，生成两套候选画廊与 `compare.html`；
3. 对 `mixed_order.mp4` 的 5 个区间（TFF 段 / BFF 段 / 跨切换 / 越界 / 空）出报告；
4. 按正确场序导出检查片，并额外导出一个“故意错序”的对照片；
5. 对照已知 ground truth 自检，写出 `demo-work/WALKTHROUGH.md`（含可复制命令与观测分数）。

用浏览器打开（纯静态、无外部资源，`file://` 即可）：

```sh
open demo-work/out/known_tff/intervals/move_tff/compare.html
open demo-work/out/mixed_order/report.md        # 或直接看 report.json
```

> 沙箱环境里 `open` 可能被禁用；在你自己的终端里执行即可，或手动在浏览器打开文件。

## 4. 命令参考

所有命令均为 `python3 -m fieldcheck <command> ...`。

### 4.1 查看素材元数据（只读）

```sh
python3 -m fieldcheck probe /path/to/tape.mp4
```

输出分辨率、`r_frame_rate`/`avg_frame_rate`、时长、声明帧数、编码/像素格式，
以及 ffprobe 的 `field_order` 标记。**该标记只记录、不参与判定**。
若标称帧率与平均帧率偏差 >1%，会在 stderr 给出变帧率警告（本工具的帧号映射以固定帧率为前提）。

### 4.2 生成已知场序小样

```sh
python3 -m fieldcheck make-sample --out samples --duration 4 --fps 25 \
  --width 640 --height 480
```

### 4.3 取样 + 逐场预览 + 逐步对照（需求 1、2）

```sh
# 单个或多个区间（--interval 可重复；时间用秒或 mm:ss，格式 起始-结束）
python3 -m fieldcheck sample tape.mp4 \
  --interval 0.5-3.5 --interval 12:00-12:03 \
  --out fieldcheck-out --preview-width 480
```

产物：

```
fieldcheck-out/<文件茎>/intervals/<区间ID>/
├── manifest.json            # 请求/有效边界、源帧范围、实际帧数、PTS 核对、参数、产物索引
├── analysis.json            # 全部逐对分数、块匹配位移、切换点、分段结论、理由
├── compare.html             # 双候选逐步对照（播放器 + 场差条形 + 键盘 ←/→/空格）
├── candidate_tff/
│   ├── index.html           # TFF 候选逐场画廊（按显示时间排序）
│   └── frames/00000_src000025_top.png ...
├── candidate_bff/
│   ├── index.html
│   └── frames/00000_src000025_bottom.png ...
├── source_frames/src_000025.png   # 实际解码的完整源帧（含隔行内容）
├── logs/                    # ffmpeg 解码日志（含 showinfo 时间戳）
└── exports/                 # export 命令的成片与侧车
```

区间 ID 默认 `i01`、`i02`…；用 `--spec-file` 时取规格里的 `id`。

### 4.4 只做运动分析（不生成图片，适合快速筛查）

```sh
python3 -m fieldcheck analyze tape.mp4 --interval 0.5-3.5 --out fieldcheck-out
python3 -m fieldcheck analyze tape.mp4 --spec-file intervals.json --json   # stdout 纯 JSON
```

控制台给出中文分类与理由；`--json` 时 stdout 只有 JSON 文档（过程日志走 stderr/静默）。

### 4.5 多区间汇总报告（需求 4）

区间规格 `intervals.json`：

```json
{
  "intervals": [
    {"id": "opening_label", "start": 0.0, "end": 1.0, "note": "片头标签段"},
    {"id": "dance_a", "start": 10.0, "end": 13.0},
    {"id": "dance_b", "start": 40.0, "end": 43.0},
    {"id": "tail", "start": 999.0, "end": 1000.0}
  ]
}
```

也可直接用仓库自带的 `examples/intervals-mixed.json`（针对演示小样）。

```sh
python3 -m fieldcheck report tape.mp4 --spec-file intervals.json --out fieldcheck-out
# 或混用重复 --interval
python3 -m fieldcheck report tape.mp4 --interval 1-3 --interval 20-23 --out fieldcheck-out
```

写出 `fieldcheck-out/<文件茎>/report.md` 与 `report.json`，并在终端打印摘要：

- 每个区间的有效边界、源帧范围、**实际帧数**、状态、分类、推荐、置信度；
- **不一致定位**：任意两个给出明确推荐且顺序相反的区间，列出 ID 与各自顺序；
- 含切换区间内部若不同干净段结论相反，单列 `internal_conflicts`；
- 分桶：推荐 TFF / 推荐 BFF / 静止 / 画面切换 / 无法判定 / 超出片尾 / 空区间。

### 4.6 人工选定场序导出检查片（需求 3）

```sh
python3 -m fieldcheck export tape.mp4 --interval 0.5-3.5 \
  --order tff --id dance_a --out fieldcheck-out
# --order bff 导出另一种；--out-clip 自定义成片路径；--crf 18 --pix-fmt yuv420p；--no-label 不烧标签
```

默认成片：`fieldcheck-out/<文件茎>/intervals/<id>/exports/<id>__<order>.mp4`，
侧车：`<成片>.fieldcheck.json`。

导出语义（务必理解）：

- 源是固定 `fps` 的隔行帧，每帧含两个相差半个帧周期的场；
- `--order tff` 的输出序列为 `T₀,B₀,T₁,B₁,…`（顶场/偶数行在先），
  `--order bff` 为 `B₀,T₀,B₁,T₁,…`；
- 每个场用最近邻拉伸到完整帧尺寸（**不做插值去隔行**，保留真实场结构供检查），
  输出帧率 `2*fps`，故 N 个源帧的段输出 `2N` 帧、时长仍为 `N/fps`；
- 视频流 H.264、无音频；画面顶部烧录 `FIELDCHECK EXPORT … ORDER … STEP …
  SRC FRAME 000025 TOP T=…` 追溯标签；
- 侧车 JSON 记录：请求/有效边界、`expected_frames`、`source_frames_used`、
  `output_field_frames`、源/输出帧率与时长、`timeline_length_preserved` 核对、
  编码参数、成片 sha256/大小、ffprobe 回读结果、警告。

建议把两种顺序各导一段，在播放器里对比；错序片里运动物体会出现方向交替（回退抖动）。

### 4.7 一键演示与自检

```sh
python3 -m fieldcheck demo --workdir demo-work
python3 -m unittest discover -s tests -v   # 15 个纯逻辑测试（合成已知场序等）
```

## 5. 判定原理与分类口径

对每个区间，ffmpeg 用 `field=top` / `field=bottom` 分离两场并缩放到约 256 宽的
分析灰度画面，Python 侧计算：

- `A[n] = MAD(T[n], B[n])`：同一源帧两场的平均绝对差（半帧间隔，两种候选共有）；
- `C[n] = MAD(B[n], T[n+1])`：跨帧相邻对——**TFF 为真时**它是均匀的半帧间隔对；
- `D[n] = MAD(T[n], B[n+1])`：跨帧相邻对——**BFF 为真时**它是均匀的半帧间隔对；
  另一种顺序下该对横跨 1.5 个帧周期，运动差更大。
- 块匹配（16px 块、±4px 搜索）估计运动块位移，统计每个候选逐步序列的
  **方向反转率**：正确顺序位移方向一致；错误顺序把同帧两场反向相邻，
  方块位移正负交替（“前进一下又退回”）。

判定规则（阈值在 `fieldcheck/metrics.py::Thresholds`，可按素材调整）：

1. **static**：运动场对占比 <25% 且中位 MAD <1.2（噪声/ grain 下阈值偏保守）；
2. 运动证据不足（运动场对 <40%）→ **ambiguous**；
3. `margin = |median(D)-median(C)| / (median(C)+median(D))` < 0.10 →
   **ambiguous（候选差异过小）**；
4. SAD 与方向旁证冲突 → **ambiguous（信号冲突）**；
5. 否则 C 更小 → **recommend_tff**；D 更小 → **recommend_bff**；
   margin ≥0.25 且方向旁证一致为 `high`，否则 `medium`；
6. 相邻源帧同 parity 帧差 MAD ≥22 且强差异像素占比 ≥25% 判为**画面切换**，
   区间分类为 **scene_cut**，按切换切成干净段（≥12 帧才单独给意见）逐段判定。

这些阈值是为“有明显运动的短片段”校准的；对真实素材，工具的定位是
**缩小人工核对范围 + 提供可追溯证据**，最终场序由修复师在 `compare.html`
和导出片上确认。所有分数、理由、逐帧序列都写入 `analysis.json`。

## 6. 边界处理约定

| 输入情况 | 处理 |
| --- | --- |
| 起点/终点未对齐帧边界 | 向上换算到完整帧索引；从 `i0/fps` 起取，manifest 记录请求值与有效值及提示 |
| 终点超出片尾 | 状态 `truncated_tail`：夹到片尾，按实际解码帧数分析/导出，警告写入 manifest/侧车 |
| 起点 ≥ 片尾 | 状态 `out_of_range`：不启动解码，报告中单列并给出片尾时长 |
| 终点 ≤ 起点 / 区间不足一帧 | 状态 `empty`：明确报错式记录，不产空片 |
| 实际帧数 ≠ 换算预期 | 以实际解码为准，追加警告；PTS 核对结果一并记录 |
| 同一文件多区间结论冲突 | 报告 `disagreements` 定位到具体区间 ID；导出仍按每个区间人工选择的 order 分别执行 |
| 码流 `field_order`/片头标签 | 仅写入 `probe.field_order_hint` 与报告，**不参与任何判定** |

## 7. 小样是怎么构造的（已知 ground truth）

`make-sample` 确定性渲染（无随机数）：

- 背景：A 场景为深蓝/灰竖直静止条带 + 水平参考线；B 场景为暖色水平条带；
- 运动物体：带十字标记的黄色方块，按 50 场时刻率匀速右移（到右端停住，不环绕）；
- 每个 25fps 源帧 n 由两个 50fps 时刻编织：
  - `known_tff.mp4`：偶数行（顶场）← 较早时刻 `P_{2n}`，奇数行（底场）← `P_{2n+1}`；
  - `known_bff.mp4`：行来源对调；
- `static_stripes.mp4`：无方块的静止条带；
- `mixed_order.mp4`：`known_tff`（0–4s，TFF/A 场景）与
  `part_b_sceneB_bff.mp4`（4–8s，BFF/B 场景，硬切换）concat 而成。

因此两个文件的真实场序由**像素来源**保证，与编码器写不写 field_order 标记无关
（小样以 yuv444p、CRF12 近无损编码；工具在 yuv420p 重编码文件上同样验证可恢复）。
`sample-manifest.json` 记录全部构造参数与建议区间。

## 8. 局限与建议

- 前提是**固定帧率**素材；变帧率/可变场序（如拍胶转磁、混合来源）请先转成 CFR
  或拆成更短的均质区间分别检查；
- 判定依赖段内有足够运动且运动主要是整体/方块式可追踪内容；
  纯静止、极慢运动、极端噪声、大面积遮挡/快速闪烁可能落入 `static`/`ambiguous`，
  这是预期行为——这些片段本来就应人工看；
- 本工具只做**检查与场序确认**，不做 deinterlace 插值、不批量转码、不动原文件；
  确认场序后的正式去隔行/转录请用 ffmpeg（如 `yadif=field_order=…` 或修复师既定流程）；
- 所有产物写入 `--out` 指定目录（默认 `./fieldcheck-out`），不会修改输入素材。

## 9. 代码结构

```
fieldcheck/
├── __main__.py / cli.py      # 命令行
├── probe.py                  # ffprobe 元数据
├── intervals.py              # 区间解析、帧索引换算、边界状态
├── ffmpeg_io.py              # ffmpeg 裸流解码/场分离/编码管道
├── metrics.py                # MAD、块匹配方向、五类分类
├── pngfont.py                # 纯标准库 PNG 编码 + 5x7 位图字体标签
├── pipeline.py               # 区间处理编排、预览产物
├── html_report.py            # 画廊/对照页/Markdown 报告
├── report.py                 # 多区间汇总与不一致定位
├── exporter.py               # 逐行检查片导出 + 侧车
├── samplegen.py              # 已知场序小样生成
└── demo.py                   # 端到端演示与自检
tests/test_fieldcheck.py      # 单元测试
examples/demo.sh              # 演示入口
examples/intervals-mixed.json # 多区间规格示例（对演示小样）
```

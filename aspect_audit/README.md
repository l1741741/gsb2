# aspect_audit — 离线视频画幅巡检工具

对比**已经转码的交付文件**与**母版**在指定抽检时间窗内的有效画面边界，识别：

- 每个时间窗的**有效画面边界、画幅比与持续时长**；
- 片头/片尾**全黑帧、淡入淡出、黑边上的少量文字**对结果的干扰（时间中位数支撑剖面 + 持续段投票）；
- 片内**持续画幅切换**，以及母版与交付版之间的**持续画幅/裁切差异**；
- 采样证据不足的窗口/分段，一律标记 **待确认（needs_review）**，不硬判；
- 每条确认差异输出**带双方边界的并排截图（PNG）**，并记录可回到原片的文件与时间点；
- **旋转元数据（Display Matrix）与非方形像素（SAR）** 一律换算到最终显示坐标后再比较。

仅依赖 **Python 3 标准库 + 本机 `ffmpeg`/`ffprobe`**，全程离线，不安装第三方 Python 包。

## 目录

```
aspect_audit/        工具包
  media.py           ffprobe 元数据、显示坐标变换（旋转/SAR）、ffmpeg 原始帧抽取/截帧
  detect.py          活动掩码、行/列支撑剖面、鲁棒边界、时间分段与证据分级
  compare.py         时间重叠配对、画幅/IoU 判定、差异/切换/黑窗/待确认分类
  imaging.py         5x7 位图字体、纯标准库 PNG 编码、并排边界截图合成
  report.py          report.json + 中文 report.md
  engine.py / cli.py 编排与命令行
tools/
  make_fixtures.py   用 Python 绘帧 + ffmpeg 编码生成自验证小视频（不触碰原素材）
  verify_e2e.py      端到端断言（五个场景的 ground truth）
tests/               15 个单元测试
scripts/verify.sh    一键运行全部验证
```

## 快速开始

```sh
# 1) 检查环境
ffmpeg -version
python3 --version

# 2) 查看单个视频的显示坐标变换
python3 -m aspect_audit probe path/to/master.mp4

# 3) 运行巡检
python3 -m aspect_audit inspect \
  --master   /path/to/master.mov \
  --deliverable /path/to/deliver.mp4 \
  --windows  windows.json \
  --out      report/
```

`windows.json` 格式（时间单位为秒，也支持 `"mm:ss"` 字符串）：

```json
{
  "windows": [
    {"id": "open",  "start": 0.0,  "end": 6.0,  "label": "片头（黑场+淡入）"},
    {"id": "main1", "start": 12.0, "end": 40.0, "label": "正片第一段"},
    {"id": "main2", "start": 41.0, "end": 70.0, "label": "正片第二段"}
  ]
}
```

也可以用命令行直接给窗（可重复）：

```sh
python3 -m aspect_audit inspect --master m.mp4 --deliverable d.mp4 \
  --window open:0:6 --window main:12:40 --window 41:70 \
  --out report/
```

可选调参（默认值已对测试标记类素材调好）：

| 参数 | 默认 | 含义 |
|---|---|---|
| `--sample-fps` | 4 | 每窗采样帧率 |
| `--max-samples` | 120 | 每窗最多帧数（长窗自动降采样率） |
| `--analysis-width` | 384 | 分析帧宽度（px，显示坐标） |
| `--black-threshold` | 26 | 亮度 ≤ 该值视为黑/黑边（0–255） |
| `--support-cut` | 自适应 | 行/列支撑剖面判定阈值；不给则按剖面双峰自适应 |
| `--aspect-tol` | 0.04 | 画幅比相对差容差 |
| `--iou-tol` | 0.90 | 边界矩形 IoU 一致阈值 |
| `--edge-tol` | 0.03 | 归一化边偏差阈值 |
| `--screenshot-width` | 560 | 证据截图单侧宽度 |
| `--no-screenshots` | — | 只出报告不画图 |
| `--strict` | — | 有确认差异或待确认项时退出码 2（便于接 CI） |

## 输出

```
report/
  report.json        全量结构化结果（元数据、每窗每侧分段、配对指标、发现、截图路径）
  report.md           中文报告：概览表、差异截图与时间定位、片内切换、待确认、附录明细
  screenshots/
    DIFF-01_<窗>_<类型>_t<时间>.png   并排截图：左母版绿框 / 右交付版红框，
                                       黄色虚线为对方边界投影，图内标注时间与画幅
```

每条差异证据在 `report.json` 中记录：双方文件绝对/给定路径、精确截帧时间（窗口时间轴为原片绝对时间）、检出边界与画幅、对应分段 id；`report.md` 中同样给出，可直接用
`ffmpeg -ss <time> -i <file> -frames:v 1 out.png` 回到原片定位。

## 判定逻辑要点

1. **显示坐标**：ffprobe 读取编码尺寸、`sample_aspect_ratio` 与 Display Matrix 旋转
   （兼容旧 `rotate` 标签）。抽帧链为 `-noautorotate` + 显式 SAR 拉伸
   `scale=<coded_w*sar>:<h>` + `transpose`（90°→`transpose=2`，270°→`transpose=1`，
   180°→两次 `transpose=1`）+ 等比缩放 + `setsar=1`。旋转/SAR 到归一化边界的映射与
   该链使用同一套坐标约定（已用角标视频实证）。
2. **抗干扰边界**：每帧把亮度超过黑场阈值的像素作为活动像素，统计每行/列活动占比；
   窗口内对各帧剖面取**时间中位数**得到支撑剖面，再用自适应阈值 + 短间隙桥接取最长
   连续行列段作为主内容矩形。单帧全黑、淡入淡出帧（按窗口亮度中位数识别并排除投票）、
   黑边上的少量文字（低填充率孤立行/列）都无法移动共识边界。
3. **分段**：逐帧边界做 3 点中值滤波，按 2% 边界分箱做游程分段；持续 ≥0.5s 且 ≥3 帧
   的段为持续段；证据不足（样本少/时长短/边抖动大）的段标 `weak`，对比时进入待确认。
4. **对比**：母版段与交付版段按时间最大重叠配对（允许一侧一段对另一侧多段，正确处理
   仅母版发生切换的情形）；双方证据充分且画幅相对差 ≤4%、IoU ≥0.90 判一致；
   画幅超差判 `aspect_change`，同画幅但边界错位判 `framing_shift`；
   任一证据不足或整窗无画面判 `needs_review` / `black_window`。

## 自验证（要求 #5）

```sh
bash scripts/verify.sh
```

该脚本会：

1. 运行 15 个单元测试（坐标映射、合成帧鲁棒性、切换分段、全黑窗、对比分类、PNG 编码）；
2. 运行 `tools/make_fixtures.py` 在 `build/fixtures/` 生成五组小视频（全部画面由 Python
   绘制、ffmpeg 编码，**不读取或修改仓库中的任何原有素材**）：
   - `const/`：恒定 2.35:1 边框，含 0.8s 全黑片头、淡入淡出、黑边上的 `SAMPLE BAR LABEL`
     文字；母版 640×360、交付版 480×270 同构图转码 → 期望全部 match、零差异；
   - `switch/`：母版 0–4s 满屏 16:9、4s 后切到 2.35 信箱框（切换点≈4.0s）；交付版把
     第二段中心裁切填满 16:9 → 期望检出片内切换 + 2 条确认 `aspect_change` 差异 + 2 张截图；
   - `black/`：0.5–2.5s 全黑窗 + 3.4–5.8s 正常窗 → 黑窗判 `black_window` 而非画幅错误；
   - `display_rot/`：320×240 带 90° Display Matrix 的母版 vs 烘焙 `transpose=2` 的
     240×320 交付版 → 显示边界 `[0.25,0.0625,0.75,0.9375]`、画幅 0.4286 一致；
   - `display_sar/`：720×576 SAR=16:15（显示 768×576）vs 768×576 方形像素版 →
     校正后画幅 16:9、归一化边界一致。
3. `tools/verify_e2e.py` 逐条断言上述 ground truth（边界容差、切换时间、IoU、截图 PNG
   尺寸与引用），任一失败以非零码退出。

最近一次本机验证结果：15 个单元测试全部通过；5 组端到端场景全部符合预期
（实测 const 画幅 2.341 vs 真值 2.353；switch 切换点 3.875s vs 真值 4.0s；
rot 边界误差 ≤0.005；sar 校正后画幅 1.762）。

## 已知边界

- 黑场阈值与自适应剖面面向“测试标记/彩条类”素材调优；极暗且无明显标记的真实影片建议
  先 `probe` + 小窗试跑，必要时调 `--black-threshold` / `--support-cut`。
- 时间窗为两版共用同一时间轴；若交付版存在整体偏移/变速，需在配置中先对齐时间轴
  （当前版本不做自动时间对齐）。
- 截图与报告使用相对路径；移动 `report/` 目录时请整体移动（`screenshots/` 在内）。

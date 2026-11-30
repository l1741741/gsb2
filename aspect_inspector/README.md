# aspect_inspector — 离线画幅巡检工具

对比**母版**与**转码交付文件**在指定抽检时间窗内的有效画面边界，识别持续的
画幅变化和源/交付差异，并为每个差异输出带双方边界框的并排证据截图。

* **完全离线**：只调用本机 `ffmpeg` / `ffprobe`，无任何网络访问。
* **零第三方依赖**：仅使用 Python 标准库（自带 PNG 编码器与 5×7 点阵字体），
  不需要 numpy / Pillow。
* **不修改原素材**：所有解码通过管道进行，输出只写入指定的报告/证据目录。

## 为什么不会把黑场、黑边文字误报成画幅错误

| 干扰 | 处理方式 |
| --- | --- |
| 单个全黑帧（片头黑场、溶解中的黑帧） | 黑帧不参与边界投票，不能缩小整段边界 |
| 淡入 / 淡出 | 时间维度投票：行/列需在 ≥35% 的有效帧中持续有画面才算内容 |
| 黑边上的烧录时间码/水印文字 | 两阶段检测：先按最小带厚确定行内容带，列只在该带内统计，细横条文字无法撑开画面框 |
| 整窗全黑 | 标记为 `all_black` / `unconfirmed`，绝不升级成确认的画幅错误 |
| 采样不足（窗口过短、帧数不够） | 输出 `unconfirmed`，与确认差异区分开 |

## 坐标与几何

分析在**编码像素网格**上进行（ffmpeg 加 `-noautorotate`），所有结果再映射到
最终显示坐标：

* **旋转**：识别 display-matrix side data、Matroska `ROTATION` 标签与旧版
  QuickTime `rotate` 标签，统一归一化为逆时针 0/90/180/270 度；
* **非方形像素（SAR）**：按采样宽高比拉伸到显示画布；
* 报告同时给出显示像素坐标和 **0–1 归一化框**，后者与分辨率/SAR/旋转无关，
  可直接在母版与交付版之间比较。

## 用法

```bash
# 基本巡检（窗口格式 name:start-end，单位秒，可重复）
python3 aspect-inspect.py inspect master.mp4 delivery.mp4 \
    -w "leader:0.0-2.0" -w "switch:3.0-5.5" -w "tail:6.0-7.8" \
    --evidence-dir evidence --json report.json

# 从 JSON 文件读取窗口（见 examples/windows.json）
python3 aspect-inspect.py inspect master.mkv delivery.mp4 \
    --windows-file examples/windows.json --evidence-dir evidence

# 自检测试：生成合成小视频并断言全部行为，不触碰任何真实素材
python3 aspect-inspect.py selftest --keep
```

退出码：存在 **confirmed** 差异时为 `1`，否则为 `0`（`unconfirmed`/`info`
不影响退出码）。

### 主要参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--fps` | 4.0 | 窗口内采样帧率 |
| `--analysis-width` | 480 | 像素分析用的帧宽（高度等比） |
| `--box-tolerance` | 0.03 | 归一化框边缘最大允许偏差 |
| `--evidence-dir` | 关闭 | 并排证据 PNG 输出目录 |
| `--json` | 关闭 | 完整结构化报告路径 |
| `--quiet` | 关闭 | 只打印摘要 |

## 报告字段

每个时间窗对每个文件输出：

* `status`：`ok` / `all_black` / `unconfirmed`；
* `display_box_norm`：显示归一化内容框 `[x0, y0, x1, y1]`；
* `segments`：窗内按边界量化切出的持续分段（含起止时间、时长、状态），
  画幅切换以分段形式体现；
* `black_frame_count` / `frame_count`：黑帧与总采样帧数。

差异级别：

* `confirmed` — 达到持续帧数与偏差阈值的真实差异（`box_mismatch`、
  单边 `aspect_switch`）；
* `info` — 母版与交付在同一时刻出现相同切换（源片自身的画幅变化，非缺陷）；
* `unconfirmed` — 全黑窗或采样证据不足。

每条确认/信息差异都带 `screenshot` 路径与 `pts` 时间戳，可从时间窗定位回原片。

## 自检覆盖内容

`selftest` 用 ffmpeg lavfi 源 + drawbox/pad/crop/concat 滤镜合成测试片：

1. 恒定上下黑边（好交付版重缩放后必须零差异）；
2. t=4s 的片中画幅切换（两侧共有 → info，单边出现 → confirmed）；
3. 整段全黑窗（标记 unconfirmed，不报错）；
4. 淡入/淡出（边界不被渐变压缩）；
5. 黑边内的细条水印文字（不得撑开内容框）；
6. 90° 旋转元数据（显示画布交换、框随旋转、截图竖屏）；
7. 40:33 非方形 SAR（归一化框不变、显示像素宽度正确）；
8. 不对称重构图的坏交付版（confirmed 差异 + 证据截图）。

## 模块结构

```
aspect_inspector/
├── geometry.py       # SAR/旋转坐标变换、显示归一化
├── ffmpeg_probe.py   # ffprobe 封装：尺寸、SAR、旋转、时长
├── ffmpeg_io.py      # 窗口抽帧、显示方向单帧截图
├── analyze.py        # 逐帧检测、形态学、时间投票、分段
├── evidence.py       # 并排证据截图与边界框叠加
├── imageio.py        # 纯标准库 RGB 图像、PNG 编码、点阵字体
├── inspector.py      # 时间窗编排、源/交付对比、差异判定
├── report.py         # 文本报告
├── test_clips.py     # 合成测试视频生成
├── selftest.py       # 端到端自检
└── tests/test_units.py  # 纯单元测试（python -I 直接运行）
```

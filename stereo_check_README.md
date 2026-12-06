# stereo_check — 离线立体左右并排(SbS)视频查验工具

面向立体短片返工场景的离线命令行工具: 从左右并排的一帧里拆出两眼,
测量对应点的横/纵像素差, 区分**整体竖向偏移**与**随画面位置变化的竖向
偏差**, 并给出**眼序(两眼是否装反)**诊断。只依赖 Python 标准库与本机
`ffmpeg`/`ffprobe`, 不需要 numpy/OpenCV/PIL, 也不需要联网。

## 适用范围与约定

- 输入: 本地**固定帧率**视频, 左右并排(Side-by-Side)。
- 两种布局:
  - **全宽并排**: 全帧宽 = 2 × 单眼宽, 直接对半裁切;
  - **压缩并排**: 全帧宽 < 2 × 单眼原宽, 用 `--compressed --mono-width W`
    声明单眼原宽, 工具用 ffmpeg `crop+scale` 先把每只眼放大还原到 W。
  - **所有比较、报告、校样都在还原后的单眼像素尺度上进行。**
- 帧号按解码顺序(固定帧率下即呈现顺序)**从 0 开始**, 第 n 帧时间为
  `n / avg_frame_rate`。报告与 CSV 同时给出帧号与时间, 可互相核对。
- 视差定义 `dx = 右眼匹配点x − 左眼点x`, 竖向偏差 `dy = 右眼y − 左眼y`。
  常规并排采集近物 dx 为负、远物趋近 0。

## 依赖

- Python 3.10+(开发与测试于 3.14), 仅标准库;
- 本机 `ffmpeg` 与 `ffprobe`(PATH 中可用; 也可用环境变量
  `STEREO_CHECK_FFMPEG` / `STEREO_CHECK_FFPROBE` 覆盖路径)。

## 命令

通过根目录启动器调用(隔离环境下也可用):

```bash
python3 stereo_check_tool.py inspect <视频> [选项]
python3 stereo_check_tool.py make-samples <输出目录>
```

### inspect 选项

| 选项 | 说明 |
| --- | --- |
| `--frame N` | 要查验的帧号(从 0 计), 默认 0 |
| `--compressed` | 输入为横向压缩并排 |
| `--mono-width W` | 压缩模式下单眼原始宽度(还原尺度) |
| `--regions FILE` | 区域/用户点/视差符号 JSON |
| `--proof-png FILE` | 导出两眼并排、带对应线的校样 PNG |
| `--csv FILE` | 导出逐点 CSV(不指定则与 PNG 同名) |
| `--analysis-width W` | 分析用单眼宽(内部缩小加速, 报告仍按还原尺度) |
| `--win N` | NCC 模板边长(奇数, 默认 9) |
| `--max-disp N` | 水平搜索半径(还原尺度像素, 默认 60) |
| `--max-dy N` | 竖向搜索半径(默认 20) |
| `--json` | 输出严格合法的机器可读 JSON |

### 区域文件

坐标均为还原后的单眼像素尺度:

```json
{
  "expected_near_sign": "-",
  "regions": [
    {"name": "near_block", "depth": "near", "x": 28, "y": 120, "w": 100, "h": 80},
    {"name": "far_wall",   "depth": "far",  "x": 170, "y": 24, "w": 126, "h": 60}
  ],
  "points": [
    {"x": 68, "y": 160},
    {"x": 220, "y": 54}
  ]
}
```

- `depth` 仅允许 `near`/`far`; `points` 是用户有把握的对应位置(左眼坐标)。
- `expected_near_sign` 是该素材**正常眼序下**近物视差的符号(`+`/`-`)。
- 区域文件按 320×240 单眼基准标注; 查验其他分辨率视频时, 区域框与用户点
  会等比自适应到当前还原尺度(放大 2 倍的视频, 近物预期视差也翻倍)。
- 用户区域与自动散布点都会参与; 弱纹理、低相关、左右一致性不过的点
  **直接留空**, 不硬凑。

## 测量与诊断方法

1. **取帧还原**: ffmpeg `split → crop[/scale] → select=eq(n,N) → rgb24`,
   按帧号精确取同一帧, 不依赖可能落在关键帧之间的快速 seek。
2. **选点**: 规则网格散布, 用结构张量的 x、y 双向梯度能量剔除弱纹理与
   单方向边缘(天空水平边缘这类 aperture 点), 弱纹理格留空。
3. **匹配**: 零均值归一化互相关(NCC), 每个点先按常规负视差方向、再按
   正视差方向各搜一次(后者覆盖眼序互换); 峰位做 3×3 二次拟合取亚像素。
4. **左右一致性(LR-RL)**: 右眼最佳点回配左眼必须回到原模板 0.75px 内,
   周期性纹理假峰与遮挡点在此被剔除并留空。
5. **置信度**: `high`(NCC≥0.95 且回配误差≤0.5px)/`medium`/留空,
   逐点写入 CSV, 含 NCC 与回配误差。
6. **竖向偏差**: 对可靠点的 dy 关于左眼 (x,y) 做去极值最小二乘平面拟合:
   - 截距(画面中心竖移)代表**整体竖移**;
   - 平面斜率与覆盖跨度代表**随位置变化的偏差**(地平线倾斜/梯形错位);
   - 点数 < 6 或横向分布太窄时不下整体结论(`inconclusive`),
     避免单凭一小块遮挡判定整片损坏。
7. **眼序诊断**: 需要近/远区域与正常近物视差符号。符号整体反转且近远
   深度大小排序保持 → `swapped`(两眼装反); 符号一致且排序合理 → `normal`;
   缺符号声明、缺深度对照或证据冲突 → `manual`(待人工确认)。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功(含 swapped 这类确定性结论) |
| 1 | 参数/用法错误 |
| 2 | **视频布局/解码失败**(非视频、奇数宽、帧号越界等) |
| 3 | **画面测不出来**(无纹理、全遮挡、超搜索范围) |
| 4 | 结论置信度不足, 需人工确认 |
| 5 | 运行环境错误(ffmpeg 缺失等) |

布局失败(2)与测量失败(3)在 stderr 以 `[布局失败]`/`[测量失败]` 区分。

## 输出物

- **校样 PNG**: 左右眼并排, 左眼黄圈/右眼红圈, 对应线按置信度着色
  (绿=high, 橙=medium), near 粉框/far 蓝框, 顶部信息条含帧号、时间、
  竖向与眼序结论。
- **逐点 CSV**: 帧号、时间、点号、来源(auto/user)、深度、左右眼坐标、
  dx、dy、NCC、回配误差、置信度、备注。坐标全部为还原尺度。

## 自带合成样片

`python3 stereo_check_tool.py make-samples samples` 生成(ffv1/mkv,
数学无损, 320×240 单眼、640×240 全帧、12fps、各 24 帧):

| 文件 | 覆盖情形 |
| --- | --- |
| `sample_eye_swap.mkv` | 前 12 帧正常眼序; 后 12 帧两眼整体互换 |
| `sample_vertical.mkv` | 前 12 帧右眼整体上移 3px(地平线抬高); 后 12 帧无纹理镜头 |
| `sample_regions.json` | 近/远区域、用户点、正常近物视差符号 |

样片按 `stereo_check/make_samples.py` 的确定性规则生成, 预期偏差可直接
核算: 近块视差 −8px、远墙 −2px、地面 −3px; 竖向样片 dy≈−3px; 互换帧
视差符号整体翻转 (+8/+2/+3); 无纹理帧测不出任何对应点。测试套件
(`tests/test_stereo.py`, 20 个用例)据此断言。

```bash
python3 tests/test_stereo.py
```

## 典型用法

```bash
# 全宽并排, 正常帧
python3 stereo_check_tool.py inspect samples/sample_eye_swap.mkv \
  --frame 3 --regions samples/sample_regions.json \
  --proof-png out/proof.png --csv out/points.csv

# 压缩并排(单眼原宽 320), 内部按 240 宽分析加速
python3 stereo_check_tool.py inspect clip_sbs.mp4 \
  --compressed --mono-width 320 --analysis-width 240 \
  --regions roi.json --json

# 无纹理镜头 -> 退出码 3(测量失败), 与布局问题(2)区分
python3 stereo_check_tool.py inspect samples/sample_vertical.mkv --frame 18
```

## 目录结构

```
stereo_check/
  errors.py        错误类型与退出码(布局失败 vs 测量失败)
  ffmpeg_io.py     ffprobe 探测、按帧取眼、压缩还原、ffv1 编码
  imaging.py       灰度、结构张量选点、零均值 NCC、左右一致性
  geometry.py      竖向偏差平面拟合(整体 vs 位置相关)
  eyeorder.py      眼序诊断
  regions.py       区域 JSON 加载与深度归属
  proof.py         纯标准库 PNG 编码、对应线绘制、CSV
  pipeline.py      单帧查验流水线
  report.py        文本/JSON 报告
  make_samples.py  确定性合成样片生成
  cli.py / __main__.py
stereo_check_tool.py  根目录启动器
tests/test_stereo.py  端到端与单元测试
samples/               生成的样片与区域文件
```

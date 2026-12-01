# colorcal —— 博物馆色卡本地校正工具

拍摄博物馆瓷器时，在画面角落放一小张带坐标的标定色卡。本工具用一张**参考照**
拟合可复用的颜色校正参数，再把同一参数应用到整批照片；自动识别过曝、反光、
欠曝和坐标异常的色块并说明原因，可用保留色块检查批次误差变化；输出校正前后
样片、每块残差和超出 8-bit sRGB 可表示范围的像素图，**保持原尺寸、Alpha 通道
和输入文件不变**。

全部处理在本地完成，只有 Python + NumPy + Pillow，无网络调用。

- 工具包：[`colorcal/`](colorcal/)（CLI：`python -m colorcal.cli`）
- 一键合成验证：[`scripts/run_demo.sh`](scripts/run_demo.sh)（生成合成博物馆照片并跑 63 项断言）
- 单元测试：[`tests/test_colorcal.py`](tests/test_colorcal.py)（15 项）
- 示例色块表：[`data/chart_colorchecker24.csv`](data/chart_colorchecker24.csv) / [`.json`](data/chart_colorchecker24.json)

---

## 1. 颜色与透明通道约定（先读）

| 项目 | 约定 |
|---|---|
| 图片格式 | PNG，8-bit/通道，相机交付的 sRGB 编码图；16-bit/CMYK/调色板等模式由 Pillow 转换后按 RGB(+Alpha) 处理 |
| 颜色空间 | 参考色与图像像素都是 **sRGB 编码字节 0–255**。校正模型直接在编码域做仿射映射 `out = A·in + b`（3×3 通道混合矩阵 + 每通道偏移），对应相机的色彩矩阵/白平衡串扰与黑位抬升；**不做线性光/ICC 转换**（原图若带 ICC profile，写出时尽量保留，但不据此变换） |
| 参考颜色 | 色卡标称 sRGB，写作 `#RRGGBB`（也接受 `[r,g,b]` 或 `{r,g,b}`），范围 0–255 |
| 坐标 | 每个色块一个外接矩形 `rect = [x, y, w, h]`，单位为图像原生像素，**原点在左上角**，采样区间半开 `x…x+w, y…y+h`；不做 DPI/缩放换算 |
| ROI 采样 | 取矩形内缩 `--inset`（默认 0.18，即每边内缩 18% 边长）后的区域，避开色块边缘；色块代表色取 ROI 内**逐通道中位数**（对局部高光和噪声稳健） |
| Alpha | PNG 采用非预乘 Alpha；颜色校正只作用于 RGB，**Alpha 通道逐字节原样复制**到每张输出；输入 RGB 输出 RGB、输入 RGBA 输出 RGBA；输出宽高与输入完全一致 |
| 文件安全 | 所有结果写入 `--outdir`，从不覆盖/修改输入图片（演示脚本结束时校验输入 SHA-256 不变） |

可用 `python -m colorcal.cli conventions` 随时打印上述约定；`calibration.json` 中也会写入完整约定块。

## 2. 安装

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
# 若本机有 uv：uv venv .venv && uv pip install -r requirements.txt
```

已在 macOS + Python 3.10 + numpy 2.2.6 + Pillow 12.3.0 验证。运行示例统一用
`.venv/bin/python`；也可激活 venv 后直接用 `python`。

## 3. 一分钟跑通合成验证

```sh
./scripts/run_demo.sh
# 等价于：
.venv/bin/python scripts/run_demo.py
.venv/bin/python -m unittest discover -s tests -v
```

`run_demo.py` 用 NumPy/Pillow 现场绘制一个"博物馆展厅 + 青花瓷器 + 角落 24 色卡"
场景（无外部素材），生成 4 张合成照片与对应坐标表，然后通过 CLI 跑完整流程并
断言关键行为。产物在 `demo/`：

```
demo/
├── images/
│   ├── photo_ref.png          # 参考照 1400×1000：P16/P19 过曝、P07 局部反光
│   ├── photo_exposure.png      # 曝光 0.66× 变化，色卡移位并缩小到左侧
│   ├── photo_highlight.png     # 同机位，P08 出现新的局部反光 + 瓶身高光
│   └── photo_alpha.png         # 720×540 RGBA 透明底抠图
├── charts/                    # 每张照片各自的带坐标色块表（JSON/CSV）
└── output/                    # 全部校正产物与报告（可随时删除后重新生成）
```

## 4. 色块表格式

JSON 或 CSV 均可，每个色块**必须带坐标和参考色**：

```json
{
  "chart_id": "museum-card-24-ref",
  "coordinate_origin": "top-left",
  "patches": [
    {"id": "P01", "name": "深肤色/Dark Skin",
     "reference": "#735244", "rect": [929, 479, 59, 59], "role": "fit"},
    {"id": "P05", "name": "蓝花(保留)",
     "reference": "#584E9A", "rect": [1209, 479, 59, 59], "role": "holdout"}
  ]
}
```

CSV 表头（列顺序不限，`reference` 也可用 `r,g,b` 三列）：

```csv
id,name,reference,x,y,w,h,role,note
P01,深肤色/Dark Skin,#735244,929,479,59,59,fit,
P05,蓝花(保留)/Blue Flower,#584E9A,1209,479,59,59,holdout,
```

- `role="fit"`（默认）：质量判定可用时参与拟合；
- `role="holdout"`：**保留色块，永远不参与拟合**，只用于校正后误差检查
  （参考照和后续批次都用它检验泛化与漂移）。

实拍时用看图工具量出色卡每个色块在 PNG 像素网格中的外接矩形，替换
[`data/chart_colorchecker24.csv`](data/chart_colorchecker24.csv) 里的坐标即可；
参考色换成你所用色卡的标称 sRGB 值。

## 5. 工作流

### 5.1 从一张参考照拟合可复用参数

```sh
.venv/bin/python -m colorcal.cli calibrate \
  --chart data/chart_colorchecker24.csv \
  --image demo/images/photo_ref.png \
  --outdir demo/output/ref_cal
```

产出（`--outdir`）：

| 文件 | 内容 |
|---|---|
| `calibration.json` | **可复用校正参数**：3×3 `A`、偏移 `b`、约定、拟合块/保留块/剔除块分区、基线残差、中性灰块校准基线、质量阈值 |
| `quality_report.json` | 每块的可用性、原因代码与中文说明、ROI 统计证据（裁切比例、反光像素比例、亮度标准差等） |
| `patch_report.csv` / `.json` | 每块：坐标、观测中位 RGB、校正 RGB、参考 RGB、逐通道误差、ΔE76、ΔE2000、质量指标 |
| `corrected.png` | 全图校正结果（原尺寸；Alpha 原样；超界值按 [0,255] 截断） |
| `compare.png` | 校正前/后左右并排样片 |
| `chart_overlay.png` | 原图上的色块框状态图：**绿=参与拟合，蓝=保留块，红=不可用** |
| `patch_contact.png` | 每块一行：原始 ROI 裁剪 \| 校正后裁剪 \| 参考色板 + RGB/ΔE 残差 |
| `residual_bars.png` | 每块 ΔE2000 横向条形图（红線为 3.0 目视可辨阈值） |
| `gamut.png` / `gamut_mask.png` / `gamut_report.json` | 超出可表示范围（校正值 <0 或 >255）像素的红色叠加图、二值掩码与分通道计数 |
| `calibrate_summary.json` | 本次运行的汇总指标与产物路径 |

### 5.2 识别不可用色块与停止条件

判定只依据图像自身统计，**不用校正残差淘汰色块**（残差是校正结果，循环论证）。
原因代码：

| 代码 | 判定要点（默认阈值见 `QualityThresholds`） |
|---|---|
| `coords_out_of_bounds` | 矩形与图像无交集 |
| `roi_too_small` | 有效采样区小于 8 px 或收缩后过小 |
| `overexposed_clipped` | ≥2% 像素存在通道值 ≥254，或 ROI 中位亮度 ≥252 |
| `underexposed` | 中位亮度 ≤12 或 p95 亮度 ≤22 |
| `specular_highlight` | 高亮近中性像素成簇且亮度标准差大；**或** ROI 亮度标准差 ≥15 且 p99/中位亮度比 ≥1.25 / 存在硬裁切——可识别饱和色块上的彩色反光斑 |

同一色块可带多个原因（如强反光同时造成裁切）。不可用块一律**剔除出拟合**，
但仍在报告中给出实测色与残差。

**停止规则**：参与拟合的可用 `fit` 块少于 `--min-samples`（默认 6；仿射每通道
4 个系数，硬下限 4），或设计矩阵秩 <4（如可用块颜色过于雷同）时，CLI 以
退出码 **2** 停止：写出 `quality_report.json`、`patch_report.csv` 和
`calibration_failed.json` 说明原因，**不生成 `calibration.json`，不凭空补色**。

### 5.3 把参数复用到一批照片并检查误差变化

色卡位置固定（同机位连拍）时，一张坐标表对应整批：

```sh
.venv/bin/python -m colorcal.cli apply \
  --calibration demo/output/ref_cal/calibration.json \
  --chart demo/charts/chart_exposure.json \
  --image demo/images/photo_exposure.png demo/images/photo_highlight.png \
  --outdir demo/output/batch
```

每张照片产出 `<stem>.corrected.png`、`<stem>.compare.png`、
`<stem>.chart_overlay.png`、`<stem>.patch_contact.png`、
`<stem>.residual_bars.png`、`<stem>.gamut.png` / `_mask.png`、
`<stem>.patch_report.csv/json`、`<stem>.summary.json`；目录级
`batch_summary.csv` / `batch_summary.json` 汇总：可用/剔除块数、拟合块与
**保留块 ΔE2000 均值/最大值**、相对校准基线的漂移
（`holdout_de_drift_vs_calib`）、超范围像素数、状态 `ok` /
`drift_or_quality`（保留块均值 >3 或漂移 >1.5）。

色卡每张位置不同时，把每张图的坐标表命名为 `<图片名>.json` 或 `.csv`
（例如 `photo_exposure.png` ↔ `photo_exposure.json`）放进一个目录，
`--chart` 直接给目录即可按同名匹配，多张照片一次汇总到同一个
`batch_summary.csv`：

```sh
.venv/bin/python -m colorcal.cli apply \
  --calibration demo/output/ref_cal/calibration.json \
  --chart demo/charts/batch_dir \
  --image demo/images/photo_exposure.png demo/images/photo_highlight.png \
  --outdir demo/output/batch_dir_mixed
```

**曝光漂移对齐（可选）**：加 `--exposure-normalize gray` 时，工具用色卡上的
中性灰块（参考色 R≈G≈B 的 P19–P24）相对 `calibration.json` 中保存的校准基线
估计整体曝光增益 `g = median(批次灰块亮度 / 校准灰块亮度)`，并对输入像素预乘
`1/g` 后再走固定仿射。默认 `off`——严格复用参考参数，曝光/光照变化如实体现为
保留块误差上升，由汇总表揭示；若整批光照条件确实改变，更稳妥的做法是对该批
重新 `calibrate`（参数按拍摄条件重建）。

其他：`python -m colorcal.cli conventions` 打印约定；`calibrate`/`apply` 均支持
`--inset` 调整 ROI 内缩比例。

## 6. 合成验证结果（确定性种子，本次实测）

`scripts/run_demo.py` 的 63 项断言与 `tests/` 的 15 项测试全部通过。关键数字：

| 验证场景 | 结果 |
|---|---|
| 参考照校准 | 24 块 → **18 拟合 / 3 保留(P05,P10,P17) / 3 剔除**；P16、P19 判 `overexposed_clipped`（硬裁切比例 99.7%/99.3%），P07 判 `overexposed_clipped + specular_highlight`（47.5% 像素通道硬裁切、亮度标准差 33） |
| 参考校正精度 | 拟合块 RGB RMSE **0.25/255**，ΔE2000 均值 0.15、最大 0.42；**未参与拟合的保留块 ΔE2000 均值 0.11、最大 0.20** |
| 拟合参数 | `A≈[[0.971,-0.022,-0.010],[-0.019,1.015,-0.019],[-0.008,-0.026,0.941]]`，`b≈[-1.79,-1.88,-2.74]`，设计矩阵秩 4 |
| 曝光变化批（0.66×，严格复用参数） | 保留块 ΔE2000 均值从基线 **0.11 升到 11.67**（漂移 +11.56），`batch_summary` 标记 `drift_or_quality`——误差变化被保留块检查捕获 |
| 曝光批 + 灰块对齐 | 估计增益 **g=0.6609**（真值 0.66），对齐后保留块 ΔE2000 均值 **0.25**；对齐放大使花瓶高光等处 1,995 px 超出范围，`gamut.png` 标红（R/G/B 溢出 1320/652/264） |
| 曝光批重新校准 | 该照无色块损坏，21 块参与拟合；新参数下保留块 ΔE2000 均值 **0.25**、最大 0.30 |
| 局部高光批 | 新反光块 **P08** 被识别为 `overexposed_clipped + specular_highlight`（B 通道 35.1% 硬裁切、近中性亮像素 6.9%、亮度标准差 40.4）；其余保留块 ΔE2000 仍为 0.11 |
| RGBA 透明 PNG | 输出仍为 RGBA、尺寸 720×540，**Alpha 通道与输入逐字节一致**（确含 alpha=0 透明区） |
| 超范围图 | 理想仿射恢复的参考校准 0 px 越界（逆矩阵把裁切白也映回色域，属正常）；曝光对齐批 1,995 px 越界并出图；RGBA 全图计数含透明区任意 RGB，报告另给 `alpha_gt0` 可见像素计数 |
| 样本不足停止 | 仅 3 块的小表校准：退出码 **2**，写出 `calibration_failed.json`，**无 `calibration.json`** |
| 文件保护 | 4 张输入照片运行前后 SHA-256 全部一致；所有校正图尺寸与输入相同 |

可直接查看的关键图件：
`demo/output/ref_cal/compare.png`（前后对比）、
`demo/output/ref_cal/chart_overlay.png`（色块状态）、
`demo/output/ref_cal/patch_contact.png`（逐块对照与残差）、
`demo/output/ref_cal/residual_bars.png`（残差条形图）、
`demo/output/batch_exposure_norm/photo_exposure.gamut.png`（超范围标红）。

## 7. 目录结构

```
colorcal/
├── __init__.py      # 版本与颜色/通道约定常量
├── chart.py         # 色块表读取/写出（JSON/CSV，坐标+参考色+角色校验）
├── imaging.py       # PNG 读入写出（尺寸、Alpha 原样、ICC/EXIF 保留）
├── sample.py        # ROI 内缩采样与稳健统计
├── quality.py      # 不可用色块判定（阈值可配）
├── colorspace.py    # sRGB↔Lab、ΔE76、CIEDE2000
├── model.py         # 仿射模型最小二乘拟合/序列化/应用、曝光漂移估计
├── report.py        # CSV/JSON 报告
├── visualize.py      # 对比片/状态叠加/接触表/残差条形图/超范围图
├── pipeline.py      # calibrate / apply / 批量 高层流程
├── synth.py         # 合成博物馆场景与验证照片生成
└── cli.py           # calibrate / apply / conventions 命令行
scripts/
├── run_demo.py      # 生成数据 + CLI 全流程 + 63 项断言
└── run_demo.sh      # 一键入口（优先 .venv）
tests/test_colorcal.py
data/chart_colorchecker24.csv / .json   # 24 色示例色块表（坐标对应 demo 参考照）
demo/                   # 合成照片、色块表与运行产物（output/ 已被 .gitignore）
requirements.txt
```

## 8. 局限与实拍建议

- 模型是**编码域全局仿射**，能校正白平衡/通道串扰/整体曝光偏移，但不能修复
  相机非线性色调曲线、镜头渐晕、色卡透视旋转或局部光照不均；实拍请让色卡与
  瓷器处于同一光照、色卡正对镜头、色块 ROI 内无明显反光。
- 过曝/反光色块的颜色信息已丢失，工具只剔除、不修复；全图校正对高光区只能做
  全局变换，越界像素由 gamut 图和掩码提示，校正 PNG 中按 [0,255] 截断。
- 坐标目前由色块表显式提供（本工具不做色卡自动检测）；可用任意图像查看器量坐标。
- 建议交付 8-bit sRGB PNG；若相机输出带自定义曲线的 JPEG/PNG，校正效果会受
  曲线影响，条件允许时使用中性相机设置或线性化流程。

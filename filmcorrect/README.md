# filmcorrect —— 灯箱翻拍黑白底片的离线校正工具

同一台灯箱、同一台相机翻拍一批黑白底片时，画面常有**左上偏亮、右下发灰**的
照度梯度，以及镜头/传感器的固定不均匀。本工具在校正（修图）之前，先用
**暗场（遮光拍摄）** 和 **亮场（不放底片的灯箱）** 把灯箱与相机造成的
不均匀扣除掉：

```
C(x,y) = ( I(x,y) - D(x,y) ) / ( L(x,y) - D(x,y) ) * R
```

- `D`：多张暗场的稳健主图（相机偏置/暗电流空间分布）；
- `L`：多张亮场的稳健主图（灯箱照度 × 相机/镜头响应）；
- `R`：参考平场电平（校正后保持原有密度尺度）；
- 多帧合成用**逐像素中位数 + MAD 截尾 + 单帧尘点空间离群剔除**，
  某一张校准图偶然有尘点/饱和，不会通过均值在所有底片同一位置留下印记。

纯离线运行：核心只依赖 NumPy，PNG 编解码用标准库自带（支持 8/16 位灰度、
全部 PNG 行滤波）；Pillow 仅在生成示例对比拼图时可选使用。

## 安装

```sh
# 推荐：仓库里已建好的虚拟环境
.venv/bin/python -m pip install -r requirements.txt

# 或自建环境
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

也可以可编辑安装，得到 `filmcorrect` 命令：

```sh
.venv/bin/pip install -e .
filmcorrect --help
```

不安装也可以直接用 `python -m filmcorrect`（在仓库根目录执行）。

## 快速体验（需求 6 的示例）

```sh
.venv/bin/python examples/make_demo.py
```

脚本会在 `examples/demo/` 下生成一个 320×240 的小例子（亮度梯度、
一张亮场里的尘点、一张亮场的饱和块、右侧缺边黑条、右下过暗角落、
底片坏点、两组校准图），自动跑三种校正模式并做 20 余项定量核对，
产出：

- `inputs/`：生成的底片/暗场/亮场与 `manifest.csv`；
- `outputs/`：反相正片 + 8 位预览（整组统一黑白点，问题像素保留原值）；
- `outputs_negative/`：保持底片方向的校正 PNG（平坦区/细线对比用）；
- `outputs_inpaint/`：问题像素邻域补齐后的结果；
- `comparison.png` / `comparison_crops.png` / `profiles.png`：对比拼图；
- `demo_check.json`：全部定量核对指标与通过状态（任一失败脚本退出码为 1）。

## 输入清单

### 方式一：CSV 清单（推荐，可按底片指定校准组）

```csv
path,role,group
cal/g1/dark_1.png,dark,g1
cal/g1/dark_2.png,dark,g1
cal/g1/light_1.png,light,g1
cal/g1/light_2.png,light,g1
scans/neg_001.png,negative,g1
scans/neg_002.png,negative,g1
cal/g2/dark_1.png,dark,g2
cal/g2/light_1.png,light,g2
scans/neg_003.png,negative,g2
```

- `role`：`negative` / `dark` / `light`
  （也接受 `neg`、`dark_field`、`flat` 以及中文 `底片`/`暗场`/`亮场`）；
- `group` 可省略（默认 `default`）；每张底片按 `group` 使用对应校准组；
- `path` 相对于 CSV 所在目录解析；`invert` 列可选（`true/false`），
  用于单张覆盖全局反相设置。

运行：

```sh
.venv/bin/python -m filmcorrect --manifest manifest.csv -o out/ --invert --preview
```

### 方式二：JSON 清单

```json
{
  "groups": {
    "g1": {"dark": ["cal/dark_1.png", "cal/dark_2.png"],
           "light": ["cal/light_1.png", "cal/light_2.png"]}
  },
  "negatives": [
    {"path": "scans/neg_001.png", "group": "g1"},
    {"path": "scans/neg_002.png", "group": "g1"}
  ]
}
```

### 方式三：命令行直接传参（单组）

```sh
.venv/bin/python -m filmcorrect \
  --negative scans/neg_001.png scans/neg_002.png \
  --dark cal/dark_*.png \
  --light cal/light_*.png \
  -o out/ --invert
```

参数支持通配符与目录（目录取其中 `.png`）；所有文件归入 `default` 组。

## 关键规则

- **尺寸强校验**：同一组内所有暗场、亮场、底片必须像素尺寸完全一致；
  不一致立即报错退出（码 2），**不会缩放或拉伸任何校准图**。
  8 位与 16 位可混用（各自按满量程归一化），输出位深跟随底片。
- **稳健多帧**：暗场/亮场各 1 张也能跑；多张时中位数 + 截尾 + 空间尘点
  剔除保证单张脏图不形成跨底片固定印记。亮场默认做保守全局增益对齐
  （仅标量、钳制 0.8–1.25，系数记入清单），`--no-align-light-gain` 可关。
- **问题像素标注**：以下像素写入位掩码并在问题图中着色，坐标与原图逐像素
  对齐（同 H×W、同 `(y,x)` 索引）：

  | 位标志 | 含义 | 问题图颜色 |
  |---|---|---|
  | `low_flat_signal` | 亮场与暗场过近（平场信号 ≤ `--flat-min-ratio*R`） | 红 |
  | `dark_saturated` | 暗场某帧在该像素撞到满量程 | 橙 |
  | `light_saturated` | 亮场某帧在该像素饱和/削顶 | 黄 |
  | `calibration_edge_missing` | 校准图缺边/黑边/过暗边角（外缘带 + 硬黑边） | 蓝 |
  | `low_frame_support` | 参与合成的帧不足一半或帧间严重不一致 | 品红 |
  | `negative_clipped` | 底片自身撞到 0/满量程（削波或坏点） | 白 |

  每张底片输出三个文件：`<名>_corrected.png`（校正结果，原位深）、
  `<名>_problems.png`（RGB 配色问题图）、`<名>_mask.png`（8 位位掩码，
  值为上表标志的按位或，便于程序核对）。
- **问题像素处置**：`--problem-policy keep`（默认）在问题像素**原样保留
  输入 DN**；`--problem-policy inpaint` 用可靠邻域逐层平均补齐后再出图
  （迭代上限 `--inpaint-iterations`，默认 256）。
- **反相与黑白点**：
  - 不加 `--invert`：输出保持底片方向的线性校正值，不做色调拉伸；
  - 加 `--invert`：反相到正片。黑白点按**校准组**在整组可靠校正像素上
    一次性估计（默认反相域 0.5% / 99.5% 百分位），组内所有底片的
    16/8 位正式输出与 8 位预览共用同一变换，同一密度不会因每张自行拉伸
    而变亮变暗；
  - 也可用 `--neg-black-dn` / `--neg-white-dn`（校正后底片域 DN，
    满足 `neg_white_dn < neg_black_dn`）强制指定。
- **防覆盖**：输出文件名一律带 `_corrected/_problems/_mask/_preview`
  后缀；写出前把全部计划路径与输入原件/清单的解析路径比对，任何重合都
  中止且不写文件。输出目录与输入目录重合时，原件字节不会被修改
  （测试 `test_same_output_dir_suffix_products_never_touch_originals` 守护）。

## 输出物

```
out/
├── neg_001_corrected.png      # 校正 PNG（与底片同 bit 深；--invert 时为正片）
├── neg_001_problems.png       # RGB 问题区域图（与原图同尺寸）
├── neg_001_mask.png           # 8 位位掩码图（标志位组合）
├── neg_001_preview.png        # 可选 --preview：8 位预览（同组黑白点）
├── ...
├── per_image_stats.csv        # 逐张统计：DN 均值/标准差/极值、块均值CV、
│                              #   各原因像素数、所用黑白点
└── correction_manifest.json   # 运行清单（见下）
```

`correction_manifest.json` 保留：工具版本/时间/命令参数、每个校准组的
暗场/亮场**路径、SHA-256、尺寸、位深**与合成参数（R、阈值、增益系数、
掩码计数）、每张底片的源文件与输出对应关系、逐张统计、以及每组使用的
黑白点（归一化值与对应底片域 DN、百分位/固定来源、变换公式）。

## 退出码

- `0` 成功；
- `2` 配置/清单/尺寸不匹配/输出会覆盖原件等可预期错误（消息在 stderr）；
- `1` 其他运行错误。

## 测试

```sh
.venv/bin/python -m pytest tests/ -q
```

18 个测试覆盖 PNG 8/16 位往返与 Pillow 互通、CSV/JSON/直连/通配符入口、
尺寸拒绝、防覆盖、16 位位深保持、尘点无印记、各类问题标志、inpaint、
整组黑白点一致性与强制点、子进程 `python -m filmcorrect`。

## 目录结构

```
filmcorrect/
├── pngcodec.py      # 标准库 zlib/struct 的灰度 PNG 读写（8/16 位、全滤波）
├── flags.py         # 问题位标志、原因名、配色
├── plan.py          # CSV/JSON 清单、命令行计划、路径展开与校验
├── calibration.py   # 稳健多帧合成、暗/亮主图、组级问题掩码
├── correct.py       # 校正公式、问题像素处置/邻域补齐、整组黑白点与反相
├── report.py        # 哈希、命名去重、问题图、CSV、运行清单
├── pipeline.py      # 端到端编排（两遍：估计组黑白点 → 出图）
└── cli.py           # argparse 入口
examples/make_demo.py# 需求 6 的示例生成 + 定量核对 + 对比图
tests/test_filmcorrect.py
```

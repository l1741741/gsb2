# micro_synth — 显微多帧半像素位移离线合成

用同尺寸线性灰度 PNG 和一张位移表，把多次拍摄的标定片小块离线合成成
**两倍尺寸校样**，并明确区分「有独立直接采样支持」的位置与「只能借
邻域插值」的位置。

纯 Python 标准库实现（自带最小 PNG 编解码，依赖仅 `zlib/struct/csv/
json`），系统 `python3` 无需安装任何第三方包即可运行与测试。

## 快速开始

```bash
# 1. 生成三套合成夹具（四相位 / 缺竖直相位 / 局部错误）+ 2x 真值图
python3 -m micro_synth.cli make-fixtures fixtures/generated

# 2. 按作业（位移表）运行合成，全部产物写入 out/full
python3 -m micro_synth.cli run fixtures/generated/job_full.json --out-dir out/full

# 3. 跑测试（46 个用例，纯 unittest）
python3 -m unittest discover -s tests -v
```

## 固定坐标约定（单一事实来源：`micro_synth/geometry.py`）

| 概念 | 约定 |
| --- | --- |
| 像素索引 | 输入 `(r, c)`，r 向下为正、c 向右为正 |
| 像素中心 | 首图 `(r,c)` 中心 = 场景 `(x=c, y=r)`；首图 `(0,0)` 中心即场景原点 |
| 位移 | 第 i 图相对首图 `(dx_i, dy_i)`，原图像素单位，允许半像素；其像素中心 = `(c+dx_i, r+dy_i)` |
| 输出网格 | 2H×2W，输出 `(R,C)` 中心 = 场景 `(C/2, R/2)`；输出原点与首图原点固定对齐 |
| 直接采样 | 图像 i 的像素 `(r,c)` 是输出 `(R,C)` 的直接样本 ⇔ `C=2c+2dx_i` 且 `R=2r+2dy_i`（严格相等，公差 1e-6） |
| 有效区域 | 每图 ROI 为半开区间 `[r0,r1)×[c0,c1)`，按自身像素索引；ROI 外像素一律跳过，**不以黑色样本参与任何累积** |

位移必须落在半像素整数网格上（`2dx, 2dy` 为整数），未对齐会直接报错，
而不是被悄悄当成直接采样。

## 两层重建，标记互不混淆

1. **直接采样层**：ROI 内、中心严格落在输出网格上的像素投送到对应输出格。
   每格独立累积，并统计三种支持数：
   - `support_2d`：实际投进该格的直接样本数；
   - `support_h_axis`：x 半像素相位与该列奇偶一致、水平 ROI 非空的图数；
   - `support_v_axis`：y 半像素相位与该行奇偶一致、竖直 ROI 非空的图数。

   逐轴统计与另一轴解耦：**水平偏移相同的输入只会增加对应相位列的水平
   支持，绝不会被报告为在竖直方向也增加了直接采样**（见
   `tests/test_synthesis.py::test_same_x_shift_does_not_add_vertical_support`）。

2. **邻域借值层**：没有任何直接样本的格子，先沿行做分段线性插值，再沿
   列补整行为空的格子，边缘无外侧样本时做最近邻夹持。借值格统一打标
   （`h_interpolation / v_interpolation / edge_clamp / no_sample`），
   与 `direct` 格在覆盖图和 CSV 中明确区分。

## 分歧处理（阈值 + 策略）

同一输出格的两个直接样本灰度差超过 `threshold` 即记为一次分歧事件：

- 报告记录输出格 `(R,C)`、场景坐标 `(x,y)`、涉及的两张图名与各自取值、
  差值与阈值（`*_disagreements.txt`）；
- 该格打存疑标记，覆盖图中显示为红色；
- `policy`：
  - `downweight`（默认）：以该格中位数为稳健参考，偏离中位数超阈的
    **离群样本**权重折半（下限 0.01），彼此一致的多数样本权重保持 1；
    两样本僵持且无第三方仲裁时双方等权降权，合成器不擅自选边，存疑
    事实完整保留在报告中；
  - `mark_only`：只标记不降权，该格按普通均值合成。

## 作业 JSON（位移表）格式

```json
{
  "name": "demo",
  "threshold": 20,
  "policy": "downweight",
  "profiles": [{"name": "r4", "axis": "row", "index": 4}],
  "images": [
    {"name": "shot0", "path": "shot0.png", "dx": 0.0, "dy": 0.0},
    {"name": "shot1", "path": "shot1.png", "dx": 0.5, "dy": 0.0,
     "roi": {"r0": 1, "r1": 11, "c0": 1, "c1": 15}}
  ]
}
```

- `path` 相对作业文件所在目录解析；`roi` 可省略（默认整帧），越界 ROI 报错；
- `profiles` 可省略，默认取穿过输出中心的横/纵两条剖线。

## 产物清单（每次 run 导出 8 个文件）

| 文件 | 内容 |
| --- | --- |
| `*_composite_2x.png` | 两倍合成图（8 位灰度） |
| `*_reference_bilinear_2x.png` | 首图普通双线性两倍放大，供对照 |
| `*_coverage.png` | RGB 覆盖图：绿色系=直接采样（亮度随支持数 1/2/3/4+ 升高），蓝=水平插值，青=竖直插值，黄=边缘夹持，灰=无样本，红=存疑 |
| `*_coverage_legend.txt` | 覆盖图颜色图例与语义 |
| `*_support_counts.csv` | 逐格 support_2d / support_h_axis / support_v_axis / fill_flag / is_suspect |
| `*_usage_stats.json` | 逐图 ROI 像素、使用样本、框外样本、加权样本、分歧命中数 + 整作业覆盖统计 |
| `*_disagreements.txt` | 分歧报告（哪几张图的哪一处、各自取值） |
| `*_profiles.csv` | 剖线数值：合成值与双线性对照值并排，附支持数与填充标记 |

## 合成夹具（要求 5）

`fixtures/generated/` 由 `micro_synth/fixtures/builder.py` 生成并随仓库
提交。真值定义在 2H×2W 输出网格上（背景 30、竖直细条 220 于 C=6/15、
水平细条 200 于 R=5/16、4×4 方块 160），输入图通过对真值**点采样**得到，
因此完整四相位下每个输出格都有一个与真值严格相等的直接样本，可逐格断言。

| 变体 | 内容 | 验收点 |
| --- | --- | --- |
| `full` | 四种半像素相位 + 一张重复 (0,0) 图 | 合成图 768/768 格逐格等于真值、细条落在已知位置、零插值标记 |
| `missing_v` | 去掉两张 qy=1 相位图，并带 ROI | 奇 R 行 support_v_axis=0 且打插值标记；直接采样格仍等于真值；ROI 外不产生黑样本 |
| `local_error` | 同 full，重复图局部 3×2 输出格区域被加 120 | 分歧精确定位到 `p00_dup` 的补丁格、覆盖图红色标记、补丁外格仍逐格等于真值 |

## 模块布局

```
micro_synth/
  geometry.py   坐标约定、半像素网格量化、ROI 规范化
  pngio.py      最小灰度/RGB PNG 读写（含 16 位灰度归一化）
  synthesis.py  投送累积、逐轴支持、分歧检测降权、邻域借值、双线性对照
  report.py     覆盖图渲染、CSV/JSON/文本报告、剖线导出
  fixtures/     已知真值场景与三套夹具构建
  cli.py        run / make-fixtures 命令行入口
tests/          46 个 unittest 用例（几何/PNG、合成、夹具端到端、报告/CLI）
```

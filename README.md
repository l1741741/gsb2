# grainmeter · 本地染色试片分粒计量工具

质检台把染色试片照片转成前景遮罩后，两个颗粒挨在一起常被算成一个。
`grainmeter` 用**种子控制的确定性分水岭**把同一连通区拆成互不重叠的区域，
支持检验员逐个补种子 / 合并区域做局部修正，并能对照修正前后的区域数量、
总面积与邻区标签，说清“统计量为什么变了”。

- 纯 Python 标准库实现（Python ≥ 3.9），**无需联网、无需安装第三方包**，数据不出本机。
- 同尺寸灰度 PNG + 二值前景 PNG 输入；坐标始终是原图 0 基像素坐标（x 列、y 行）。
- 所有分割/边界归属确定可重复：相同输入两次运行的 `labels.png` 字节一致。
- 前景面积严格对账：原二值前景面积 = 已分配区域面积 + 待确认区域面积，差异恒为 0。

---

## 1. 30 秒上手

```sh
# 零安装，直接用系统 python3（仓库根目录下）
python3 -m grainmeter generate-samples --dir samples     # 生成五组演示小图
bash scripts/run_demo.sh                                  # 跑完整修正-对照演示（产物在 work/）

# 对你自己的图片：自动种子分割
python3 -m grainmeter run \
  --gray  photo_gray.png \
  --mask  foreground.png \
  --length-per-pixel 0.02 --unit mm \
  --auto \
  --out   runs/auto
```

`--length-per-pixel` 是“每像素对应多少实际长度”（例如标定后 1 px = 0.02 mm）。
不给标定时按像素单位输出（`--length-per-pixel 1 --unit px`）。

如需 `grainmeter` 命令，可 `pip install -e .`（仅注册入口，不装依赖）。

### 一键演示会做什么

`scripts/run_demo.sh` 依次执行（也可用 `PYTHON=/usr/bin/python3 OUT_DIR=demo_out bash scripts/run_demo.sh`）：

1. 生成五组样图到 `samples/`；
2. 对五组样图跑 `--auto` 自动分割；
3. 双粒样本**修改前**只给一个人工中心 → 整条粘连区算 1 个区域；
4. `add-seed` 补第二个中心 → 只重分该连通区，得到 2 个区域；
5. `compare` 输出前后数量 / 面积 / 邻区标签对照（`work/compare_double.md`）；
6. `merge` 合并这一对区域并出合并对照（`work/compare_merge.md`）；
7. 用含重复点 / 背景点 / 越界点的种子文件演示分类提示（`work/warn_double/`）；
8. 在多连通区的顶部截断样本上补种子，验证其他连通区标签像素不变（`work/top_patch/`）。

验证测试：

```sh
python3 -m unittest discover -s tests -v     # 21 个端到端/不变量测试
# 可选：用 scikit-image 的 watershed 做独立算法对照（需 .venv 里的 numpy/scipy/skimage）
.venv/bin/python tests/oracle_check.py
```

---

## 2. 输入约定

| 输入 | 要求 |
| --- | --- |
| 灰度图 `--gray` | PNG（8/16 位灰度、RGB/RGBA、调色板均可读取），试片原始照片或其灰度版；仅用作叠加底图 |
| 前景遮罩 `--mask` | 与灰度图**同尺寸**的二值前景 PNG；按亮度 ≥128 判为前景（0/255 最佳，1 位/调色板掩码也支持） |
| 标定 | `--length-per-pixel L --unit U`；或 `--calibration cal.json`，支持 `{"length_per_pixel":0.02,"unit":"mm"}` 或 `{"pixels_per_unit":50,"unit":"mm"}` |
| 种子（可选） | `.json` 或 `.csv`，人工点；`--auto` 同时从形状提自动种子；`--auto-seeds-file` 可载入 `auto-seeds` 产物 |

坐标约定：种子 `(x,y)` 与 `labels.png` 像素下标一致（原点在图像左上角，x 向右、y 向下），
允许浮点，栅格化用 half-up 取整到最近像素。CSV 至少含 `x,y` 两列，可选 `source,note,id,origin`。

种子 JSON 示例（`source` 缺省为 `manual`）：

```json
{
  "format": "grainmeter-seeds/1",
  "seeds": [
    {"x": 185, "y": 180, "source": "manual", "note": "左粒中心"},
    {"x": 295, "y": 180, "source": "manual"}
  ]
}
```

自动种子文件由命令生成，带完整来历：

```sh
python3 -m grainmeter auto-seeds --mask samples/double_touch/mask.png \
  --out work/auto_seeds.json
```

自动种子算法：对前景做精确欧氏距离变换（外补一圈虚拟背景，贴边截断也能感知边界），
每连通区取 `d ≥ max(min_peak_d, peak_frac·dmax)` 的高值像素并按 4 邻聚成峰簇，
每簇取距离最大点（并列按 y、x 最小）为一个种子；默认 `--peak-frac 0.45 --min-peak-d 3`。
薄到最大距离不足阈值的连通区不产种子，自动留为**待确认**。

---

## 3. 工作流与命令

所有修正都基于某次 `run` 的产物目录做**局部补丁**，并写出新的 run 目录；
原 run 不被修改，因此“修改前 / 修改后”可随时 `compare`。

```sh
# 完整分割（种子文件 + 自动种子可叠加；都不给则所有连通区留待确认）
python3 -m grainmeter run --gray G.png --mask M.png --length-per-pixel 0.02 --unit mm \
  [--seeds manual.csv] [--auto] [--peak-frac 0.45] [--out runs/r1]

# 检验员点出本该分开的第二个中心：只重分该种子所在连通区
python3 -m grainmeter add-seed --run runs/r1 --x 295 --y 180 \
  [--source manual] [--note "右粒中心"] --out runs/r2

# 合并指定一对区域（必须属于同一前景连通区；标签号见 metrics.csv / boundaries.png）
python3 -m grainmeter merge --run runs/r2 --label-a 1 --label-b 2 --out runs/r3

# 对照任意两个 run：数量、总面积（像素+标定单位）、标签空间匹配、分裂/合并事件、邻区标签变化
python3 -m grainmeter compare --a runs/r1 --b runs/r2 \
  --out-md compare.md --out-json compare.json

# 生成五组演示小图
python3 -m grainmeter generate-samples --dir samples [--ss 4]
```

错误点会以非零退出码和 `错误[code]` 提示：种子落在背景/孔洞（`on_background`）、
越界（`out_of_bounds`）、与已有种子同像素（`duplicate`）、合并跨连通区（`merge_cross_component`）、
标签不存在（`label_not_found`）、两图尺寸不一致（`size_mismatch`）。
种子文件里的问题点不会中断 `run`：它们被登记为未采用并在报告中分类列出。

### 局部修正为什么不影响其他连通区

- 首次 `run` 的标签号按“连通区扫描序 × 区内种子登记序”规范编号。
- `add-seed` / `merge` 复制父 run 的 `labels.png`，**只重算受影响的那一个连通区**：
  旧区域复用原标签号，新种子分配 `max(现有标签)+1`；合并保留较小标签号、另一标签像素全部改标。
- 因此补丁后父 run 与新 run 在受影响连通区之外的每个标签像素值完全相同
  （测试 `test_patch_keeps_other_components_pixels_identical` 逐像素断言）。

---

## 4. 输出产物（每个 run 目录）

| 文件 | 内容 |
| --- | --- |
| `labels.png` | **16 位灰度标签图**，与原图同尺寸同坐标；像素值即标签号（0=背景/孔洞）。Pillow 读取为 `I;16` / uint16 |
| `labels_color.png` | 标签彩色预览；待确认区域为橙色斜纹 |
| `boundaries.png` | 覆在灰度原图上的边界与标注：红=区域间分界，绿=前景外轮廓（含孔洞轮廓）；蓝十字=人工种子，黄点=自动种子，紫叉=重复/背景种子；标签号、比例尺 |
| `metrics.csv` | 每区域一行：`label_id,status,component_id,seed_ids,seed_sources,n_seeds,area_px,area_calibrated,cal_unit,eq_diameter_px,eq_diameter_calibrated,centroid_x_px,centroid_y_px,centroid_x_cal,centroid_y_cal,bbox_*,touches_border,truncated,neighbor_labels` |
| `seeds.csv` | 全部种子的 ID、原图坐标、来源（manual/auto）、来历、状态、所属连通区、重复对象、原因 |
| `report.md` | 中文报告：概览、**面积对账表**、三类种子问题与截断/待确认分区列表、种子来历表、区域统计表、邻接表、操作谱系、产物说明 |
| `report.json` | 机器可读全量结果（含 `region_meta`、`reconciliation`、`warnings`、`lineage_chain`、输入文件 sha256、参数） |
| `calibration.json` | 本次标定 |
| `inputs/` | 输入灰度/遮罩/种子文件副本，保证 run 可复现 |

**面积与等效直径**：`area` 为标签像素数；标定面积 = `area_px × lpp²`；
等效直径 `d_eq = 2·√(area/π)`（与该区域等面积的圆直径），标定单位下乘 `lpp`。
质心、包围盒均为原图坐标。

**对账不变量**（每次运行自动校验，失败即报错）：

```
mask 前景像素数 == labels 中非零像素数
              == Σ 已分配区域 area_px + Σ 待确认区域 area_px
unlabeled_foreground_px == 0 且 label_on_background_px == 0
```

### 报告中分别提示的四类情况

- `duplicate`：多个种子栅格化到同一像素，登记顺序中第一个采用，其余标 `duplicate` 并注明 `duplicate_of`；
- `on_background`：种子落在遮罩外（含颗粒内部孔洞），不参与分割；
- `out_of_bounds`：坐标超出图像范围；
- `truncated_region`：区域包围盒触及图像四边（`edges` 注明上/下/左/右），即贴图边截断颗粒，其面积仅为可见部分；
- 另有 `pending_component` 通知：无可信种子的连通区整体作为 `pending` 标签保留，绝不把其面积丢给背景。

---

## 5. 演示样例（`samples/`，由生成器产出）

| 场景目录 | 内容 | 期望自动结果 |
| --- | --- | --- |
| `double_touch` | 两个等大 r=60 圆相接（中心距 110） | 1 连通区 → 2 区域，两半各约 11142 px |
| `triple_touch` | 三个 r=60 圆链式相接（相邻中心距约 114） | 1 连通区 → 3 区域，邻接链 1-2、1-3 |
| `unequal_sizes` | r=62 与 r=42 不等大双粒相接 | 1 → 2，大面积约为小面积 2.2 倍 |
| `top_truncated` | r=82 颗粒顶部被裁并与 r=52 同伴相接，另有两个独立正常粒 | 3 连通区 → 4 区域；顶部标签 `truncated=true` |
| `holed_ring` | 单个外 r=72 / 内孔 r=26 的有孔颗粒 | 1 连通区 → 1 区域；孔洞保持 0；面积 ≈ π(72²−26²) |

每个目录含 `gray.png`（带径向明暗与确定性噪声的照片风格灰度）、`mask.png`（硬二值）、
`truth.json`（几何真值与期望计数）；`samples/manifest.json` 为总清单。
生成器用超采样抗锯齿 + 固定 LCG 噪声，逐次运行图像一致。

对照实验的解读方式（以双粒为例）：修改前 1 个标签覆盖 22284 px、无邻区；
补种子后 1→2 个标签，面积 11142+11142=22284 不变，邻接表从空变为 `1↔2`；
`compare` 的空间匹配表把旧标签 1 映射到新标签 {1,2}（分裂事件），
面积差列直接给出每个新区域从旧区域分走的像素——统计量变化完全可追溯到这次局部种子修改。

---

## 6. 算法与确定性说明

1. **连通区**：掩码 4 邻接并查/栈标记，按扫描顺序编号 `C0001…`；面积即像素数。
2. **距离变换**：Felzenszwalb 一维抛物线法求精确平方欧氏距离（纯 Python），
   掩码外补一圈零背景，使贴边截断形状的距离场在裁边处也正确衰减。
3. **自动种子**：距离高值阈值 + 4 邻峰簇 + 簇内确定性 argmax（d2 降序、y/x 升序）。
4. **分水岭**：地形 `h = −d²`（距离峰为低地），堆键 `(h, y, x, 标签序号)`；
   种子为强制标记先定主，每个像素只入堆一次、由最先扩张到它的波继承标签；
   同地形并列由坐标与种子序号唯一决胜。输出覆盖连通区全部像素，无重叠、无遗漏。
   该实现与 scikit-image `watershed(-dist, markers)` 在五组样例上区域数全一致、
   多数区域逐像素 100% 重合，三粒场景边界平均偏差 < 0.3 px（见 `tests/oracle_check.py`）。
5. **确定性**：无随机数参与分割（样图噪声用固定 LCG）、无 dict/set 迭代顺序影响结果
   （所有并列都有显式键）；测试断言两次运行 `labels.png` 哈希相同。
6. **单位**：所有标定换算集中在 `Calibration`；CSV/报告同时给像素值与标定值。

代码结构：

```
grainmeter/
  pngcodec.py    零依赖 PNG 读写（8/16 位灰度、RGB/RGBA、调色板、全部滤波反解）
  geom.py         连通区、精确 EDT、确定性标记分水岭、边界/邻接
  seeds.py        种子登记、JSON/CSV 载入、重复/背景/越界校验
  metrics.py      标定、区域统计（面积/当量径/质心/包围盒）、对账
  font5x7.py      内置点阵字体（叠加图标签号/比例尺，无需字体文件）
  render.py       彩色标签图与原图边界叠加
  samplegen.py    五组演示样图生成
  model.py        RunBundle 数据束
  engine.py       全量构建、局部补丁（merge/add-seed）、run 状态载入、compare
  outputs.py      run 目录/CSV/JSON/Markdown/对照报告落盘
  cli.py          命令行
tests/
  test_grainmeter.py  21 个 unittest（含 CLI 子进程与不变量）
  oracle_check.py     可选：scipy/skimage 独立对照
scripts/run_demo.sh   一键演示
```

## 7. 适用边界与建议

- 种子应点在**颗粒中心附近**（自动峰或人工中心）；在同一距离峰坡面上过近的额外种子
  只会得到很小的盆地——这是分水岭的正常行为；漏分的典型修法是在第二个距离峰附近补点。
- 完全没有可信种子的粘连区不会被强行拆分，而是整体进入“待确认”，由检验员补种子后重分。
- 工具面向本机离线小批量质检；纯 Python 实现在百万级像素图上约秒级~十几秒，
  样例图（约 0.17 MP）单次运行 < 0.5 s。
- 支持读取常见 PNG 变体；若输入是其他格式（JPG/TIFF），先另存为 PNG 即可。

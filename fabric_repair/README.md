# fabric_repair — 本地织物划痕补图命令

面向胶片扫描中“细划痕挡住织物纹理”的本地 Python 补图工具。输入 RGB PNG、
同尺寸二值修补遮罩和（可选的）同图纹理参考框；输出修补图、同坐标局部对照图、
未补遮罩、JSON/Markdown 报告和标注图，并支持一次生成多个候选供返看。

纯本地运行，不联网、不调用任何外部服务。

## 安装

需要 Python 3.10+ 与 NumPy / Pillow / SciPy：

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

仓库已附带可用的 `.venv`（numpy 2.x / Pillow 12 / scipy 1.15）时，
可直接用根目录的封装命令 `./scripts/fabric-repair ...`（自动选用 `.venv`）。

一键跑通“造样例 → 补图 → 核对 → 测试”：

```sh
./run_demo.sh
```

## 命令用法

### 单图补图

```sh
./scripts/fabric-repair repair \
  --image  fixtures/fabric/damaged.png \
  --mask   fixtures/fabric/mask.png \
  --out    demo_output/fabric/result_auto.png \
  [--ref 20,210,104,104] [--ref 556,176,124,124] \
  [--truth fixtures/fabric/source.png] \
  [--candidates 4] [--seed 20261206] \
  [--patch-size 0] [--max-rgb-mse 0.30] \
  [--compare PATH] [--unfilled-mask PATH] [--report PATH] [--report-md PATH] \
  [--annotate PATH] [--candidates-sheet PATH] [--verbose]
```

参数说明：

| 参数 | 说明 |
|---|---|
| `--image` | 输入 RGB PNG（灰度/带透明通道会自动转 RGB） |
| `--mask` | 同尺寸二值遮罩 PNG，非零像素即“待修补”范围（>127 判真） |
| `--ref x,y,w,h` | 同图纹理参考框，可重复；给多个框可分别对应两块不同调子。不给时从遮罩外全部已知像素找素材 |
| `--out` | 主结果路径（候选 1，确定性最优块） |
| `--candidates N` | 批量生成 N 个候选；候选 2..N 写为 `<名>_c2.png …`，并生成 `<名>_candidates.png` 总览 |
| `--truth` | 未受损参考图，仅用于在报告里写遮罩内 PSNR/MAE（不参与补图） |
| `--patch-size` | 匹配块边长（奇数）；`0` 表示按估计织距自动取 9..21 |
| `--max-rgb-mse` | 匹配质量闸门（归一化到 1 的 RGB MSE）；最佳块仍差于阈值的位置记为未补 |
| `--compare` | 同坐标局部对照图（每个连通域一行：受损/修补/可选真值，裁剪框三者完全相同） |
| `--unfilled-mask` | 未补位置的二值遮罩（素材不足时非空） |
| `--report / --report-md` | 机器可读 JSON 与人工可读 Markdown 报告 |
| `--annotate` | 全图标注：连通域编号框、检测到的分区线、显式参考框 |

未显式给出的旁路产物默认与 `--out` 同目录、同主名加后缀
（`_compare.png`、`_unfilled.png`、`_report.json/.md`、`_annotated.png`、
`_candidates.png`）。

### 批量任务

```sh
./scripts/fabric-repair batch --jobs examples/batch_jobs.json --outdir demo_output/batch
```

`jobs.json` 格式（路径相对于 jobs 文件所在目录；`refs` 为 `x,y,w,h` 字符串数组）：

```json
{
  "jobs": [
    {"name": "job1", "image": "a.png", "mask": "a_mask.png",
     "refs": ["10,20,120,120"], "truth": "a_ref.png", "candidates": 2}
  ]
}
```

每个任务产出 `<name>__result.png`、`__compare.png`、`__unfilled.png`、
`__report.json/.md`、`__annotated.png`，目录下另有 `batch_summary.json`。

## 实现思路

代码在 `fabric_repair/`：

- `imaging.py`：PNG/遮罩读写、`x,y,w,h` 框解析与裁剪。
- `analysis.py`：
  - 归一化高斯平滑得到低频**色调场**（遮罩内由周围已知像素插值）；
  - 一维二聚类分出暗/亮两块调子及各区代表色；
  - 在分区标签边界轮廓上用顺序 RANSAC + PCA 拟合**笔直分区线**
    （宽色调场已滤掉织纹，阈值穿越位置稳定；遮罩内轮廓由插值色调自然延伸）；
  - 结构张量估计每像素织纹**方向**（180° 无向周期），FFT 功率峰估计各区**织距/尺度**。
- `engine.py`：补图主循环。
  - 源池 = 遮罩外已知像素；给定参考框时仅允许 `参考框 ∩ 已知`，
    并通过积分图保证每个源块整段落在源池内；
  - 优先度 = 置信度（块内已填充比例）+ 分区线邻域加权，保证跨边界位置先补；
  - 每步在优先像素处取块，用 FFT 相关加速的**带遮罩 SSD** 在全源池打分，
    代价 = 已知重叠区 RGB 误差 + 结构引导图误差（让跨分区线的目标块优先匹配
    “同样跨过直线”的源块，边线因此接上）+ 分区标签误差 + 织纹朝向误差；
  - 只把源块中仍为待补的像素写回，**遮罩外像素永不写入**；
  - 无完整源块或匹配质量超闸门的位置写入未补遮罩；多候选通过优先度抖动与
    Top-K 抽样产生。
- `report.py`：参考范围聚类汇总、JSON/Markdown 报告、同坐标对照图、标注图、
  候选总览与 PSNR/MAE。
- `cli.py`：`repair` / `batch` 两个子命令。

## 演示样例与核对

`tools/make_fixture.py` 确定性生成：

- `fixtures/fabric/source.png`：720×520，左深靛蓝 / 右暖卡其两块调子，
  x=384 处笔直竖直分区线（含缝与高光），全幅 35° 斜向织纹、织距 7px，
  另加经纬交织与颗粒；
- `fixtures/fabric/damaged.png` 与 `mask.png`：5 道细划痕
  （竖直触上下边的 s1、跨分区线的 s2、浅区水平 s3、深区斜向 s4、触右边 s5；
  s1 与 s4 相交后遮罩共 4 个连通域）；
- `fixtures/fabric/refs.json`：深/浅两块干净参考框；`meta.json`：几何真值；
- `fixtures/scarce/`：已知区只剩 8px 窄条的素材不足用例。

`tools/verify_demo.py` 对照未受损参考检查（结果写入 `demo_output/verification.json`）：
遮罩外逐像素一致、分区线角度/位置连续、跨线剖面相关、修补区织纹方向/尺度、
遮罩内 PSNR/MAE、稀缺用例未补遮罩。最近一次完整运行 **17/17 通过**：

| 模式 | 遮罩内 PSNR | MAE | 方向中位误差 | 跨线剖面相关 | 未补 |
|---|---|---|---|---|---|
| 自动（无参考框，4 候选之候选1） | 38.52 dB | 2.33 | 0.27° | 1.000 | 0 |
| 双参考框 | 30.05 dB | 5.11 | 1.52° | 0.984 | 0 |
| 稀缺用例 | — | — | — | — | 11520/11520 |

单元/CLI 测试：`python -m unittest discover -s tests`（9 个用例，覆盖
框解析、PNG 往返、遮罩外逐像素不变、触边/多连通域、素材不足未补遮罩、
双分区检线、参考框池约束、CLI 与 batch 产物）。

## 适用范围与边界

- 对细条遮罩（数像素宽）、规则/半规则织物纹理和明确的平直分区效果最好；
  这也是本题胶片划痕的典型场景。
- 遮罩很宽、源池极小或纹理完全非平稳时，工具会把不可靠位置如实写入
  `*_unfilled.png` 并在报告中给出未补面积，而不是硬填。
- 参考框应选在干净、纹理与目标区域同调的位置；给两个框分别覆盖两种调子时，
  不同遮罩区域会按色调/朝向代价自动选用对应素材。

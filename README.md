# psf_deblur — 固定相机方向性拖影的本地 PSF 正则复原工具

灯光较暗、固定相机拍摄时，同一方向的小抖动会把刻线拉成不对称拖影。
本工具用拍摄同事提供的**点光源参考（点扩散核 PSF）**做本地复原，
支持 8/16 位灰度 PNG、非中心核原点、多档正则强度对比、边界延拓/局部 ROI、
同核重模糊误差图、噪声放大评估、裁剪统计与中文报告。仅依赖 `numpy` + `Pillow`，
全部计算在本机完成，不上传任何图像。

> 仓库里的 `renderer/` 是另一个独立的 Canvas 2D 场景基线（Node.js），与本工具无关。

## 1. 快速开始

要求 Python 3.10+（3.9 也可，代码使用了较新的类型写法但运行兼容）。

```bash
# 1) 安装依赖（建议虚拟环境）
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
#   若公司代理拦截 pip 证书，可临时加：
#   --trusted-host pypi.org --trusted-host files.pythonhosted.org

# 2) 一键跑完整演示（生成样例 → 16/8 位与 ROI 流程 → 原点检查 → 边界对照 → 测试）
bash scripts/run_demo.sh

# 或分步执行（仓库根目录下）：
.venv/bin/python -m psf_deblur make-sample --out samples/asymmetric --seed 42
.venv/bin/python -m psf_deblur run --config examples/configs/asymmetric16.json
.venv/bin/python -m psf_deblur run --config examples/configs/asymmetric8.json
.venv/bin/python -m psf_deblur run --config examples/configs/roi_left.json
.venv/bin/python -m psf_deblur position-check --sample samples/asymmetric --lam 1e-2
.venv/bin/python -m psf_deblur boundary-check --sample samples/asymmetric
.venv/bin/python -m unittest discover -s tests -v
```

不想跑演示也可以只校验配置/核：

```bash
.venv/bin/python -m psf_deblur validate --config examples/configs/bad_origin.json
# exit=2 并打印：核原点配置 [oy=99, ox=5] 超出核可用范围: 核形状为 9×35 ...
```

## 2. 配置文件（JSON）

所有相对路径相对于配置文件所在目录解析。完整示例见
[`examples/configs/asymmetric16.json`](examples/configs/asymmetric16.json)。

| 字段 | 必填 | 说明 |
|---|---|---|
| `image` | 是 | 待复原灰度 PNG，8 位（`L`/`uint8`）或 16 位（`I;16`/`uint16`）；RGB 会自动转灰度并在报告中注明 |
| `psf` | 是 | 点扩散核文件：灰度 PNG（8/16 位）、`.npy` 二维数组，或 `.csv/.txt/.tsv` 数值矩阵（逗号/制表符/空白分隔自动探测） |
| `origin` | 是 | 核原点 `[oy, ox]`（整数，行、列）：**点光源锚点在核裁剪图中的像素坐标**，允许非中心；越界直接报错 |
| `strengths` | 是 | 正则参数 λ 列表（正有限数），建议 ≥3 档；λ 越小越锐但噪声放大越强 |
| `labels` | 否 | 与 `strengths` 等长的档位名（用于图与报告） |
| `boundary` | 否 | `mirror`（默认，镜像反射）/ `edge`（边缘延拓）/ `zero`（零填充）/ `wrap`（循环，仅作反例对照） |
| `pad` | 否 | FFT 前每侧延拓宽度；`null` 自动取核长边 |
| `psf_normalization` | 否 | `sum`（默认，Σp=1，保持亮度直流增益）或 `l2`（‖p‖₂=1）；报告同时给出两种能量 |
| `truth` | 否 | 同尺寸真值 PNG（合成样例用），用于 PSNR/位置精度 |
| `display_range` | 否 | 所有对照面板共用的归一化亮度窗口 `[lo, hi]`，默认 `[0,1]` |
| `residual_scale` / `amplification_scale` | 否 | 误差图/放大图统一色标；默认跨档位取 99 分位自动确定，保证横向可比 |
| `roi` | 否 | 局部处理框 `[y0, x0, y1, x1]`（半开）；框外保留原观测，只把框内复原拼回 |
| `roi_halo` | 否 | ROI 外扩的邻域像素数（默认 48），邻域参与计算但不写回，保证拼接处有上下文 |
| `noise_regions` | 否 | `{"name","box":[y0,x0,y1,x1]}`：平坦噪声区，统计复原前后 std 与噪声放大比 |
| `position_checks` | 否 | 刻线位置测量：`axis:"x"` 测竖线（沿 y 平均得 x 剖面）/`"y"` 测横线；`band` 求剖面的范围、`search` 峰搜索窗、`polarity:"bright"/"dark"`、`expected` 期望坐标 |
| `crops` | 否 | 局部放大对比窗 `{"name","box":[y0,x0,y1,x1],"zoom":1..6,"cols":1..8}`，每窗输出一张 `crop_<name>.png` |
| `output_dir` | 否 | 输出目录；默认 `<配置目录>/output/<name>` |

### 核原点与坐标约定（重要）

核数组 `P` 形状 `(ph, pw)`，配置原点 `(oy, ox)` 是**点光源理想像在参考核图里的位置**。
`P[i,j]` 是相对锚点偏移 `(i-oy, j-ox)` 的响应，正向模型为

```
g[y, x] = Σ_{i,j} P[i,j] · f[y-(i-oy), x-(j-ox)]
```

FFT 放置时把 `P[i,j]` 放到循环网格下标 `((i-oy) mod Ny, (j-ox) mod Nx)`，
因此换一个错误原点（例如想当然用核中心）会让复原刻线整体错位——
`position-check` 命令把这一点量化为位置偏差（见第 6 节实测）。
工具会输出 `psf_preview.png`（带红色 origin 十字），可用来核对原点是否标对。

### 校验行为

启动时收集并报告所有配置问题，退出码 `2`：

- 缺 `image/psf/origin`、路径不存在、`strengths` 含非正数、`boundary` 非法、ROI 区间非法等；
- **空核/零能量核**（数组为空或全 0）、**核含负值**（列出数量、最小值与前 5 个坐标）、
  **原点超出核可用范围**（给出合法区间）；
- `wrap` 模式下核大于图像等不可行配置。

`examples/configs/bad_origin.json`、`bad_negative.json`、`bad_empty.json`
与 `examples/bad_inputs/` 提供了可直接运行的报错样例；`tests/test_core.py` 覆盖这些分支。

## 3. 方法

- **复原**：频域 Tikhonov 正则化最小二乘（基本带正则约束复原）

  ```
  Y = H·X + N ;   X_λ = conj(H) / (|H|² + λ) · Y
  ```

  `H` 由同一 PSF 与边界延拓网格经 `rfft2` 得到；多档 λ 共用同一个 `H` 与延拓网格，仅 λ 不同。
  复原在 float64、`[0,1]` 归一尺度完成，**不提前裁剪**。
- **重模糊与误差图**：每档用同一核、同一条正向算子把 `x̂` 重新模糊为 `ŷ`，
  残差 `r = y - ŷ` 即误差图（蓝-白-红发散色，所有档位共用对称色标）。
  残差呈噪声纹理 = 观测中未被核解释的噪声；残差里残留刻线/拖影结构 = λ 过大（欠复原）或核/原点/边界不准。
- **噪声放大指示**：对复原做 FFT 高通（截止 0.125·Nyquist）后求局部 RMS，
  输出热力图；并在 `noise_regions` 统计复原/观测 std 之比。
- **边界**：FFT 前按所选模式延拓（mirror 为 reflect 语义的可任意宽度反射索引，
  edge/zero 用 `np.pad`，wrap 不延拓走循环卷积），复原后裁回原尺寸。
  延拓宽度默认取核长边，足以把核支撑范围内的卷绕吸收到边界条带。
- **ROI 拼接**：裁出 `ROI + roi_halo` 的瓦片处理，只把 ROI 内结果拼回全图副本，
  框外保留原始观测；`boundary_map.png` 用图例标注 ROI 写回区（绿）、保留邻域 halo（青）、
  处理瓦片（蓝）、各边核支撑影响带（红）与“瓦片贴图像边”的延拓生效位置。
- **位深保留**：输出 PNG 按输入位深量化（8→`L/uint8`，16→`I;16/uint16`），尺寸不变；
  超范围像素在写回前裁剪，数量、占比、浮点极值与超出幅度全部记入 `stats.json` 与 `report.md`。

## 4. 输出产物（每个配置一个目录）

| 文件 | 内容 |
|---|---|
| `restored_level<k>_<bit>bit.png` | 第 k 档复原图，**原尺寸、原位深**（ROI 模式为整图拼接结果） |
| `restored_level<k>.npy` | 同图 float64 归一化原始复原（未裁剪），便于后续分析 |
| `error_level<k>.png` | 第 k 档残差误差图（共用色标） |
| `comparison.png` | 观测 / 真值（如有）/ 各档复原，**同一亮度窗口**对照 |
| `diagnostics.png` | 每档一行：复原、同核重模糊、残差误差图、高频噪声放大图 |
| `crop_<name>.png` | 配置 `crops` 指定区域的放大对照（观测/真值/各档） |
| `boundary_map.png` | 边界影响带 / ROI / halo / 瓦片标注 + 图例 |
| `psf_preview.png` | PSF 强度预览与配置原点十字 |
| `stats.json` | 全部机器可读统计：每档残差/裁剪/真值误差/噪声放大/刻线位置、核诊断、边界区域、配置 |
| `report.md` | 中文报告：配置、核校验、每档统计表、裁剪记录、位置测量、边界说明、产物清单、读数建议 |

另外两个独立检查命令产出：

- `output/position_check/position_check.png|.json`：正确原点 vs 原点右偏 vs 误用核中心的刻线位置对照；
- `output/boundary_check/boundary_left.png|boundary_right.png|boundary_check.json`：
  四种边界模式的左/右缘裁剪对照与右缘泄漏量化。

## 5. 在你自己的照片上使用

1. **准备图像**：把待复原灰度图存为 8 或 16 位 PNG（建议保留相机原始位深，不要先做对比度拉伸）。
2. **准备核**：从点光源参考照片裁出包含整条拖影的最小矩形 `psf.png`（灰度 PNG 即可）。
   核不必对称、原点不必在中心——拖影从锚点向哪个方向延伸，就把锚点在裁剪图中的
   像素坐标填进 `origin`。用 `validate` 或 `psf_preview.png` 确认十字落在点光源锚点上。
   核若来自减背景处理且含负值，工具会拒绝；请改用原始裁剪或先做非负化。
3. **写配置**：复制 `examples/configs/asymmetric16.json`，改 `image/psf/origin/output_dir`；
   第一次可保留 4–5 档 λ（量级参考：图像归一到 `[0,1]`、PSF Σp=1 时，
   本样例的有用区间约为 `1e-3 ~ 1e-1`；噪声越大越应取大 λ）。
4. **先校验再运行**：`python -m psf_deblur validate --config your.json`，通过后 `run`。
5. **选档**：打开 `comparison.png` 看刻线收拢，`diagnostics.png` 看残差是否只剩噪声、
   放大图与报告 3.4 看高噪区放大比，报告 3.2 看裁剪量。一般选“刻线 FWHM 已接近真值/视觉最窄”
   且“高噪区 std 放大 < ~2–3 倍、裁剪占比很低”的折中 λ；贴边刻线建议加 `roi` 并选 `mirror`。
6. **边界复核**：对贴边亮物运行 `boundary-check`（或自行把 `boundary` 分别设为 mirror/edge/wrap 跑一遍），
   确认右缘（或对侧）没有卷绕鬼影；正式结果不要用 `wrap`。

## 6. 自带样例与已验证的结果

`make-sample` 生成 `samples/asymmetric/`（640×480，同时含 8/16 位 PNG、真值、PSF、`manifest.json`）：

- 不对称 PSF `9×35`，原点 `[4,10]`（非中心）：垂直小抖动 σ≈1.7px，
  水平锚点左侧短反向尾、右侧单向长拖尾（τ≈7.5px）；
- **左边界全高亮条**（x=0–1，模拟图左边的亮物）；
- **靠边竖向亮刻线**（x=10–11，y=150–330，期望质心 10.5）；
- **低噪水平长刻线**（y=300–301 暗槽 + y=298 亮棱 + 4 个刻度，位于低噪区）；
- **平坦高噪底矩形**（y40–170, x330–600，附加 σ=0.035 噪声；全局 σ=0.004）。

在本机（numpy 2.2 / Pillow 12，CPU）实测的关键结论：

| 检查 | 结果 |
|---|---|
| 正确原点 `[4,10]`，λ=1e-2 | 靠边刻线质心 10.38，偏差 **0.12 px**，FWHM 2 px |
| 原点右偏 +8 → `[4,18]` | 质心 18.47，偏差 **7.97 px**（复原位置随错误原点移动） |
| 误用核中心 `[4,17]` | 质心 17.48，偏差 6.98 px |
| 观测（未复原） | 质心 14.64、FWHM 9 px（不对称拖影本身把位置拉偏） |
| 边界正向模糊右缘泄漏 | mirror/edge/zero ≈ −0.0006；**wrap = +0.029**（左亮物卷到右缘） |
| λ 扫描（16 位样例） | λ=1e-3 刻线最锐但高噪底 std 放大 ×7.8、1.4% 像素超界；λ=1e-2 真值 PSNR 23.6 dB、放大 ×2.0；λ=3e-2 PSNR 24.6 dB、放大 ×0.95 但刻线 FWHM 变 4；λ=1e-1 明显过平滑 |

`tests/test_core.py` 的 14 个测试覆盖：PSF 归一/空核/负值/越界、
Δ 点-PSF 坐标约定、左亮物在 mirror/edge/zero 下不跨右缘而 wrap 会、
正确原点恢复刻线位置（错误原点显著偏移）、8/16 位往返、配置错误收集、
以及 ROI 端到端（产物齐全、位深尺寸不变、ROI 外与原图逐像素一致）。

## 7. 目录结构

```
psf_deblur/
  config.py          JSON 配置解析与校验
  imgio.py           8/16 位灰度 PNG / npy 读写
  psf.py             核读取、校验、单位能量归一、原点约定
  conv.py            mirror/edge/zero/wrap 边界延拓与 FFT 卷积
  deconv.py          Tikhonov 多档频域复原
  metrics.py         残差/裁剪/真值误差/噪声区/刻线位置/高频放大
  sheets.py          对照图、误差图、放大图、边界图、裁剪图（PIL）
  pipeline.py        单配置完整流程 + stats.json + report.md
  samplegen.py       不对称拖影样例生成
  position_check.py  核原点偏移位置检查
  boundary_check.py  边界模式对照与泄漏量化
  cli.py / __main__.py  命令行：run / validate / make-sample / position-check / boundary-check
examples/configs/    16 位整图、8 位整图、ROI、三个坏配置
examples/bad_inputs/ 负核 / 空核文本样例
tests/test_core.py   14 个单元/集成测试
scripts/run_demo.sh  一键演示
requirements.txt     numpy、Pillow
samples/asymmetric/  生成的样例输入（运行 make-sample 后出现）
output/              各配置产物（运行后出现）
```

## 8. 限制与说明

- 本工具是**线性、已知核**的正则复原（非盲反卷积）；核形状/原点严重失准时任何 λ 都无法恢复正确位置，
  请先用点光源参考与 `position-check` 标定核。
- λ 的绝对量级与亮度归一化尺度相关；换用自己的数据时建议先用 `validate` + 小批量 λ 扫描，
  报告中的裁剪率、残差结构、噪声放大比和刻线 FWHM 是选档依据。
- 所有图像/核处理均在本地进程内完成；不依赖网络、不调用任何外部服务。

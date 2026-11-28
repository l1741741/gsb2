# 本地色卡颜色校正工具（colorcard）

博物馆瓷器拍摄时把标定色卡放在画角，交付前用同一批照片里的色块做颜色校正。
本工具在本地完成**色块质检 → 校正模型拟合 → 参数复用 → 成图校正 → 残差与越界报告**
全流程，纯 Python 实现，不联网、不调用任何外部服务。

## 1. 设计约定（颜色与透明通道）

| 主题 | 约定 |
|---|---|
| 文件格式 | 仅接受/输出 PNG |
| 颜色空间 | sRGB，数值为 **gamma 编码值**，内部统一归一化到 `0..1` 的 float64，不做线性化 |
| 位深 | 支持 8 bit 与 16 bit；输出位深与输入一致，尺寸不变 |
| RGB 图 | 按完全不透明处理，输出仍为 RGB |
| RGBA 图 | 校正只作用于 RGB；**alpha 原样保留**（含半透明过渡带），输出仍为 RGBA |
| 透明像素 | RGB 仍参与校正（避免半透明边缘色差），但色块采样时不计入统计 |
| 采样代表色 | 取不透明像素的**中位数**（抗灰尘/划痕），矩形四周内缩 25% 避开描边渗色 |

> Pillow 13 不能写多通道 16-bit PNG、读取时还会静默降为 8 位，
> 因此 16 位真彩色 PNG 的编解码在 `imageio_ex.py` 中按 PNG 规范用 zlib 自行实现
> （含全部 5 种行过滤器），已用 macOS `sips`/`file` 交叉验证文件合法性。

### 输入文件

**色块表 `chart.json`**（像素坐标，左上角原点）：

```json
{
  "name": "ColorChecker 24",
  "unit": "pixel",
  "coordinate_origin": "top-left",
  "patches": [
    {"id": "01", "name": "Dark Skin", "rect": [x0, y0, x1, y1]}
  ]
}
```

**参考颜色表 `references.json`**（sRGB，支持 0..1 或 0..255 两种量程，自动识别）：

```json
{
  "color_space": "sRGB",
  "encoding": "gamma-encoded",
  "value_range": [0.0, 1.0],
  "patches": [
    {"id": "01", "name": "Dark Skin", "rgb": [0.431, 0.302, 0.247]}
  ]
}
```

两表的 `id` 必须一一对应，缺失或多余都会直接报错。

## 2. 不可用色块的识别

每个色块独立质检，**原因可叠加、逐块给出**，绝不凭空补色：

| 原因标记 | 判定 |
|---|---|
| `no_opaque_pixels` | 采样区没有满足 alpha 阈值的像素（矩形出界/透明贴片） |
| `partially_transparent` | 不透明像素占比 < 90% |
| `clipped_high` | >2% 像素任一通道截断到 1.0（**过曝**） |
| `specular_highlight` | 显著亮于块中位数且接近白的局部像素 >3%（**反光高光**，不依赖截断） |
| `clipped_low` | >10% 像素任一通道压到 0（暗部截断） |
| `non_uniform` | 单通道标准差 > 0.08（照明不均/遮挡/污损） |
| `residual_outlier` | 首轮拟合后残差 z 分数 >2.5 且绝对 RMSE>0.1（污染/参考色错配） |

残差离群采用两轮拟合：首轮 → MAD 稳健离群剔除 → 终轮。
若剩余色块不满足模型最小样本数，或设计矩阵条件数 > 1e8（颜色分布过集中、病态），
流程**停止并返回退出码 2**，不写参数文件、不改动任何照片。

| 模型 | 自由度 | 最少色块 | 推荐色块 |
|---|---|---|---|
| `linear`（3×3 线性） | 9 | 3 | 6+ |
| `affine`（3×4 仿射，默认） | 12 | 4 | 8+ |
| `polynomial`（二阶多项式） | 31 | 11 | 18+ |

## 3. 可复用的校正参数

`calibrate` 把模型系数、参与/剔除/保留色块、质检阈值、图像元数据与拟合指标
存成一个 `.ccp.json` 参数文件。换一批照片时用 `check` 复用同一参数，
**只重新采样和算残差、不重新拟合**，直接打印每个参与拟合色块相对标定时的误差变化。

## 4. 输出产物（`apply`）

输出到指定目录，文件名沿用原图 stem：

| 文件 | 内容 |
|---|---|
| `<stem>.corrected.png` | 校正图：**原尺寸、原位深、原 RGB/RGBA 模式、alpha 不变**；越界值截断到 0/1 |
| `<stem>.gamut.png` | 越界图：红=高光截断(>1)，蓝=暗部截断(<0)，中灰=正常，透明区域保持透明 |
| `<stem>.residuals.json` | 每块实测/参考/预测值、逐通道误差、RMSE、是否参与拟合/保留块、越界统计、汇总 |
| `<stem>.compare.png` | 校正前后左右拼接**样片**（独立文件，不影响 corrected.png 的原尺寸） |

## 5. 合成照片验证

`synth` 子命令在临时目录生成整套自洽数据：24 色卡色块表、参考色表、
基准照、曝光照（增益 1.25 + 白平衡偏色 + 通道串扰 + 噪声）、第二批不同曝光照，
并人为注入：白块整体过曝、两个深蓝块上的高斯镜面高光斑（强到自然截断）、
RGBA 图右下角全透明/半透明区域。可分别用 8 bit 与 16 bit 生成。

## 使用流程

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt \
    --trusted-host pypi.org --trusted-host files.pythonhosted.org

# 隔离模式运行，数据目录与代码目录分离
PY=.venv/bin/python
$PY -I run_colorcard.py synth --out tests/data/synth

# 标定（保留 4 块不参与拟合，做独立验证）
$PY -I run_colorcard.py calibrate \
    --image tests/data/synth/exposure_shot.png \
    --chart tests/data/synth/chart.json \
    --references tests/data/synth/references.json \
    --params tests/output/batch1.ccp.json \
    --model affine --held-out 06 12 18 22

# 换一批照片：复用参数检查误差变化
$PY -I run_colorcard.py check \
    --image tests/data/synth/second_batch.png \
    --chart tests/data/synth/chart.json \
    --references tests/data/synth/references.json \
    --params tests/output/batch1.ccp.json \
    --report tests/output/second_batch.check.json

# 成图校正，产出全部交付物
$PY -I run_colorcard.py apply \
    --image tests/data/synth/second_batch.png \
    --chart tests/data/synth/chart.json \
    --references tests/data/synth/references.json \
    --params tests/output/batch1.ccp.json \
    --out tests/output/deliver/

# 测试
$PY -I tests/test_colorcard.py
```

## 模块结构

```
colorcard/
├── geometry.py    色块表读取、矩形内缩采样、高光/截断像素统计
├── imageio_ex.py  PNG 读写、8/16 bit 与 RGB/RGBA 约定、自实现 16bit 编解码
├── qc.py          七类不可用原因的质检与稳健残差离群
├── models.py      参考色读取、三种模型、尺度归一化最小二乘与病态检测
├── calibrate.py   标定/检查流程、两轮拟合、参数文件读写
├── apply.py       整图校正、越界统计与可视化、残差报告、对比样片
├── synth.py       合成数据集（曝光变化/局部高光/过曝/透明区）
└── cli.py         synth / calibrate / check / apply 四个子命令
```

## 边界与限制

- 色块坐标需人工或外部工具预先确定，本工具不做色卡自动定位与透视校正。
- 校正作用于 sRGB 编码值，适用于交付前整体校色；若需光度学线性分析，
  应先做 sRGB 反 gamma（本工具的输入约定明确不做这一步）。
- 过曝/反光块的信息已物理丢失，工具只剔除并报告，不会从其他块推测其颜色。
- 不支持隔行扫描 PNG 与 8/16 bit 以外的位深；非 PNG 格式直接拒绝。

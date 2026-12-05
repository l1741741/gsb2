# Bayer 坏点离线修补（去马赛克前）

相机坏点标定留下的原始裁片修补工具。工作在 **去马赛克之前的 16 位 Bayer 灰度图**
上，只处理人工标明的坏点，修补时 **只参考同一种 CFA 颜色的有效像素**，
并对高反差斜边做方向性保护，避免把边两侧揉成一道宽灰带。

## 依赖与安装

- Python ≥ 3.10，第三方依赖仅 `numpy` 与 `pillow`（测试另需 `pytest`）。

```sh
# 仓库内（.venv 已在 .gitignore 中）
python3 -m venv .venv
.venv/bin/pip install -e '.[test]'
# 或本机已有 uv：
uv venv && uv pip install -e '.[test]'
```

## 命令一览

```sh
# 1) 生成合成图样（斜边 + 近饱和 + 跨裁片边缘坏点，含两种奇偶起点）
python -m bayer_repair generate out/sample

# 2) 修补一张裁片
python -m bayer_repair repair \
    out/sample/crop_even/crop.png \
    out/sample/crop_even/defects_sensor.csv \
    -o out/fixed.png \
    --report out/report.csv \
    --unprocessed out/unprocessed.csv \
    --preview out/preview.png \
    --pattern RGGB --origin 4,6 --frame sensor

# 3) 只核对坐标与参考充分性，不写结果图
python -m bayer_repair inspect crop.png defects.csv \
    --report report.csv --unprocessed un.csv \
    --pattern RGGB --origin 4,6
```

### 参数说明

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--pattern` | 必填 | 裁片左上起始的 Bayer 排列：`RGGB / GRBG / GBRG / BGGR` |
| `--origin` | `0,0` | 裁片左上角在**原传感器**上的 `row,col`，允许奇数；真实色位由传感器坐标奇偶决定 |
| `--frame` | `sensor` | 坏点表坐标系：`sensor`（原传感器坐标，自动换算）或 `crop`（裁片坐标） |
| `--max-ring` | `3` | 同色晶格搜索环数，1 环 = 物理距离 2 像素 |
| `--min-references` | `4` | 判定参考充足的有效同色位数下限 |
| `--edge-threshold` | `0.04` | 方向轴跨差阈值，占满量程的比例 |
| `--max-value` | dtype 上限 | 满量程 DN（uint16 默认 65535） |

## 坏点表格式

带表头的 CSV，列名兼容 `sensor_row/sensor_col`、`crop_row/crop_col`、`row/col`、
`y/x`；允许额外的 `kind`、`note` 等列（读取时忽略）。`--frame sensor` 时
按原传感器坐标给点，工具结合 `--origin` 换算到裁片坐标。

## 修补算法

1. **同色位几何**：Bayer 同色位物理间距恒为 2。R/B 平面只取轴对齐邻居，
   G 平面额外含两条对角线；异色系像素永远不进入估计。
2. **缺陷簇互斥**：坏点集合一次性展开为掩码，聚在一起的坏点收集参考时
   互相视为无效，只由真实有效像素包围，搜索按固定环序向外扩张。
3. **边缘感知**：参考按穿过目标点的四条方向轴（水平、竖直、两条对角）分组，
   轴两侧都有有效参考时计算轴跨差。跨差超过阈值的轴判为“跨边”并弃用；
   存在安全轴时取安全轴估计的均值。
4. **保守回退**：
   - 有效参考数 `< min-references` → 保留原值，状态 `insufficient_reference`；
   - 所有可度量轴都跨强边 → 不强行插值，状态 `edge_no_safe_axis`；
   - 边角处凑不出双侧轴时，参考数达到加倍门槛（`2 × min-references`）
     才允许全参考均值（`flat_mean`），否则同样保留。
5. **确定性**：无随机、无迭代。坐标先去重排序，统计量对称，
   结果不随坏点表行序变化；非坏点位置逐位保持不变。
6. 舍入采用四舍五入并截断到位深范围，输出仍为 `I;16` PNG。

## 输出产物

| 文件 | 内容 |
| --- | --- |
| `fixed.png` | 16 位灰度 PNG（`I;16`），可直接送入后续去马赛克流程 |
| `report.csv` | 逐点报告：裁片坐标 + 传感器坐标、CFA 颜色、原值/替换值、状态、方法、参考数、采用的轴、最小跨差、阈值 |
| `unprocessed.csv` | 未处理清单（保留原值的点，含原因说明） |
| `preview.png` | 8 位 RGB 三栏对照：原始裁片 / 修补结果 / `|差异|×8` 暖色图，叠加坏点处置标记与 2×2 相位示意 |

状态取值：`repaired`、`insufficient_reference`、`edge_no_safe_axis`、
`out_of_crop`（坐标落在裁片之外，不改动图像）。

## 合成图样（`generate`）

- 传感器 64×72，一条约 3px 平滑过渡的**斜向高反差边**，暗区 ~2200 DN、
  亮区 ~62000 DN（近饱和）；
- 坏点：暗区孤立热点、亮区孤立冷点、同色 2 连点、2×2 四色簇、近饱和区热点、
  贴角/贴边点与同色边缘簇，以及落在两个裁片之外的传感器坐标；
- 同时输出偶起点 `(4,6)` 与奇起点 `(5,7)` 两个 40×48 裁片，
  各自带 `crop` 与 `sensor` 两套坐标表，可直接验证奇偶起点下同色位选择一致。

## 测试

```sh
.venv/bin/python -m pytest
```

覆盖：相位周期与负坐标、同色位偏移几何、异色系隔离、缺陷簇互斥、
2×2 簇修补、顺序无关与去重、奇偶起点色位一致、边角参考不足保留、
成片缺损与扩环恢复、斜边跨边保护、非坏点逐位不变、16 位 PNG 往返、
坐标帧换算、CLI 端到端与 dry-run。

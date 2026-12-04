# map2svg — 有限颜色 PNG 地图 → 可编辑 SVG 矢量分区

老地图图例上的颜色是一块一块填的，重新排版时需要把各色范围提取成可以
继续编辑的矢量图。本工具离线运行，**只依赖 Python 标准库**（3.8+），
输入是已经分成有限颜色的 PNG，输出每个区域一条 `<path>` 的 SVG、
一份 JSON 报告和一张原图/矢量叠图预览。

## 快速开始

```bash
# 1. 生成一份小型测试输入（32x20 的 PNG + 图例 JSON）
python3 map2svg.py sample --out sample.png --legend legend.json

# 2. 转换（epsilon=0 禁用简化，逐像素精确）
python3 map2svg.py convert sample.png --legend legend.json --epsilon 0 \
    --svg out.svg --report report.json --preview preview.svg
```

`examples/` 里已有一份生成好的样例和转换结果，可直接打开
`examples/sample.preview.svg` 查看叠图效果。

## 颜色表（图例）

JSON 文件，三种写法均可：

```json
{"#4caf50": "草地", "#2196f3": "水域"}
{"colors": {"#4caf50": "草地"}}
[{"color": "#4caf50", "name": "草地"}]
```

- **完全透明**（alpha=0）的像素视为图外，不进入任何区域；
- **未知颜色**（不在图例里）不会默默归入已有颜色：报告
  `unknown_colors` 里逐像素列出位置，几何上按图外处理；
- 半透明像素（0<alpha<255）按不透明处理并在 `warnings` 里提示。

## 区域与边界规则

- 同色块按**上下左右**（4-邻接）连通；只在一个角上相碰的两块是
  不同区域，各自一条 path；
- 区域内的洞、被另一块颜色包围的小岛（甚至多层嵌套）都正确表达：
  每个区域一条 `<path>`，外轮廓与洞作为子路径，配合
  `fill-rule="evenodd"` 填充；
- 相邻区域共用的边界在内部是一条「链」，**只简化一次、两侧共用
  同一份几何**，所以简化后两边边界仍然吻合，不会裂开留白线；
- `--epsilon 0` 时只做不改变几何的共线点去除，输出可按原图尺寸
  重画并逐像素对照（1 单位 = 1 像素）。

## 简化与校验

`--epsilon ε` 对每条链做 Douglas-Peucker 简化（端点固定）。简化可能
吃掉 1 像素宽的通道、或把原本不相连的区域接通，因此每次转换都会
自动把矢量结果**回栅格化**并与输入逐像素对照，报告的 `validation`
段包含：

- `pixel_exact` / `mismatches`：不一致像素的位置、期望区域、实际区域；
- `adjacency_preserved` / `adjacency_added` / `adjacency_lost`：
  邻接关系是否变化（`added` 即「原本不相连的区域被接通」）；
- `per_region`：每个区域的像素面积、矢量面积、面积变化、丢失像素数。

校验发现不一致时进程退出码为 1。预览 SVG 里不一致像素以品红色标出。

## 报告与可追溯性

报告（JSON）为每个区域列出：编号、图例颜色与名称、像素面积、
包围盒、质心、洞的数量、相邻区域及共用边界长度。SVG 的每条
`<path>` 带 `data-region-id / data-color / data-name /
data-pixel-area / data-bbox / data-centroid` 属性，预览图里每个区域
中心标注了编号，可以从矢量直接追回输入位置。

## 预览图分层

`*.preview.svg` 是一个分层的 SVG，在编辑器里可按层开关：

| 层 | 内容 |
|---|---|
| `layer-original` | 原始 PNG（内嵌 base64，像素级显示） |
| `layer-vector` | 矢量区域半透明叠图 |
| `layer-labels` | 区域编号标注 |
| `layer-mismatches` | 校验不一致像素（品红，仅在不一致时出现） |

## 测试输入

`python3 map2svg.py sample` 生成的 32x20 样例覆盖了关键情形：
两个只在一个角上相碰的城区块、被湖包围的森林小岛（岛内还有草地洞，
三层嵌套）、1 像素宽的河道与水渠、1 像素宽的森林半岛，以及 3 个
图例外颜色的像素（演示报告定位）。`--no-unknown` 可去掉后者。

## 实现说明

纯标准库：自带 PNG 解码（非交错的灰度/RGB/RGBA/灰度+Alpha/调色板，
1/2/4/8/16 位）与编码。边界按像素裂缝边提取，在交叉点断成链；
区域轮廓按「区域在左手边、交叉口优先左转」的规则装配成环——
该规则保证对角相碰的色块各自沿紧贴自己的弧走，不会被缝在一起。
已知限制：Adam7 交错 PNG 需先转存为非交错；超大图的全图校验较慢
（逐区域回栅格化）。

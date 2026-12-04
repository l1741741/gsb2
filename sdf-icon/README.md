# sdfkit — 单色图标距离场转换与预览

把美术交付的单张透明 PNG 图标转换成**有符号距离场贴图**（signed distance
field，SDF），并提供本地预览，对比"直接放大原图"和"由距离场还原"的效果。
纯 Python 标准库实现：无 numpy / PIL / scipy / tkinter 依赖，不需要联网。
以下命令在 `sdf-icon/` 目录下运行。

```sh
python3 -m sdfkit samples                     # 生成随仓库的 samples/*.png
python3 -m sdfkit preview samples/ring.png board.png --zoom 10 --stroke 3
python3 -m sdfkit serve samples/ring.png       # 本地交互预览 (浏览器)
python3 -m unittest discover -s tests          # 65 个测试
python3 -m sdfkit verify --out artefacts       # 样例自检 + 产物
```

## 安装要求

- Python 3.9+（已在 3.14 上验证）
- 无第三方包。`pip install -e .` 可选，用于得到 `sdfkit` 命令；不安装时用
  `python3 -m sdfkit` 亦可。

## 输入

单张 8 位、非隔行的 PNG：灰度、灰度+alpha、RGB、RGBA、调色板均可。工具
只读取 alpha 通道（调色板/灰度/RGB 里没有 alpha 时视为全覆盖）。像素值按原始
编码值使用（不做 gamma/线性化），这正是 alpha 覆盖度需要的语义。

## 输出约定

| 量 | 值 |
|---|---|
| 格式 | 8 位灰度 PNG（`convert`），RGBA 图仅用于预览 |
| 内部/外部 | 有符号：**内部为正，外部为负**，0 为轮廓 |
| 单位 | 源图像素（不是输出画布像素） |
| 编码 | 字节 `0..255` 线性覆盖 `-range .. +range` |
| 轮廓 | 距离 0 编码为 127.5，即四舍五入后的 **128** |
| 截断 | 超过 `±range` 的值截到 `0` / `255` |
| 画布 | 原图 + 每边至少 `range` 的留白；原图位置记录为 `offset_x/offset_y` |

`convert` 会输出一份 JSON 摘要（或用 `--manifest` 写到文件），包含画布尺寸、
原图位置、留白、连通块/孔洞数量、以及内外侧是否发生截断
（`clamped_inner` / `clamped_outer`）。注意截断标记描述的是**请求的几何量**，
不是"贴图里出现了 0 或 255"——恰好等于 `range` 的合法距离也会编码成端点。

## 语义细节

- **内部定义**：alpha ≥ 阈值（`--threshold`，0..1，或 0..255）。阈值 0.5
  即 alpha ≥ 128 计为内部；alpha=127 的过渡像素在 0.5 阈值下算外部。
- **贴边像素**：外部距离只针对轮廓测量，绝不把画布边界当成墙。留有 padding
  时，紧贴原图边缘的像素对面就是 padding（外部），所以它的外距很小而不是
  大数值。`--padding` 可显式指定 `L,T,R,B`；不足时仍会生成，但
  `padding_ok=false` 并提示饱和。
- **留白与位置**：默认留白由 `range` 推导，保证画布内所有外部距离都可表达；
  原图在新画布中的位置通过 `offset_x/offset_y` 记录，预览据此对齐。
- **空图**：`status="empty"`，整张贴图全 0（全部外部），画布仍带留白。
- **实心图**：`status="solid"`，全部为内部；若紧贴画布且没有 padding，则到
  虚拟边界测量，深处会截断并标记 `clamped_inner`。加 padding 后 padding 是
  真正的外部，可正常表达外距。
- **透明孔**：按几何处理，孔内的距离为负，不会被填实；`hole_count` 报告孔洞
  （4 连通、不与画布边界相连的外部区域）。`piece_count` 报告分开的几块。
- **抗锯齿轮廓**：贴图先在 4–8 倍超采样覆盖率上求精确欧氏距离，再采回输出
  网格，缩放时轮廓平滑。`supersample` 可手动指定 1..8。

## 预览

`preview` 生成一张并排画布（左：原图直接放大；右：距离场还原）。两块共享同一
坐标系：预览像素 `p` 采样画布坐标 `(p+0.5)/zoom`，原图按 `offset*zoom` 放
置，因此两张图的取样位置逐像素对齐。

- `--zoom`：缩放倍数。
- `--fill`：填充色（`#rrggbb` 或颜色名）。
- `--stroke` / `--stroke-color`：描边宽度按**预览画面像素**理解。描边居中于
  轮廓，填充覆盖由 `d >= 0` 独立决定，所以改描边不会挪动图标；改缩放时描边
  的视觉粗细保持不变。
- `--mode both|sdf|source`、`--filter bilinear|nearest`、`--no-label`。

`serve` 起一个只绑定 127.0.0.1 的本地页面，滑块可实时切换缩放、填充、描边与
模式，走的是和 CLI 完全相同的渲染代码。

### 超范围处理

`range*zoom` 是贴图在预览里能表达的距离（预览像素）。描边半宽超过它时：

- 预览把描边限制在可表达范围内，**不会**把无效值画成一整块色；
- 端点字节（0/255，含义是"至少/至多 range"）对应的样本不参与描边绘制；
- 画布底部和 `/info` 给出 `SUPPORT ...` 提示，说明当前支持的像素范围；
- 返回的 `meta.warning` / `invalid_values` 也标出该情况。

原图一侧的描边是视觉参照，直接由预览分辨率下的轮廓计算，不受贴图范围限制。

## 仓库样例

`samples/` 由 `sdfkit/samples.py` 程序化生成（`python3 -m sdfkit samples`）：

| 文件 | 用途 |
|---|---|
| `ring.png` | 25×25 细环，中心透明孔；验证孔洞不被填实、内外方向正确 |
| `edge_bar.png` | 24×24 斜条，一端超出画布边缘；验证贴边像素仍有外部 |
| `two_blobs.png` | 两个间距 1px 的小方块；验证分开的块与狭窄外部通道 |
| `empty.png` / `solid.png` | 空图（整张贴图全 0）/ 实心图（全内部，深处截断并标记） |

`verify` 会自动跑以下断言并生成产物（`--out`）：

1. `hole_not_filled`：环心距离为负，环带为正，`hole_count=1`；
2. `separate_pieces`：两块连通，块间 1px 通道距离为负；
3. `distance_direction`：环带各方向为正、孔内与远处留白为负；
4. `range_invariance_ring` / `_two_blobs`：只改 `range`（4..24）时，轮廓
   交点位置逐点漂移 ≤ 0.2px、整体中心漂移 ≈0（实测 per-crossing 0.125px，
   centre 0.000px）——同一倍率还原的轮廓没有整体偏移；
5. `edge_touch_exterior`：画布角落与越界侧均为外部，外距有界且 `< range+1`；
6. `empty_and_solid`：空图全 0；实心图全内且深处截断；带 padding 时外部可表达；
7. `preview_range_warning`：超大描边会给出支持范围提示，且不画成色块；
8. `preview_alignment`：不同缩放下两块画布尺寸与偏移一致。

为了让"只改 range"成为可比较的变量，range 每增加时留白同步增加，
轮廓位置按原图坐标（`offset` 之外）比较；超采样档位随画布大小变化会带来
极小的量化噪声，上方阈值即覆盖该噪声。

## 代码结构

```
sdfkit/
  pngcodec.py    自带 PNG 编解码（RGBA8 + 灰度输出）
  distance.py    精确欧氏距离变换（Felzenszwalb & Huttenlocher）
  sdf.py         覆盖率→SDF、编码/解码、留白、连通块统计
  preview.py     并排预览渲染、描边与范围提示
  tinyfont.py    预览标注用的 3×5 位图字体
  samples.py     程序化样例
  verify.py      自检与产物生成
  server.py      本地交互预览（http.server）
  __main__.py    CLI：convert / preview / mask / samples / verify / inspect / serve
tests/           unittest：编解码、距离、SDF、预览、CLI、服务端、验收断言
```

## 已知限制

- 只支持 8 位非隔行 PNG（16 位、隔行、APNG 会在解码时明确报错）。
- 纯 Python，大图标（>1000px 边长）的构建与预览会较慢；超采样默认随画布
  尺寸降档，也可用 `--supersample 1..8` 手动权衡精度与速度。
- 贴图是单通道，只适合单色图标；彩色图标会丢失颜色（本就按单色指示图标设计）。
- 贴图按 1 采样/源像素存储。细环、孔洞和斜坡轮廓能准确还原，但**凸角**在放大时
  会有约 1 源像素的圆化——这是 1 texel/px 重建的固有极限（`solid` 样例的
  方角在预览里可见）。需要更锐的角就应按更高分辨率烘焙贴图；本工具当前不做
  多倍率贴图输出，以免与"单位=源像素"的编码约定冲突。
- 编码是线性的，8 位精度下细描边在极大缩放时仍受 `range` 与量化限制，
  预览会如实提示支持范围而不是掩盖。

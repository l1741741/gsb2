# meshcheck — 本地 OBJ 三角网格绕序检查与修复

面向“外包交付的 OBJ 在双面预览正常、开启背面裁剪后出现缺面”这一类问题的本地工具。
它按**位置索引**判定拓扑相邻，因此同一零件的贴图接缝两侧仍算邻面；修复只反转面的绕序，
每个角的“顶点索引 + 纹理坐标索引”配对原样保留，组（`g`）与材质（`usemtl`）不变。

纯 Python 3.10+ 标准库实现，无第三方依赖，不联网。

## 快速开始

```sh
# 1. 检查并出报告 / 预览（不修改文件）
python3 -m meshcheck inspect path/to/model.obj \
    --report out/inspect.md --json out/inspect.json

# 2. 修复；开放片可指定参考面（面 1 保持原朝向）
python3 -m meshcheck repair path/to/model.obj -o out/model-fixed.obj \
    --reference-face 1 \
    --report out/repair.md --json out/repair.json

# 3. 把修好的 OBJ 重新导入复查，并确认角配对 / 未改面 / 翻转清单
python3 -m meshcheck verify path/to/model.obj out/model-fixed.obj \
    --report out/verify.md --json out/verify.json

# 4. 跑内置的三组示例（封闭盒 / 带贴图接缝的开放片 / 三面共边）
python3 -m meshcheck demo --output out/demo
```

修复默认不重算法线：绕序反转后，原有 `vn` 绑定会跟着同一角一起换位，不会错配。
若确实需要按新绕序重算法线，加 `--add-normals`，只会为被翻转的面追加新的 `vn`。

## 报告内容

- 边界边、被多于两面共用的边（非流形边）、退化面、相邻面绕序冲突；
- 每条问题带**原始面号**与所在边，并按几何连通片分组；
- 每个连通片下再列出可定向片（封闭/开放、是否碰到非流形边）及处理方式；
- 修复报告的“复查”一节核对：面数、顶点数、纹理坐标数、面顺序、组/材质记录、
  是否存在“计划外翻转”或“计划翻转但文件未变”的面。

## 修复策略

1. **定向范围**：只沿两面共用的（流形）边传播朝向。三面及以上共用的边会把网格切成多个
   定向片，不跨非流形边强行统一，避免把一个壳的朝向带到另一个壳上。
2. **封闭片**：用有符号体积判定内外面；信号足够强时统一朝外，信号过弱时退回“参考面保持
   原朝向”，并在报告里说明无法明确内外。
3. **开放片**：保留指定参考面（`--reference-face`）的朝向；未指定时用片内最小编号面，
   并在报告中注明。
4. **无法一致定向**（如不可定向曲面）或**退化面**：整片/整面不动，报告单独列出“未参与
   修复的面”。翻转清单与“保持原绕序的面”清单互不重叠。

## 预览

`inspect` / `repair` 会用**同一个相机**输出：

- `*-original-cull-off.png`：关闭背面裁剪（背面着不同颜色）；
- `*-original-cull-on.png`：开启背面裁剪，绕错的面被剔除，露出后面的洞；
- `*-repaired-cull-on.png`：修复后开启背面裁剪，缺面消失；
- `*-before-after.png`：把后两张拼在一起，便于直接对照。

预览是内置的简易光栅器（正交轨道相机 + z-buffer），用于快速对照，不是最终渲染质量。

## 示例自检（`demo`）

`artifacts/demo/README.md` 汇总三组输入的自检结果，同时保留：

- `artifacts/demo/fixtures/`：三组原始输入 OBJ；
- `artifacts/demo/*-repaired.obj`：只改绕序的修复结果（默认）；
- `artifacts/demo/*-repaired-with-normals.obj`：额外重算法线的版本；
- `artifacts/demo/*-report.{md,json}`：逐件报告（问题、修复清单、复查）；
- `artifacts/demo/preview/*.png`：同一相机下的裁剪前后对照。

三组输入的预期：

- `closed_box`：修复 3 个绕反面后，所有面朝外（有符号体积为正），角上的 v/vt 配对不变；
- `uv_seam_open_patch`：接缝两侧按位置索引仍判为邻面；参考面 1 保持原朝向，另一侧的
  绕反面被翻转；独立的三角面连通片保持原值；
- `three_faces_edge`：边 1-2 被三个面共用；只有两面板内的冲突被修复，两个翻片保持原值。

每个示例都会重新导入输出的 OBJ 再复查（`verify` 的同一套比对），并生成报告与预览。

## 限制

- 输入必须是三角面；四边形等 `f` 会直接报错并提示先三角化（工具不擅自切分，以免改变外包
  数据的面编号）。
- 只处理绕序，不重拓扑：不合并重复顶点、不改 UV、不修洞。
- 法线默认保持原绑定；`--add-normals` 时只为被翻转的面追加平面法线。
- 贴图采样只用于预览取色，不做完整纹理插值。

## 测试

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -v
```

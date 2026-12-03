# objbake — OBJ 场景烘焙工具

把一份 JSON 实例表(源文件 + 变换矩阵 + 可选父实例)烘焙成**一份可直接审看的 OBJ**:实例变换落进顶点和法线,镜像件的绕序已修正,开背面裁剪不会缺半边。

无第三方依赖,Python 3.9+ 即可运行。

## 用法

```sh
python3 objbake.py instances.json -o baked.obj --report report.json
```

* 输入 OBJ 须为**三角面**;`v` / `vt` / `vn` 索引各自可缺省(`f v`、`f v/vt`、`f v//vn`、`f v/vt/vn` 均可),支持负索引(`-1` = 最后一个)。
* 输出与报告都先写临时文件、成功后原子替换——**失败不会留下覆盖旧成品的半份 OBJ**。
* `--tri-detail N` 控制报告中每个实例保留的逐三角形对照条数(默认 1000)。

## 实例表格式

```json
{
  "instances": [
    {
      "name": "panel_right",
      "source": "panel.obj",
      "matrix": [[-1, 0, 0, 1.6], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
      "parent": null
    }
  ]
}
```

* `source` 相对实例表所在目录解析。
* `matrix` 为 4x4 嵌套数组或 16 个数的行主序数组,列向量约定 `p' = M * p`。
* `parent` 引用另一个实例的 `name`;世界矩阵 = 父世界矩阵 × 本地矩阵,层级深度不限。

## 行为约定

| 场景 | 行为 |
| --- | --- |
| 镜像(行列式 < 0) | 翻转三角形绕序,可见面朝向与原模型一致;法线照常变换 |
| 非均匀缩放 | 法线用世界矩阵 3x3 的**逆转置**变换并归一化,仍垂直于表面 |
| UV | 不随变换改动,与源三角顶点逐角配对 |
| 缺法线的三角面 | 一律按烘焙后几何补平面法线(行为一致,报告中按面计数) |
| 组名 / 材质 | 输出 `o <实例名>`、`g <实例名>__<源组名>`;`usemtl` 原样保留 |
| 材质名冲突 | 同名材质被不同源文件引用时,改名为 `<源文件主干>__<材质名>` 并在报告中点名 |
| 零缩放(行列式 = 0) | 报错并指名实例,法线不可求,不产出文件 |
| 实例环 / 父实例不存在 | 报错并列出环上的实例名 |
| 索引越界 / 非三角面 / 格式非法 | 报错并给出 `文件:行号` |

## 报告内容

`report.json` 按实例给出:父链、行列式与是否镜像、三角数、变换前后包围盒(`bbox_source` / `bbox_baked`)、法线来源计数(自带 / 补平面)、材质与组名,以及逐三角形对照(`geom_normal_source` / `geom_normal_baked` / `geom_normal_expected` / `orientation_dot`,点积应 ≈ 1)。材质冲突在 `material_conflicts` 中点名并给出改名映射。

## 小样

```sh
python3 make_sample.py          # 生成 sample/(源 OBJ + 实例表 + MTL)
python3 objbake.py sample/instances.json -o sample/baked.obj --report sample/report.json
```

小样覆盖:斜面(wedge 的斜坡面)、带 UV 的镜像件(`panel_right`)、带父节点的非均匀缩放件(`roof_cap`)、无法线源(`crate` 补平面法线)、跨源材质名冲突(`paint` → `panel__paint` / `wedge__paint`)。生成的小样与烘焙结果已提交在 `sample/` 下,可直接打开审看。

## 测试

```sh
python3 -m unittest discover -s tests -v
```

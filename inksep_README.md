# inksep —— 检修草图红蓝笔迹分离

从**同一张** RGB PNG 里, 依据用户圈选的纸色 / 红墨 / 蓝墨参考框, 产出
两路独立的可见笔迹遮罩。蓝笔记原始尺寸、红笔改尺寸的图纸可以一次扫描、
分别交版。交叉笔画在两路上同时保留; 反光过曝、压成黑块、与两种参考色
都不吻合的像素单独进存疑图, **绝不会被强行分给某一种墨**。

## 安装

仅依赖 numpy 与 Pillow, 建议用虚拟环境:

```sh
python3 -m venv .venv
.venv/bin/pip install -r inksep_requirements.txt
```

## 命令

### 1. 生成可复现样张 (含全部特征与已知坐标)

```sh
.venv/bin/python -m inksep sample --out-dir demo_out
```

产出 `sample.png` (纸暗角 + 红蓝交叉笔画 + 灰黑擦痕 + 反光白斑) 与
`sample_boxes.json` (参考框 + 全部特征的给定坐标, 供核验)。

### 2. 分离

参考框可写在 JSON 里 (`paper_boxes` / `red_box` / `blue_box`,
坐标为半开区间 `x0,y0,x1,y1`):

```sh
.venv/bin/python -m inksep separate demo_out/sample.png \
    --boxes-json demo_out/sample_boxes.json --out-dir demo_out/sep
```

也可直接在命令行给框 (纸框可重复):

```sh
.venv/bin/python -m inksep separate scan.png --out-dir out \
    --paper-box 40,30,100,70 --paper-box 250,30,310,70 \
    --red-box 150,224,200,236 --blue-box 314,110,326,160
```

可调门槛 (调后 `report.txt` / `report.json` 的统计与图中像素严格一致):

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--mask-threshold` | 0.20 | 强度 ≥ 该值才算可见笔迹 |
| `--residual-threshold` | 0.12 | 解混残差存疑阈值, 越大越宽松 |
| `--black-max-reflectance` | 0.08 | 三通道反射率都低于它判黑块 |
| `--overexposed-below-absorb` | 0.06 | 平均反射率距满反射 1.0 的上限 |
| `--paper-cv-warn` | 0.18 | 纸框变异系数警告门槛 |
| `--ink-cosine-warn` | 0.85 | 红蓝墨吸收向量夹角余弦警告门槛 |

### 3. 查询任意像素

```sh
.venv/bin/python -m inksep inspect demo_out/sample.png \
    --red-strength demo_out/sep/red_strength.png \
    --blue-strength demo_out/sep/blue_strength.png \
    --suspect demo_out/sep/suspect.png \
    --points 320,230 150,410
```

输出每个像素的原始 RGB、两路强度、存疑标志与原因。

## 输出文件 (全部与原图同尺寸、同坐标)

| 文件 | 内容 |
| --- | --- |
| `red_strength.png` / `blue_strength.png` | 两路连续强度图 (0-255 灰度) |
| `red_mask.png` / `blue_mask.png` | 可见笔迹二值遮罩 (存疑像素已剔除) |
| `both.png` | 两路都很强的交叉像素 |
| `suspect.png` | 存疑位掩码: `1` 过曝 / `2` 黑块 / `4` 残差异常 (可叠加) |
| `labels.png` | 五分类彩图: 纸 / 仅红 / 仅蓝 / 交叉 / 存疑 |
| `proof.png` | 双色叠加静态校样 |
| `proof.html` | **自包含**交互校样, 鼠标悬停查任意像素 (离线可用) |
| `report.json` / `report.txt` | 参考框统计、质量提示、门槛与逐类像素统计 |

## 方法

1. **纸色场**: 对纸框像素按通道做二次曲面 IRLS 稳健拟合, 推断每个像素的
   局部纸色, 校正暗角 / 偏色; 曲面超出合理反射率区间时钳制并报告钳制比例。
2. **墨色参考**: 墨框内取吸收度最高的 1/4 像素, 相对局部纸色归一化,
   得到红 / 蓝单位吸收向量; 两向量夹角过大或解混矩阵条件数过高时给提示。
3. **解混**: 在 Beer–Lambert 对数吸收空间解两变量非负最小二乘 (向量化
   四分支 NNLS)。两路浓度独立, 同一像素可以同时有红蓝两笔。
4. **强度标定**: 尺度只在有沉积的像素上取 98% 分位, 避免全图纸面零浓度
   把正常微串扰放大成假强度。
5. **存疑优先**: 过曝 / 黑块 / 残差三类存疑像素优先标记, 不参与任何单色
   分类; 五类 (纸/红/蓝/交叉/存疑) 互斥且穷尽全图像素。

## 测试

```sh
.venv/bin/python -m unittest discover -s tests -v
```

测试用固定种子样张端到端核验: 交叉给定坐标两路强度同时保留、单墨点
单侧响应、擦痕与反光进存疑且不出现在任何单色标签里、调门槛后报告统计
与图像素逐字相等、HTML 校样打包数据与磁盘图一致, 另含合成黑块路径与
参考框质量警告的单元测试。

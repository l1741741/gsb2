# gsb2

gsb2 任务工作仓库。

## `lutproof/` —— 品牌片 3D LUT 本地校样工具（Python，零第三方依赖）

针对“同一套颜色查找表用在静帧和透明产品图上，暗部与浅色边对不上”的问题，
提供可核对的本地校样流程：导入常见文本 `.cube` 三维 LUT（颜色格 +
`DOMAIN_MIN/MAX` 输入范围），读取 8/16 位 RGB/RGBA PNG，按格坐标三线性
插值（格点/格边/最外层一致、越界可选处理并计数），支持两张表顺序串接、
float64 精度直到末端才量化，产出原图/结果同坐标比较图与指定像素的
原值→格位置→输出值读数；自带恒等表、偏色表、可重建边界色卡与 70 项自检。

```sh
# 生成自带 LUT / 边界色卡 / 样图
python3 -m lutproof.cli assets assets

# 透明产品图 + 暖调表，出同坐标比较图并核对三个像素
python3 -m lutproof.cli compare assets/samples/product-transparent-16.png \
  --lut assets/luts/warm-tint-17.cube \
  --at 128,140 --at 97,140 --at 128,214 \
  --sheet examples/compare/product-warm.png \
  -o examples/out/product-warm-tint-16.png \
  --report examples/product-warm.json

# 一键验证（25 个单元测试 + 70 项数值/透明度自检 + 重建资产）
./scripts/verify.sh
```

完整中文手册（颜色空间约定、命令参考、采样/越界语义、串接对照方法、
资产与证据）见 **[`lutproof/README.md`](lutproof/README.md)**；
已生成的示例小样见 [`examples/README.md`](examples/README.md)。

`renderer/` 是仓库中另一个独立的 Canvas 2D 场景基线（Node 测试，与本工具
无依赖关系）。

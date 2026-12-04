# gsb2 任务工作仓库

本仓库包含两个相互独立的交付：

## 1. `filmcorrect/` —— 黑白底片灯箱翻拍的离线校正工具（任务 47937）

用暗场 + 亮场校准图扣除灯箱/相机的不均匀（左上偏亮、右下发灰），
支持 8/16 位灰度 PNG、多校准组清单、多帧稳健合成（单张尘点不留印）、
问题像素标注与保留/邻域补齐、整组统一黑白点反相、原位深输出、
防覆盖与完整运行清单。

```sh
# 安装依赖（仓库自带 .venv 时可直接用）
.venv/bin/python -m pip install -r requirements.txt

# 生成并核对带梯度/尘点/坏点/暗角/缺边的小例子（含对比图与定量检查）
.venv/bin/python examples/make_demo.py

# 跑自己的数据（CSV 清单；详见 filmcorrect/README.md）
.venv/bin/python -m filmcorrect --manifest manifest.csv -o out/ --invert --preview

# 测试
.venv/bin/python -m pytest tests/ -q
```

完整说明见 [`filmcorrect/README.md`](filmcorrect/README.md)。

## 2. `renderer/` —— 独立 Canvas 2D 场景基线（既有基线，与校正工具无关）

零依赖 JavaScript Canvas 2D 场景图渲染器，测试与演示见
[`renderer/README.md`](renderer/README.md)：

```sh
cd renderer && npm test && npm run demo
```

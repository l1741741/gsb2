# gsb2 任务仓库

本仓库当前任务交付：**胶片扫描织物划痕的本地 Python 补图命令 `fabric_repair`**。

修图同事画好待补遮罩后，可用它批量生成候选图返看：支持 RGB PNG + 同尺寸二值
遮罩 + 可选同图纹理参考框；自动识别同图内两块不同调子的织物纹理与笔直分区线，
让跨明暗边界的细划痕补完后边线接上、织纹朝向与尺度与邻域一致；遮罩触边、
多连通域、素材不足均有明确处理（不足位置输出单独未补遮罩）；遮罩外像素逐像素
保持原样，并产出同坐标局部对照图与参考范围/未补面积报告。

## 一键复现（推荐）

```sh
cd <repo>
./run_demo.sh
```

脚本会：生成带 35° 斜向织纹与 x=384 笔直分区线的源图、掩去 5 道细条的受损图
和二值遮罩（`fixtures/fabric/`），再依次跑无参考框 4 候选补图
（`demo_output/fabric/result_auto*.png`）、双参考框补图（`result_ref.png`）、
批量清单（`demo_output/batch/`）、素材不足用例（`demo_output/scarce/`），
最后用 `tools/verify_demo.py` 对照未受损参考核对并运行全部单元测试。

最近一次完整运行：核对 **17/17 通过**，自动模式遮罩内对真值 PSNR 38.52 dB、
MAE 2.33、织纹方向误差 0.27°、跨线剖面相关 1.000；9 个测试全部通过。
明细见 `demo_output/verification.json`。

## 直接使用命令

```sh
# 依赖：Python 3.10+，pip install -r requirements.txt（仓库 .venv 已装好时用 ./scripts/fabric-repair）
python -m fabric_repair.cli repair \
  --image photo.png --mask scratch_mask.png \
  [--ref x,y,w,h（可重复）] \
  --out out/result.png --candidates 4 \
  [--truth reference.png]
python -m fabric_repair.cli batch --jobs jobs.json --outdir out/batch
```

完整参数、输出文件与算法说明见 [`fabric_repair/README.md`](fabric_repair/README.md)；
样例生成器见 [`tools/make_fixture.py`](tools/make_fixture.py)，核对脚本见
[`tools/verify_demo.py`](tools/verify_demo.py)，测试见 [`tests/`](tests/)。

## 目录

- `fabric_repair/`：补图包（IO、场景分析、exemplar 引擎、报告/对照图、CLI）
- `tools/make_fixture.py`：可复现的织物源图/受损图/遮罩/参考框生成器
- `tools/verify_demo.py`：边线连续性、方向、尺度、遮罩外像素等核对
- `tests/`：单元与 CLI 冒烟测试
- `examples/batch_jobs.json`：批量任务清单示例
- `scripts/fabric-repair`：自动选用 `.venv` 的命令封装
- `run_demo.sh`：端到端演示与验证入口
- `fixtures/`：生成的演示输入（源图/受损图/遮罩/稀缺用例）
- `demo_output/`：演示产物（结果、对照图、报告、核对 JSON、未补遮罩）
- `renderer/`：仓库原有的独立 Canvas 2D 场景基线（与本任务无关，保持原样）

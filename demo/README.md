# demo/ —— 合成验证数据与产物

本目录由 `../scripts/run_demo.py`（或 `../scripts/run_demo.sh`）自动生成，
**不是手工素材**；删除后重新运行一键脚本即可完整重建。

- `images/`：4 张合成博物馆照片（NumPy + Pillow 绘制，确定性随机种子）
  - `photo_ref.png`：参考校准照。24 色块中 P16/P19 为过曝裁切块，
    P07 带局部镜面反光；P05/P10/P17 为不参与拟合的保留块。
  - `photo_exposure.png`：曝光 ×0.66 的批次照片，色卡移位并缩小
    （坐标见 `charts/chart_exposure.json`）。
  - `photo_highlight.png`：同机位批次，P08 带新的局部反光，花瓶有釉面高光。
  - `photo_alpha.png`：720×540 RGBA 透明底抠图，用于验证 Alpha 逐字节保留。
- `charts/`：与每张照片坐标一一对应的色块表（JSON/CSV）；
  `batch_dir/` 是"目录模式"批量用的同名匹配表（`<图片名>.json`）。
- `output/`：各步骤的校正参数、报告与图件（已在根 `.gitignore` 中忽略，
  可随时删除）。关键入口：
  - `output/ref_cal/calibration.json`：参考照拟合出的可复用参数；
  - `output/ref_cal/patch_report.csv`：每块残差；
  - `output/ref_cal/compare.png`、`chart_overlay.png`、`patch_contact.png`、
    `residual_bars.png`、`gamut.png`：交付图件；
  - `output/batch_exposure/batch_summary.csv`：曝光变化下的误差漂移；
  - `output/batch_exposure_norm/`：灰块曝光对齐后的结果与超范围图；
  - `output/batch_dir_mixed/batch_summary.csv`：目录模式多照片汇总；
  - `output/too_few/calibration_failed.json`：样本不足停止的示例。

运行 `../scripts/run_demo.py` 会重新生成数据、通过 CLI 跑完全流程并执行
63 项断言；全部通过时末尾打印 `DEMO_VERIFY_OK`。

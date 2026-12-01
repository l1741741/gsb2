# 样例产物（记录性快照）

这里是 `bash tools/demo.sh` 在本机（macOS Darwin 25 + Python 3.14 + ffmpeg 9.0.2）
一次完整运行的部分产物，方便不跑脚本也能看到输出形态。它们是**记录性快照**，
里面的绝对路径与 UTC 时间戳属于生成机器；重新运行 demo 会在 `work/demo/`
（git 忽略）下生成全新的一套。

| 文件 | 说明 |
|---|---|
| `cfr_contact_sheet_p1.png` | `examples/plan_demo.json` 跑 CFR 帧编号测试片的第 1 页接触表（格子 #001–#012）：原生分辨率画面、逐格映射标注、重复帧琥珀边框 |
| `cfr_contact_sheet_p3_missing.png` | 第 3 页（#025–#029）：倒越首帧 / 正越片尾的红色 `NO FRAME` 占位与片尾最后一帧 F00149 |
| `cfr_duplicates_sheet.png` | 同一源帧多次出现的汇总图（F00015/F00027/F00039/F00051/F00069/F00075 及各自全部格子位置） |
| `cfr_report.md` | 中文报告全文：边界映射表、重复位置、片尾事件、时间断点、退化曲线 |
| `cfr_mapping.csv` | 29 个格子的全字段映射明细（UTF-8 BOM，Excel 可开） |
| `cfr_glyph_verify_report.md` | H.264 CFR 片的烧录帧号 OCR + 条码校验：26 个有效格 52 项检查全部 PASS |
| `vfr_contact_sheet_p1.png` | `examples/plan_vfr.json` 跑 30/15/10fps 变帧率无损片的第 1 页 |
| `vfr_exact_verify_report.md` | VFR 抽出帧与渲染母版逐像素比对：24 项全部 PASS |
| `frame_numbered_source_sample.mp4` | 生成器产出的帧编号测试源片样例（CFR 30fps，150 帧，画面烧录帧号与条码） |
| `mapping_check_sample.mp4` | `check-video` 产出的 29 格映射核对视频（每格 1 秒，带映射标注带） |

复现：

```sh
bash tools/demo.sh
# 产物在 work/demo/{fixture,cfr_out,vfr_out}/
```

测试片视频（`numbered_cfr.mp4`、`numbered_vfr.mkv`）、全部单帧与完整
`mapping.json` 不入库（体积与可复现性考虑），由 `contact_sheet fixture`
和 `generate` 随时重建。

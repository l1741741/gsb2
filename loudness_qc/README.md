# loudness_qc — 离线响度验收与调整工具

面向公共展厅循环播放场景的离线工具：按片段清单做响度验收、切点突变检测，
并在**不改变片长、不做动态压缩**的前提下给出可试听的静态增益结果，
对调整后的实际输出再次测量，与首轮报告并列。

## 设计要点

- **零第三方 Python 依赖**：仅使用 Python 3 标准库 + 本机 ffmpeg/ffprobe。
  沙箱/离线环境装不了 numpy 也能跑；BS.1770-4 的 K 加权、双门限积分响度、
  LRA、4 倍过采样真峰值均在 `loudnessqc/dsp.py` 内独立实现。
- **ffmpeg 只负责 I/O**：解码统一重采样到 48 kHz f32le，编码时视频流直接
  copy、音频替换为 24-bit PCM；同时用 ffmpeg `ebur128=peak=true` 做交叉
  验证，参考值写入报告（与自有实现的偏差通常 ≤ 0.2 LU）。
- **静态增益，不碰时长**：只对样本乘一个常数增益，不重采样、不拉伸、不压限。
  每次输出后强制校验声道数与持续时间。
- **不达标不标成功**：峰值预算不足时决策标为 `peak-limited`，报告明确写出
  距目标还差多少 LU；无法测量的片段不生成调整结果，整体结论判失败。

## 目录结构

```
loudness_qc/
├── loudnessqc/
│   ├── dsp.py        # BS.1770-4 K 加权/双门限响度/LRA/真峰值/事件检测
│   ├── mediaio.py    # ffprobe 探测、f32le 解码、WAV/MOV 写回、ffmpeg 参考
│   ├── analyzer.py   # 素材分类、单片段测量、切点分析、增益决策
│   ├── fixtures.py   # 可重复生成的阶跃/尖峰/静音/偏置/常规合成素材
│   ├── pipeline.py   # 清单读取与完整验收流水线
│   ├── report.py     # 首轮/复测并列的 Markdown 渲染
│   └── cli.py        # 命令行入口
├── tests/test_pipeline.py   # 14 个 unittest 用例（离线可跑）
└── demo/
    ├── manifest.example.json
    └── output/               # 运行 demo 后生成：素材、试听输出、报告
```

## 用法

需要本机存在 `ffmpeg` 与 `ffprobe`（PATH 中可找到即可）。

```bash
# 一键演示：生成合成素材 → 首轮测量 → 增益调整 → 二次实测 → 报告
python3 -m loudnessqc demo --workdir demo/output

# 只生成合成测试素材（加 --no-video 可只出 WAV，速度更快）
python3 -m loudnessqc generate-fixtures --outdir ./fixtures

# 测量单个媒体文件（JSON 输出）
python3 -m loudnessqc measure some_clip.mov

# 按清单跑完整验收
python3 -m loudnessqc run --manifest manifest.json --outdir ./adjusted
```

退出码：`0` 全部达标；`2` 完成测量但存在未达标项/切点预警；`1` 用法或
媒体文件错误。

## 清单格式

```json
{
  "max_true_peak_dbfs": -2.0,
  "base_dir": "./fixtures",
  "clips": [
    {"id": "hall-intro", "file": "intro.mov", "target_lufs": -23.0},
    {"id": "hall-main",  "file": "main.mp4", "target_lufs": -23.0}
  ]
}
```

- `max_true_peak_dbfs`：所有片段共同的真峰值上限。
- 每个 clip 给片段级积分响度目标 `target_lufs`；`base_dir` 缺省取清单所在目录。
- 播放顺序即 `clips` 数组顺序，切点时间按该顺序累加到循环时间线。

## 素材分类

| 状态 | 判定 | 处理 |
|---|---|---|
| `normal` 正常可测 | 有效时长 ≥ 0.4s 且存在高于 -70 dBFS 的能量 | 完整测量并可调整 |
| `silent` 无声素材 | 全部声道 RMS 低于 -70 dBFS（BS.1770 绝对门限之下） | 不施加增益，单独标注 |
| `unmeasurable` 无法测量 | 短于 0.4s 最小测量窗，或探测/解码失败 | 不自动调整，整体不判成功 |

## 报告读什么

1. **并列测量表**：每片左栏首轮（原片）、右栏二次实测（调整输出），
   含积分响度 I、LRA、最大瞬态响度、样本/真峰值、逐声道峰值与 RMS。
2. **片内短时突变**：在 400ms 瞬态响度序列上区分
   - `spike` 尖峰：相对局部中位数基线突增 ≥ 8 LU 且两个窗内回落；
   - `step` 阶跃：两侧各 5 个窗均值差 ≥ 6 LU 且新水平持续。
   事件时间是瞬态窗结束时间（秒），可直接对照带时间码的演示画面定位原视频。
3. **切点分析**：前片尾窗 → 后片头窗的响度跳变（±5 LU 预警），
   并给逐声道真峰值对比，暴露“一侧先削波”；切点时间同时给循环时间线绝对位置。
4. **增益决策与差距**：`meets-target` / `peak-limited` / `no-change` /
   `blocked`；峰值受限时写出“达到目标还需多少 dB”，复测不达标时逐条列差距。

## 测量口径与已知边界

- 瞬态块 400ms、短时块 3s、步进 100ms；积分响度走 BS.1770-4 双门限
  （-70 LUFS 绝对门限 + -10 LU 相对门限），LRA 走 EBU Tech 3342（-20 LU 门限）。
- 真峰值为 4 倍过采样估计（Kaiser-β9.2、48 抽头原型的多相低通），
  与 ffmpeg 参考值在合成信号上偏差 ≤ 0.3 dB；它是估计值，不等同于
  认证仪表的合规测量。
- 纯标准库实现以透明度和可离线运行为优先，长素材处理速度慢于原生实现
  （演示 5 个共 26s 的片段约需 1–2 分钟）。
- 仅支持静态增益；需要限幅/压缩才能达标时，工具只报告差距，不偷偷压限。

## 测试

```bash
python3 -m unittest discover -s tests -v
```

覆盖：DSP 理论值与 ffmpeg 参考一致性、静音/无法测量分类、阶跃与尖峰
检出（含时间定位与误报抑制）、单声道偏置逐声道峰值、浮点 WAV 往返保样、
峰值受限不标成功、端到端流水线（时长/声道保持、并列复测、切点时间线）、
严格 JSON 序列化。

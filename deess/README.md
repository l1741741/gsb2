# deess —— 离线压齿音工具（Python 标准库）

针对“录音里几处齿声刺耳，但整轨削高频会把正常元音也弄闷”的问题：
**只在检测到的短促齿声区间、只对配置的高频带做有包络的衰减**，并用相邻频带的
相对变化把“短促齿声”与“始终存在的高频底声 / 宽带瞬态”区分开。全程离线、
纯 Python 标准库（无需 numpy/scipy，`python3` 直接运行），自带可重建合成录音、
逐项核对命令和一个 Canvas 圈选试听页。

- 输入：**单声道、16-bit PCM WAV**（其他格式会明确报错）
- 输出：全长处理 WAV、全长差值 WAV、选段“原声/处理后/差值”三元组、
  `report.json` / `report.md`、`audition.html` 圈选试听页
- 验证：`python3 -m unittest`（12 项）+ `demo.sh` 端到端 + `deess verify` 对照
  合成 ground truth 逐项核对

---

## 1. 最快上手

```sh
# 一键：生成合成录音 → 检测 → 处理 → 导出选段 → 核对 → 封顶告警演示
./demo.sh

# 或只跑测试
python3 -m unittest discover -s tests -v
```

演示产物在 `deess_demo/`（已被 `.gitignore` 忽略，可随时删除重建）：

```
deess_demo/
├── synth_basic/  synthetic_basic.wav + ground_truth.json
├── synth_merge/  synthetic_merge.wav + ground_truth.json
├── basic/        真实处理结果（报告/试听页/选段）
├── merge/        近距候选合并演示
└── cap/          --max-reduction-db 3 的封顶告警演示
```

打开 `deess_demo/basic/audition.html`：在波形上拖拽圈选任意一段，可分别试听
**原声 / 处理后 / 差值（被压掉的成分）**；页面下方还有三组选段短样的播放器。
若浏览器对 `file://` 下的脚本/音频有限制，在该目录执行
`python3 -m http.server 8000` 后访问 `http://localhost:8000/audition.html`。
（本沙箱禁止 `open` 启动浏览器，请在你自己的终端里打开。）

---

## 2. 对真实录音的推荐工作流

```sh
# 1) 先只检测，看候选与拒绝理由（不写音频）
python3 -m deess analyze 录音.wav --outdir work/analysis

# 2) 用默认参数处理，并圈定你关心的几段导出三元组试听
python3 -m deess process 录音.wav --outdir work/out \
  --clip 0:12.5-0:13.2      # 注意：--clip 用秒，形如 12.5-13.2
```

`--clip` 可重复，三种写法：

- `--clip 1.55-2.15`：秒区间（也接受 `1.55:2.15`）
- `--clip cand:C01`：某个报告候选的边界（自动加 `--clip-pad-ms` 余量）
- `--clip cand:auto`：所有候选；**完全不给 `--clip` 时，默认每个候选导出一组**

然后：

1. 打开 `work/out/audition.html` 圈段试听，或直接听
   `clips/K02_orig.wav / K02_processed.wav / K02_diff.wav`；
2. 看 `report.md`：候选边界、峰评分、强度、计划/实际衰减、
   **实测高频变化**与**实测低频变化**、封顶告警、每条未处理理由；
3. 若齿声漏检：调小 `--sensitivity`（如 4.0）或放宽 `--loc-min`；
   若误压正常元音：调大 `--sensitivity`、收窄 `--sib-lo/--sib-hi`、
   减小 `--reduction-db`；
4. 若报告出现 `max_reduction_reached` 告警，说明某段按灵敏度本应衰减更多、
   已被 `--max-reduction-db` 钳住——先试听该段，再决定调大上限或降低灵敏度。

所有参数也可以写进自己的调参脚本，直接 `from deess.config import Config`
+ `deess.process.run_pipeline` 调用。

---

## 3. 命令与参数

四个子命令：

| 命令 | 作用 |
|---|---|
| `python3 -m deess synth` | 生成确定性合成短录音 + `ground_truth.json` |
| `python3 -m deess analyze INPUT` | 只做检测，打印候选/拒绝/持续底声；`--outdir` 额外写 `analysis.json` 帧数据 |
| `python3 -m deess process INPUT --outdir DIR` | 检测 + 处理 + 全部导出 |
| `python3 -m deess verify --outdir DIR [--ground-truth GT] [--require-cap]` | 核对报告、导出音频与 GT |

`process` / `analyze` 共用以下可配参数（括号内为默认值）：

**频带（Hz）**

| 参数 | 默认 | 含义 |
|---|---|---|
| `--sib-lo` / `--sib-hi` | 5200 / 9000 | 压齿音目标带（也是处理带） |
| `--low-lo` / `--low-hi` | 120 / 1800 | 低频有声监控带（用于证明低音被保留） |
| `--adj-low-ratio` | 0.46 | 下相邻带 = `[sib_lo×0.46, sib_lo]` ≈ 2392–5200 |
| `--adj-high-ratio` | 1.5 | 上相邻带 = `[sib_hi, sib_hi×1.5]`，再受 `--adj-high-max`(14000) 与奈奎斯特约束 |

**检测灵敏度 / 判别**

| 参数 | 默认 | 含义 |
|---|---|---|
| `--sensitivity` | 5.0 dB | 新增能量在目标带相对两相邻带均值的**集中比**阈值；越小越灵敏 |
| `--min-excursion` | 4.0 dB | 目标带相对慢基线的最小升高 |
| `--event-gate` | 6.0 dB | 事件盘点门限：目标带升高超过它才形成事件段 |
| `--loc-min` | 3.0 dB | 峰点目标带绝对电平相对最强相邻带的最小优势 |
| `--frame-ms` / `--fft-size` / `--hop-ms` | 20 / 1024 / 5 | STFT 窗（自动取不小于窗长的 2 的幂）、FFT 长度、帧移 |
| `--smooth-frames` | 3 | dB 包络居中平滑帧数 |
| `--baseline-ms` | 600 | 慢基线滚动中位窗长；持续底声进入基线 |
| `--persist-bridge-ms` | 300 | 持续底声被事件打断时，小于该间隙则桥接成同一区域 |

**时长 / 合并 / 包络 / 安全**

| 参数 | 默认 | 含义 |
|---|---|---|
| `--min-candidate-ms` / `--max-candidate-ms` | 25 / 400 | 候选时长范围，越界分别记 `too_short` / `too_long` |
| `--merge-gap-ms` | 80 | 两个合格候选样本间隔 ≤ 该值则合并（`merged_from` 保留原始事件 id） |
| `--attack-ms` / `--release-ms` | 8 / 70 | 余弦启动 / 释放时间；段太短时按比例压缩 |
| `--reduction-db` | 6.0 | 强候选峰点名义衰减量 |
| `--max-reduction-db` | 12.0 | **最大允许衰减硬上限**；计划值超过它即钳制并产生 `max_reduction_reached` 告警 |
| `--strong-margin-db` | 4 | 评分超过阈值多少 dB 视为强候选（拿满 `--reduction-db`） |
| `--min-strength` | 0.35 | 刚过阈值候选的最小衰减比例 |
| `--clip-pad-ms` | 120 | 自动选段在候选两侧追加的余量 |

---

## 4. 工作原理

### 4.1 检测：相邻频带的相对变化

1. 对信号做 Hann 窗 STFT（纯 Python 基-2 FFT），在四个频带内积分得到
   每帧平均频点功率 → dB 包络，再做 3 帧居中平滑。
2. 每条带取 `baseline-ms` 居中滚动中位数作为**慢基线**。一段始终存在的
   高频底声会进入基线，其相对升高量很小，因此不会成为候选；检测器另外把
   “目标带电平持续偏高且稳定”的长区域报为 `persistent_bed`（被事件打断时
   按 `persist-bridge-ms` 桥接）。
3. 事件盘点：目标带相对慢基线升高 ≥ `event-gate` 的连续帧形成事件段。
4. 对每段计算**新增能量集中比**：把 dB 包络换回线性功率并减去慢基线功率，
   `score = 10·log10(超额目标带功率 / mean(超额下相邻, 超额上相邻))`。
   - 集中在目标带的短齿声：score 高（合成样例 ≈ 9 dB）；
   - 短宽带脉冲让相邻带同步抬升：score ≈ 3 dB 且峰点定位优势小 →
     判 `broadband_co_rise`，写入未处理理由；
   - 持续底声：超额≈0，由慢基线/持续区域逻辑吸收。
5. 逐段分类为候选或带理由拒绝（`duration_too_short` / `duration_too_long` /
   `contrast_below_threshold` / `broadband_co_rise` / `persistent_bed`），
   所有盘点到的事件都进报告，而不是只输出“处理了什么”。
6. 合格候选按 `merge-gap-ms` 合并很近的两段；合并候选的 `merged_from`
   保留每个原始事件 id。

> 为什么用“线性超额功率集中比”而不是直接比 dB 升高：某相邻带自身基线很
> 安静时，滤波器/窗的少量过渡泄漏也会造成很大的 dB 升高；减去慢基线功率后
> 的集中比对这种基线差异更稳健。

### 4.2 处理：只减目标带，低频不动

- 用 4 阶 Butterworth 边沿 biquad（Q 对 1.3066/0.5412）+ 前后向零相位
  滤波，取出目标带分量 `B`（与原信号样本对齐、通带平坦）。
- 每个合并候选生成余弦形状的衰减曲线 `red_db[k]`（启动 0→峰深、保持、
  释放峰深→0，端点为 0；多个候选区间互不重叠）。
- 峰深由评分强度映射：刚过阈值给 `min_strength × reduction_db`，
  达到 `sensitivity + strong_margin` 拿满 `reduction_db`；再被
  `max_reduction_db` 钳制，触发封顶告警。
- 逐样本：`g[k] = 10^(-red_db[k]/20)`，
  `diff[k] = (1 - g[k]) · B[k]`（**被压掉的成分**），
  `y[k] = x[k] - diff[k]`。
- `red` 全 0 时 `y` 与输入逐样本相等；处理只改动 `B` 所在频带附近，
  同窗口的 175 Hz 之类低频有声部分不在 `B` 中，实测低频变化 ≈ 0 dB。

### 4.3 报告里的“到底减了多少”

每个候选给出三个独立度量：

- `applied_peak_reduction_db`：包络峰点计划/实际钳制后的衰减；
- `measured_high_change_db`：目标带分量 `B` 与 `g·B` 在候选区间的
  RMS 能量比（含包络加权，处理器账，合成样例约 −4.4 dB）；
- `measured_high_audio_change_db`：对最终导出音频再做 STFT 目标带
  功率比（独立交叉验证，合成样例约 −3.1 dB，方向一致）；
- `measured_low_change_db`：成品音频低频监控带 RMS 对比；窗口内没有
  低频能量（RMS < 0.01）时标记 `low_band_active=false` 并记 0，
  避免对近零基线做无意义的相对比值。

### 4.4 选段三元组与试听页

- `--clip` 的每一段都按**同一个** `[start_sample, end_sample)` 从
  全长 `x / y / diff` 裁切，写成 `clips/K0n_orig.wav`、
  `K0n_processed.wav`、`K0n_diff.wav`（同采样率、同长度）。
- `audition.html` + `audition-data.js` 由 Python 生成：三条 Canvas
  波形泳道（原声/处理后/差值，峰值桶由 Python 预算）、候选/拒绝/底声
  区间着色、拖拽圈选与选区三轨回放、全长播放器和选段表格。

---

## 5. 可重建合成录音与核对

`python3 -m deess synth --profile basic` 生成 6 秒 / 44.1 kHz 确定性录音
（固定种子，重复运行逐样本一致；`ground_truth.json` 记录全部参数）：

1. **持续高频背景**：全程带限噪声 6.2–10.8 kHz，RMS ≈ −37 dBFS；
2. **一次短宽带脉冲**：1.700–1.760 s，160 Hz–13 kHz 噪声 burst，
   RMS ≈ −15 dBFS —— 相邻频带一起升高，应被拒绝为 `broadband_co_rise`；
3. **一次短高频叠低音**：175 Hz、0.30 s 低音（3.800–4.100 s，幅度 0.22）
   上叠 5.6–8.6 kHz、90 ms 高频 burst（3.860–3.950 s，RMS ≈ −16 dBFS）
   —— 应产生且仅产生 1 个候选，中心偏差 < 90 ms，高频实测压低、
   低频变化 ≈ 0。

`--profile merge` 额外提供 2.000 s / 2.100 s 两个相距 55 ms 的近距高频斑
（应合并为 1 个含 `merged_count=2` 的候选）和 3.550 s 远处孤立斑
（独立候选），并在近距对下垫 175 Hz 低音。

核对命令检查：WAV 格式/长度、三元组等长与
`diff ≈ orig − processed`（int16 量化容差 3 LSB）、候选与 GT 区间的
中心偏差/重叠率/合并数、高低频实测阈值、GT 组件对应的未处理理由、
以及 `--require-cap` 下的封顶告警。`demo.sh` 末尾会运行全部核对。

---

## 6. 代码结构

```
deess/
├── __init__.py / __main__.py   # python3 -m deess 入口
├── cli.py                      # synth / analyze / process / verify 与全部参数
├── config.py                   # Config：频带、灵敏度、时长、包络、安全上限
├── wavio.py                    # 单声道 16-bit PCM WAV 读写（wave/struct/array）
├── dsp.py                      # RBJ biquad、Butterworth 节、零相位滤波、
│                               # 移动 RMS/dB、滚动中位数、纯 Python FFT/STFT、峰值桶
├── synth.py                    # 确定性合成录音 + ground_truth
├── detect.py                   # STFT 频带包络、慢基线、集中比评分、分类、合并、底声区域
├── process.py                   # 强度映射/封顶告警、余弦包络、目标带提取与减去、测量、选段解析
├── report.py                   # WAV/三元组/report.json/report.md/audition.html 导出
└── verify.py                   # 报告 × ground truth × 导出音频逐项核对
tests/test_deess.py             # 12 项 unittest
demo.sh                         # 一键端到端演示
```

## 7. 局限与说明

- 定位是**离线批处理工具**（当前为单声道 16-bit PCM；需要其他格式请先用
  ffmpeg 转码，例如 `ffmpeg -i in.m4a -ac 1 -ar 44100 -sample_fmt s16 in.wav`）。
- 检测默认参数按 44.1/48 kHz 语音齿声（约 5–9 kHz）与本仓库合成样例标定；
  不同麦克风/采样率/语言请用 `analyze` 的帧数据和试听页迭代 `--sensitivity`
  与频带。工具不做音高/语音识别，也不做实时处理。
- 纯 Python FFT/滤波在数分钟音频上仍是秒级~十几秒级，适合离线；
  若以后需要更快可在 `dsp.py` 后接 numpy/scipy 实现，接口不变。
- 写出的 WAV 为确定性 int16 量化（无抖动），信号在合成/导出前有削波保护；
  差分三元组与 `orig−processed` 的差异仅来自各自的 int16 量化。

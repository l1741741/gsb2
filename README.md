# snaremark —— 离线近距离军鼓标点与分段交接工具

录鼓时单独录了一轨近距离军鼓。正式录音里想把鼓手自己的轻击（ghost）也标出来，
但旁边稍响的踩镲常常被误统计成新的军鼓点。`snaremark` 用 **起音检测 + 参考音色匹配
（含明确的“不该报”负参考）** 给出采样号级别的候选与分值，导出可重新合用的短 WAV，
并提供阈值前后对照、削波/参考相似人工回听标签、任意查询窗的全片时间定位与边界校验。

纯离线、纯 Python（仅依赖 numpy；WAV 读写用标准库 `wave`）。

---

## 1. 快速开始

```sh
# 1) 准备环境（二选一）
python3 -m pip install -r requirements.txt
# 或使用 uv（仓库已带 .venv 时脚本会自动使用）
uv venv .venv && uv pip install -r requirements.txt

# 2) 一键生成三种节奏小样并跑完整对照（推荐先看这个）
./scripts/run_demo.sh demo_work
#   等价于: python -m snaremark demo --workdir demo_work
#   产物:
#     demo_work/samples/          三种 WAV + 正/负参考 + 真值 CSV
#     demo_work/runs/<小样>/      每轨的 CSV / clips/ / manifest / report.html
#     demo_work/compare.html     三轨 Canvas 时间线对照（阈值滑块 + 查询窗 + 回听）
#     demo_work/demo_summary.json

# 3) 跑测试
./verify.sh
#   等价于: .venv/bin/python -m unittest discover -s tests -v
```

也可以只生成样例：

```sh
python -m snaremark gen-samples --out samples
```

生成的三种小样（均为 16-bit 单声道 PCM，含真值 `<stem>.truth.csv`）：

| 小样 | 采样率 | 节奏考点 |
|---|---|---|
| `takeA_ghost_44k.wav` | 44.1 kHz | 规整强军鼓 + 9 个鼓手轻击 + 中等踩镲网格 |
| `takeB_closepair_48k.wav` | 48 kHz | 4 组相隔 80–115 ms 的**强弱两击**（前击尾音未散）+ 切分镲 |
| `takeC_loudhat_44k.wav` | 44.1 kHz | **踩镲整体比军鼓响**，含 3 枚接近/硬削波的强镲（负参考压制场景） |

` samples/refs/` 下有每种采样率的 3 枚正军鼓参考（不同力度/微调）和 1 枚踩镲负参考，
`SAMPLE_MANIFEST.json` 记录每轨建议参数与真值路径。

> 用浏览器直接打开 `demo_work/compare.html` 即可看三轨对照；若浏览器对 `file://`
> 下的音频有限制，可在仓库根目录运行 `python3 -m http.server 8000` 后访问
> `http://localhost:8000/demo_work/compare.html`。

## 2. 对真实录音使用

```sh
python -m snaremark detect \
  --wav /path/to/close_snare_48k.wav \
  --ref refs/snare_hit_1.wav --ref refs/snare_hit_2.wav --ref refs/snare_hit_3.wav \
  --neg-ref refs/hihat_should_not_mark.wav \
  --out out/session01 \
  --start 12.0 --end 86.5 \
  --min-gap 0.05 \
  --threshold 0.55 \
  --lead 0.06 --tail 0.35 \
  --compare-thresholds 0.45,0.62
```

输入约定（题面要求）：

- 主文件：**44.1 kHz 或 48 kHz、16-bit、单声道、未压缩 PCM WAV**；不符合会直接报错。
- 参考：几枚从**同次录音**选出的军鼓短片段（`--ref` 可重复）；可用 `--neg-ref`
  给出一枚明确“不该报”的片段（如踩镲），可重复多枚。参考采样率与主文件不同时会
  线性重采样到主速率并在 manifest 中标注。
- `--start/--end` 为秒（全片坐标），`--start-sample/--end-sample` 为采样号（优先）；
  不给则分析全片。工作区间只限制检测范围，所有输出坐标仍是**源文件绝对采样号**。
- `--min-gap`：最短击打间隔（秒）。按融合分贪心 NMS：间距小于该值的候选只保留最强者；
  **间距大于该值的两次击打，即使前一次尾音还在也会分别报出**。

录音师调参的推荐闭环：

1. 先 `gen-samples` / 用自己的参考跑一次默认参数，打开 `report.html` 听候选音频；
2. 用 `--compare-thresholds 低,高` 生成 `threshold_compare.csv`，看抬阈值过滤了哪些候选；
3. 阈值/间隔/前导尾长可直接改 CLI 参数重跑（DSP 特征不变时整轨只需秒级）；
   也可用 `python -m snaremark init-params --out params.json` 导出全部参数，
   改好后用 `--params params.json` 传入（CLI 显式参数覆盖 JSON）。

### 其他子命令

```sh
# 任意查询窗 -> 全片时间定位（秒窗 或 采样号窗），并校验 CSV/manifest 与短 WAV 边界
python -m snaremark query --manifest out/session01/manifest.json --window 1.10:1.45
python -m snaremark query --manifest out/session01/manifest.json --samples 52920:69600 --all

# 用真值 CSV 评估召回/误报/镲泄漏（样例生成器自带 truth）
python -m snaremark evaluate --hits out/session01/hits.csv \
  --truth samples/takeB_closepair_48k.truth.csv --tol-ms 40
```

## 3. 输出物（`--out` 目录）

| 文件 | 内容 |
|---|---|
| `candidates.csv` | **全部候选**：采样号起点、时间、本地峰值样本/幅度/dBFS、起音强度、正/负参考匹配分与命中参考名、融合分、来源通道、决策、标签 |
| `hits.csv` | 通过阈值与最小间隔决策的打点（交接用），含导出片段边界、实际前导/尾长、边界缩短标志、重叠对象与重叠区间 |
| `threshold_compare.csv` | 两个阈值下每个候选是否通过、抬阈值时被过滤的标记（`filtered_when_raising`） |
| `clips/Hxxxx_<起点8位采样号>.wav` | 每个打点导出的 16-bit 单声道同采样率短 WAV，可直接重新合用（如再当参考/导入 DAW） |
| `manifest.json` | 源文件信息与 PCM 哈希、全部生效参数、参考清单（含哈希/重采样/起音）、参考健康检查、计数摘要、每个 clip 的绝对边界、重叠对、输出路径 |
| `report.html` | 自包含 Canvas 2D 报告：波形、片段范围、候选标记、阈值滑块、查询窗定位、候选表与 `<audio>` 回听 |

CSV 均为 `utf-8-sig`（Excel 直接打开不乱码）。核心列：

- 坐标一律是**源文件绝对采样号**：`onset_sample`、`peak_sample`、
  `clip_start_sample`、`clip_end_sample`；`onset_time_s` 等为换算秒。
- `match_score` 是阈值判定用的融合分（0–1）；`ref_score/neg_score` 是与正/负参考
  攻击段谱签名的余弦相似度，`onset_strength` 是起音证据归一化值——
  **“参考音色线索”和“新起音”是两条独立证据**，在 CSV/HTML 中分开呈现。
- 决策：`accepted` / `filtered_threshold` / `suppressed_gap`
  （`suppressed_by` 指向胜出候选 cid）。
- 标签：
  - `review_clip`：导出范围（与 clip 实际边界一致）内含硬削波或峰值 ≥ 约 -0.2 dBFS
    （`NEAR_CLIP_INT=32000`）的样本；
  - `review_timbre`：候选的最佳正参考与最佳负参考分差小于 `ambiguity_margin`，
    音色归属模糊；
  - `review_refs_similar`：整组正/负参考过于相像（最大签名余弦 ≥ `ref_cross_warn`），
    工具无法区分“该报/不该报”，所有候选都带此标签供人工回听；
  - `refs_pos_near_duplicate`（manifest/HTML 信息项）：几枚正参考彼此几乎相同，属正常同源。
  标签**不会自动删除候选**，接受项仍导出 WAV。

### 片段边界与重叠

- 片段范围 = `[onset - lead*sr, onset + tail*sr]`，遇到源文件 0/末尾自动收缩，
  `shortened_at_start/end=1` 并在 CSV 给出实际 `lead_actual_s/tail_actual_s`。
- 两个打点的导出范围相交时，**各自的 WAV 仍分别保留**，并在 `hits.csv` 的
  `overlap_with` / `overlap_detail` 与 `manifest.json.overlaps` 中注明对方 hit、
  重叠的绝对采样区间与重叠样本数（B 轨四组近距对均产生此标注）。

## 4. 查询窗与边界对齐

`query` 子命令读取 `manifest.json`，把 `--window 起:止`（秒）或 `--samples 起:止`
（采样号）统一换算为全片绝对坐标，筛出窗内打点，并逐个打开 `clips/*.wav` 校验：

- WAV 采样率/声道/位深与源一致；
- WAV 帧数恰好等于 `clip_end_sample - clip_start_sample`；
- 边界不越源文件范围。

`demo` 对三轨都会执行一次查询并把结果写入各 run 的 `query_result.csv`；
实测三轨 `短音频边界对齐校验: N/N 一致`。`report.html` 的查询窗输入框做同样的
全片定位与表格联动，图上蓝框即查询区间。

## 5. 检测算法概要（便于调参/二次开发）

1. **WAV/特征**：`wave`+numpy 读取 16-bit PCM；1024 点 Hann STFT、hop 256；
   24 个对数等比分频带；同时计算宽带与 1.5–12 kHz 高频频谱通量，以及样本级
   RMS 上升曲线（用于把帧峰细化到采样号）。
2. **起音候选（新攻击证据）**：在高频通量上做局部极大 + 绝对下限（`flux_floor_ratio`，
   相对 p99 尺度）+ 相对 120 ms 局部均值的突出度（`flux_prom_ratio`）挑选，
   再按 `pick_gap_s` 贪心 NMS；帧峰以“起音近窗中心”约定粗定位，用起音曲线在
   ±(n_fft/2+hop) 内细化到样本。衰减尾音上的随机小峰因此不会大量成候选，
   而尾音上的新攻击（含近距弱击）仍有独立峰。
3. **音色匹配（参考证据）**：参考起音自动检测；取起音后 4 帧（约 23 ms）的
   “频带内逐 bin 平均对数谱包络”作为攻击段签名（宽度归一化，避免高频带 bin 多
   主导相似度）；候选处允许 ±2 帧对齐微调，取余弦。分别对所有正参考、负参考
   求最佳分。多枚正参考取最强命中并记录次佳。
4. **融合打分**：`match = clip(w_onset*onset_strength + w_ref*ref_score
   - w_neg*neg_score + bias, 0, 1)`（默认 0.20/0.85/0.65）。负参考权重让
   “像踩镲”的响镲即使起音更强也落到阈值以下。
5. **决策**：`match ≥ threshold` 的候选按分值降序做最小间隔 NMS
   （时间差 < `min_gap` 只保留强者），其余记 `filtered_threshold` /
   `suppressed_gap`；接受项按时间分配 `H0001…`。
6. **交接产物**：导出片段、重叠图、CSV/JSON/HTML 如上。

关键参数都在 `DetectParams`（`snaremark/detect.py`），可经 `--params` JSON 覆盖；
CLI 暴露最常用的阈值、间隔、前导/尾长、工作区间与三个融合权重。

## 6. 实测对照结果（本机随仓库 `.venv` 复现）

`./scripts/run_demo.sh` 最新一次结果（真值容差 40 ms 评估）：

| 小样 | 候选 | 接受 | 阈值过滤 | 间隔抑制 | 军鼓召回 | 额外打点 | 镲泄漏 | 片段重叠对 | 边界对齐 |
|---|---|---|---|---|---|---|---|---|---|
| A ghost（44.1k） | 36 | 18 | 9 | 9 | **18/18 = 100%**（含 9 弱击） | 0 | 0 | 0 | ✅ |
| B close-pair（48k） | 29 | 14 | 15 | 0 | **13/13 = 100%**（4 组近距强弱对全中，起点误差多在 ±4 ms） | 1（尾音伴峰） | 0（16 镲全拒） | 5 | ✅ |
| C loud-hat（44.1k） | 67 | 12 | 50 | 5 | **12/12 = 100%** | 0 | 0（59 镲全拒） | 0 | ✅ |

C 轨 3 枚强镲候选带 `review_clip` 标签保留在 `candidates.csv` 供回听；
把阈值从 0.45 抬到 0.62 时 C 有 27 个候选被过滤（见 `threshold_compare.csv`）。
这些数字由 `tests/test_snaremark.py` 中的端到端断言守护。

## 7. 目录结构

```
snaremark/
  __main__.py   python -m snaremark 入口（含 numpy 缺失提示）
  cli.py        argparse 子命令: gen-samples / detect / query / evaluate / demo / init-params
  wavfile.py    16-bit 单声道 PCM WAV 读写、格式校验、削波统计、线性重采样
  synthesize.py  三种节奏小样 + 正/负参考 + 真值的确定性合成器
  features.py   STFT、频带包络、宽带/高频通量、起音曲线、突出度峰值、签名/补丁
  matcher.py    参考加载、攻击签名、参考健康检查、候选打分
  detect.py     DetectParams、候选、融合打分、阈值/最小间隔 NMS、复核标签
  segments.py  短 WAV 导出、边界收缩、重叠标注
  report.py     CSV、阈值对照、manifest 数据、自包含 Canvas HTML
  query.py      查询窗定位与片段边界对齐校验
  evaluate.py   真值召回/误报/镲泄漏评估
  demo.py       一键三轨对照编排
tests/test_snaremark.py  14 个单元/端到端测试
scripts/run_demo.sh      一键 demo
verify.sh                运行测试
requirements.txt
renderer/                仓库原有的无关 Canvas 2D 场景基线（本工具不依赖它）
```

## 8. 说明与边界

- 工具面向**离线**文件处理，不做实时音频；所有时间坐标基于源 WAV 采样率。
- 检测参数与权重在合成小样上调过且默认值可用于同类近距军鼓；对真实录音，
  请用自己从同次录音选出的参考并按第 2 节闭环调参，`review_*` 标签就是为
  “机器不确定、交给录音师耳朵”准备的。
- 不依赖 scipy/pandas；HTML 报告为原生 Canvas + 内嵌 JSON，无外部资源。

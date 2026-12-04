# duckmix 小样与验证

这里的 WAV 全部由 `scripts/make_samples.py` 用 Python 标准库**确定性合成**，
不依赖任何外部音频素材；`scripts/verify_samples.py` 会重新生成小样、跑五个
用例并逐项断言。

## 一键生成 + 验证

```sh
python3 scripts/make_samples.py     # 只生成 samples/*.wav
python3 scripts/verify_samples.py   # 生成 + 跑全部用例 + 断言（退出码 0 = 全部通过）
```

单元/集成测试（`tests/`，同样只用标准库）：

```sh
python3 -m unittest discover -s tests -v
```

## 小样清单（44.1 kHz / 16-bit PCM）

| 文件 | 内容 | 验证点 |
|---|---|---|
| `ambient.wav` | 立体声环境床（棕噪声 + 55/110Hz 嗡声）+ 两个提示音：3.00–3.80s（1320Hz）、4.70–5.10s（1568Hz），全长 6.50s | 底声基准；免压低区间围绕提示音标注 |
| `dialogue_neg.wav` | 0–0.25s 响亮 880Hz 标记音；0.90–2.30s 主语段 | `--dialogue-offset -0.9`：标记音映射到输出 [-0.9,-0.65] 被裁掉，主语段落到输出 [0,1.4] |
| `dialogue_pause.wav` | 语段 0.60–1.80s，中间 1.80–1.92s 停顿 0.12s，续段 1.92–3.40s | 停顿短于 `--hold 0.4`：触发区间不分裂，停顿期间增益保持在 D≈0.251 |
| `dialogue_resume.wav` | 第一段 0.80–2.00s；间隔 2.00–2.75s；第二段 2.75–4.60s | 间隔超过保持（0.3s）→ 两个触发段；第二段在 0.8s 回升途中进入，下降段从当时实际增益（≈0.75）起步，接点无跳变 |
| `dialogue_cross.wav` | 连续语段 0.80–5.40s，跨过两个提示音 | 免压低标注 4 段（含 1 对重叠、1 对相邻）合并为 [2.95,3.90] 与 [4.65,5.15]；区间内增益恒 1，结束后平滑重新压低 |
| `dialogue_hot.wav` | 0.50–2.50s 满幅 110.25Hz 测试音（峰值精确 ±1） | 混音超限计数 >0，输出饱和到 ±32767/±32768，无 int16 回绕 |

## 用例产物

`verify_samples.py` 把每个用例输出到 `samples/out/<case>/`，每个目录包含：

- `<case>_ambient.wav`：**仅底声试听**（应用同一条压低增益后的底声）；
- `<case>_mix.wav`：对白 + 底声成品；
- `report.json`：完整摘要（输入信息、参数、合并后的免压低区间、触发区间、
  增益事件、削波统计、产物路径）；
- `triggers.csv`：实际触发的对白区间（输出坐标）；
- `gain_events.csv`：底声音量变化段（类型、起止时间、起止增益）；
- `summary.txt`：命令行摘要；
- `review.html`：**试听 + 核对页面**（内联波形/增益图与两张表，无外部依赖）。

在 macOS 上用浏览器打开核对页（沙箱环境里 `open` 可能被拦截，可在你自己的终端执行）：

```sh
open samples/out/protected_cross/review.html
```

页面里可以分别播放混音与仅底声，点击/拖动 Canvas 时间轴跳转；绿色带是免压低
区间，橙色虚线框是对白触发区间，红线是底声增益曲线。`samples/out/verify_result.json`
保存每个断言的通过情况。

## 手动复现某个用例（CLI）

```sh
python3 -m duckmix \
  --dialogue samples/dialogue_cross.wav \
  --ambient samples/ambient.wav \
  --outdir samples/out/manual_cross \
  --dialogue-offset 0 \
  --enter-db -24 --exit-db -36 \
  --enter-confirm 0.10 --hold 0.40 \
  --duck-db -12 --duck-time 0.20 --release-time 0.50 \
  --protect 2.95:3.40 --protect 3.35:3.90 \
  --protect 4.65:4.85 --protect 4.85:5.15 \
  --mode both
```

其余四个用例的参数见 `scripts/verify_samples.py` 顶部的 `CASES`。

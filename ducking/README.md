# 旁白闪避（Offline Ducking）

本地离线、无第三方依赖、无网络的旁白闪避工具。给一段旁白 WAV、一段底乐 WAV，以及剪辑师
自己标好的旁白区间，输出一版混音和一版只处理过的底乐。**不做语音识别**——区间是人给的，
工具只负责按区间把底乐压下去并恢复。

## 快速开始

```sh
cd ducking
npm test                      # 61 个用例：单元 + 合成素材端到端 + demo 运行时
npm run fixtures              # 重新生成 fixtures/audio 下的合成 WAV
npm run demo                  # 起静态服务，浏览试听页
```

渲染示例素材（区间重叠的那一组）：

```sh
node cli/duck.js render \
  --narration fixtures/audio/overlap-narration.wav \
  --bed fixtures/audio/overlap-bed.wav \
  --intervals fixtures/audio/overlap-intervals.txt \
  --out out/overlap --base-name overlap \
  --depth=-16 --attack 0.03 --hold 0.25 --release 0.45
```

只试听某一小段（起点在区间中间也没问题）：

```sh
node cli/duck.js preview \
  --narration fixtures/audio/overlap-narration.wav \
  --bed fixtures/audio/overlap-bed.wav \
  --intervals fixtures/audio/overlap-intervals.txt \
  --start 1.8 --end 2.8 --out out/preview.wav \
  --depth=-16 --attack 0.03 --hold 0.25 --release 0.45
```

命令一览：`render` 导出、`preview` 试听切片、`fixtures` 生成合成素材、`plot` 用报告 JSON
重画增益图。`duck --help` 有完整参数说明。

## 输入与对齐规则

这几条是交付契约，报告和侧车 JSON 里也会逐条写出来。

- **采样率**：两轨必须相同。不同则直接报错，绝不隐式重采样——重采样会让两轨的时间轴错开，
  「按秒定位」就不成立了。错误信息会同时给出两边的采样率。
- **长度**：两轨都从各自的 `t=0` 开始，导出时间轴取**较长者**。不裁剪、不平移，所以导出里的
  第 N 秒就是两个源文件的第 N 秒。较短的一轨用**静音补零**到导出长度，它结束之后的音频是真
  静音，不是从别处复制来的。每个文件补了多少帧写在 `*.timeline.json` 的
  `sources.<track>.paddedFrames` 里。
- **声道**：导出宽度取 `max(旁白声道, 底乐声道)`。
  - 单声道 → N：把样本复制到每个声道；
  - N → 单声道：取各声道**均值**（不是求和，避免直接削波）；
  - N → M：复制公共声道，多出来的源声道平均进最后一个导出声道，多出来的导出声道按源声道循环填充。
  混音和单独底乐用**同一个宽度**，所以底乐文件可以直接替换任何 N 声道时间线里的底乐。
- **区间**：半开区间 `[start, end)`，单位秒。文本输入每行一条，支持 `start end`、`start, end`、
  `start-end`、制表符分隔，数字可带 `ms` 后缀，也可以 `--interval-unit ms` 让裸数字按毫秒解析。
  也接受 JSON：`[[1,2],...]`、`[{"start":1,"end":2},...]`、`{"ranges":[...]}` / `{"regions":[...]}`。

## 闪避参数与「不压两遍」

- `--depth` 下压深度（dB，≤ 0）；`0` 等于完全不压。
- `--attack` 攻击时间：从区间起点线性下压到目标深度的秒数。
- `--hold` 保持时间：旁白结束后继续压住的秒数；它同时是**短句桥接阈值**。
- `--release` 恢复时间：保持结束后线性回到 0 dB 的秒数。
- `--bed-gain` / `--mix-gain` 给底乐或旁白整体加 dB（纠结相位前先调增益用）。

相邻区间在生成包络**之前**先做两次合并，报告里分别计数：

1. 重叠或相接的区间合并成一个（`mergedByOverlap`）；
2. 间隔 `<= hold` 的区间也合并（`mergedWithHoldBridge`）——短句之间的换气停顿因此不会先
   恢复到 0 dB 再压一次。

所以每个合并后的区间在包络上只有**一次**攻击、一次保持、一次释放。报告里的 `segments`
可以数出 `attack` 的数量来核对；重叠区间的实测增益也和别处一样是满深度，不会叠成两倍下压。

停顿**长于** `hold` 时会被当作独立的句子，包络先释放到 0 dB 再重新下压，这是有意的行为；
如果听起来像「压了两遍」，把 `hold` 调大（或把两句的区间在输入里合并）即可桥接。

**攻击长于区间+保持时**（很短的音节配很长的 attack），攻击和释放直接相接，包络不会冲过
请求深度，最深处就是 `--depth`。

## 导出内容

`render --out DIR` 会写：

| 文件 | 内容 |
| --- | --- |
| `<base>-mix.wav` | 旁白 + 闪避后的底乐 |
| `<base>-bed-ducked.wav` | 只含处理过的底乐，时间轴与混音逐帧一致 |
| `<base>-mix.timeline.json` | 混音时间轴：采样率、声道布局、帧数、区间绝对秒与帧号、每轨补零数 |
| `<base>-bed-ducked.timeline.json` | 底乐时间轴（结构相同，`kind` 不同） |
| `<base>-gain.svg` / `<base>-gain.csv` | 增益时间图（标出攻击/保持/释放）与逐列数据 |
| `<base>-report.json` | 峰值、合并统计、分段表、警告、逐轨源信息 |

两份 WAV 的 `frames`、`sampleRate`、`channels` 完全相同，`timeline.json` 的
`timebase.formula` 写明 `frame / sampleRate = exportSecond`，把任意样本映射回整段秒。

## 试听与增益时间图

`preview --start S --end E` 产生一个 `<out>.wav` 和 `<out>.timeline.json`：

- 它是**从整段已渲染结果切下来的窗口**，不是从窗口起点重新渲染的片段；因此窗口内听到的增益
  就是整段导出在该处的增益，起点落在区间中间也不会变。`--source mix`（默认）听混音，
  `--source bed` 只听处理过的底乐，方便单独判断「到底压了多少」。
- 侧车 JSON 的 `offset.startFrame` / `offset.startSeconds` 给出窗口在整段导出里的绝对位置，
  `mapping.formula` 写着 `previewSecond + offset.startSeconds = exportSecond`；
  `startGain.exportDb` 与 `startGain.previewFirstSampleDb` 并排给出，另附 `startGain.match`
  表示两者一致（`exportDb` 由区间解析求出，`previewFirstSampleDb` 读切片后的帧网格）。
- 同时写一份 `<out>.gain.svg`：横轴始终是**整段导出**秒，高亮框标出试听窗口；窗口内第 t 秒
  对应整段第 `offset.startSeconds + t` 秒。
  `<out>.gain.csv` 同时给出 `previewSecond` 和 `exportSecond` 两列。

## 超过可表示范围时

混音和单独底乐**各自**检查峰值。任何 `|sample| > 1.0`（0 dBFS）都会在 `report.json` 的
`warnings` 里生成一条 `OVER_RANGE`，包含峰值 dBFS、首次越界的秒数与帧号、以及是 `mix` 还是
`bed`。整数格式的 WAV 在满刻度处削波，报告里的 `clipping` 会给出被削的样本数；浮点格式
（`--encoding float --bit-depth 32`）保留原值但仍会报警。`--depth`、`--bed-gain`、`--mix-gain`
后面可以直接跟负数（如 `--depth -16`）。

区间超出导出时间轴时也会有警告而非静默丢弃：整段或起点在导出结束后的区间报
`INTERVAL_BEYOND_TIMELINE`，起点为负的报 `INTERVAL_BEFORE_START`（后者会被夹到 0 s 处理）。

## 合成素材与验证

`fixtures/audio/` 由 `fixtures/synthesize.js` 生成：底乐是带 1.5 s 慢幅度脉动的 220 Hz 音，
旁白是只在区间内发声的 1 kHz 门控音。三种场景故意在**长度和声道**上都不相等：

| 场景 | 旁白 | 底乐 | 验证点 |
| --- | --- | --- | --- |
| `overlap` | 8.0 s / 1 ch / 3 段（两段重叠） | 6.5 s / 2 ch | 重叠只压一次；旁白更长 |
| `phrases` | 8.0 s / 1 ch / 两段间隔 0.12 s | 8.5 s / 2 ch | 短停顿被 hold 桥接；底乐更长 |
| `tail` | 5.0 s / 1 ch | 8.0 s / 2 ch | 片尾释放完整，余下底乐回到 0 dB |

`tools/measure.js` 直接把处理后的底乐与源底乐按窗口做 RMS 比值，打印实际增益：

```sh
node tools/measure.js out
```

典型输出（默认参数 `-16 dB / attack 0.03 / hold 0.25 / release 0.45`）：

```
overlap
  1.70..1.90 s   -16.00 dB   inside merged overlap, full depth
  3.25..3.60 s    -4.91 dB   release ramp, between depth and 0
  4.20..4.50 s     0.00 dB   after release, 0 dB
phrases
  1.44..1.50 s   -16.00 dB   pause between phrases stays ducked (bridged)
tail
  7.00..7.90 s     0.00 dB   bed-only tail, 0 dB
```

`npm test` 会实际调用 CLI 渲染这些素材，用同样的 RMS 比值核验：重叠段只有一个攻击、实测
−16 dB；短停顿保持 −16 dB 且没有第二个攻击；片尾恢复到 0 dB；试听文件放到 `offset.startFrame`
处与整段导出逐样本一致；越界会在报告和 stderr 里分别出现。

## 浏览器试听

`npm run demo` 后打开 `http://localhost:4175/demo/`。切场景、拖下压/攻击/保持/恢复和试听窗口，
点「试听这一段」或「从区间中间起播」，从整段任意位置试听混音或只处理过的底乐。面板并排显示
「试听第几秒」与「整段导出第几秒」，画布用高亮框标出窗口在整段增益曲线里的位置。

## 代码结构

```
ducking/
  cli/duck.js            命令行：render / preview / fixtures / plot
  src/wav-format.js      WAV 读写（PCM 8/16/24/32、float 32/64、EXTENSIBLE），浏览器可用
  src/wav.js             Node 文件读写包装
  src/intervals.js       区间校验、排序、重叠合并、短句桥接与合并统计
  src/intervals-input.js 文本 / JSON / 毫秒区间解析
  src/envelope.js        增益包络、分段、切片、绘图列
  src/render.js          混音、补零对齐、升降混、越界检测、试听切片
  src/export.js          写混音/底乐 WAV、时间轴侧车、报告（仅 Node）
  src/plot.js            增益 SVG 与终端文本图
  fixtures/synthesize.js 合成素材生成器
  tools/measure.js       处理前后 RMS 比值测量
  demo/                  浏览器试听页（复用 src/render.js）
  test/                  node --test 用例
```

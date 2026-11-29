# 旁白闪避（Offline Ducking）

本地离线、无第三方依赖的旁白闪避工具：给定同步的旁白 WAV、底乐 WAV 和旁白区间，输出
一版混音和一版单独处理过的底乐。不做语音识别，区间由剪辑者提供。

## 快速开始

```sh
cd ducking
npm test                      # 49 个用例，含合成素材的端到端校验
npm run fixtures              # 重新生成 fixtures/audio 里的合成 WAV
npm run demo                  # 在 4175 端口起静态服务
```

生成素材后渲染一遍示例：

```sh
node cli/duck.js render \
  --narration fixtures/audio/overlap-narration.wav \
  --bed fixtures/audio/overlap-bed.wav \
  --intervals fixtures/audio/overlap-intervals.txt \
  --out out/overlap --base-name overlap \
  --depth=-16 --attack 0.03 --hold 0.25 --release 0.45
```

只在某小段试听（区间中间起播也可以）：

```sh
node cli/duck.js preview \
  --narration fixtures/audio/overlap-narration.wav \
  --bed fixtures/audio/overlap-bed.wav \
  --intervals fixtures/audio/overlap-intervals.txt \
  --start 2.4 --end 3.6 --out out/preview.wav
```

## 输入与对齐规则

- 两轨必须同一采样率；不同则直接报错，不做隐式重采样，否则时间轴不再可定位。
- 导出时间轴从两轨各自的 `t=0` 对齐，长度取两者较长者。短的一轨用静音补齐，
  长出一截的部分原样保留，因此导出里的第 N 秒就是源文件第 N 秒。
- 声道可以不等。单声道会复制到导出宽度，多声道降为单声道时取各声道均值（不是求和，
  避免削波）。导出的混音与底乐使用同一宽度。
- 旁白区间是半开区间 `[start, end)`，单位为秒，也可用 `ms` 后缀或 `--interval-unit ms`。
  输入支持 JSON 数组、`{start,end}` 对象、`{"ranges":[...]}`，以及纯文本的
  `start end` / `start, end` / `start-end` 每行一条。

## 闪避参数

- `--depth` 下压深度（dB，负数），`0` 等于不压。
- `--attack` 攻击时间：从区间起点线性下压到目标深度所需秒数。
- `--hold` 保持时间：旁白结束后继续压住的秒数；它同时是短语桥接阈值。
- `--release` 恢复时间：从保持结束线性回到 0 dB 所需秒数。
- `--bed-gain` / `--mix-gain` 给底乐或旁白整体加 dB。

相邻区间先做合并，再生成包络：

1. 重叠或相接的区间合并成一个；
2. 间隔 `<= hold` 的区间也合并，短句之间的停顿因此不会先恢复再下压，避免压两遍。

所以包络对每个合并后的区间只有一次攻击、一次保持、一次释放。

## 输出

`render` 会在 `--out` 目录写：

| 文件 | 内容 |
| --- | --- |
| `<base>-mix.wav` | 旁白 + 闪避后的底乐 |
| `<base>-bed-ducked.wav` | 只含处理过的底乐，时间轴与混音完全一致 |
| `<base>-mix.timeline.json` | 混音的时间轴、声道布局、每个区间的绝对秒与帧号 |
| `<base>-bed-ducked.timeline.json` | 底乐的时间轴（区间处为静音，但位置相同） |
| `<base>-gain.svg` / `<base>-gain.csv` | 增益时间图与逐列数据 |
| `<base>-report.json` | 峰值、合并统计、警告、分段表 |

`preview` 会产生 `<out>.wav` 和一个 `<out>.timeline.json`：

- 它是从**整段已渲染时间轴**切下来的窗口，不是从 `t=0` 重新渲染的片段；
- sidecar 里 `offset.startFrame` / `offset.startSeconds` 给出窗口在导出里的绝对位置，
  `mapping.formula` 写明 `previewSecond + offsetStartSeconds = exportSecond`；
- `startGain.exportDb` 与 `startGain.previewFirstSampleDb` 对比，证明中途起播的增益与整段一致。

超过可表示范围时（峰值 > 0 dBFS），`report.json` 的 `warnings` 会出现 `OVER_RANGE`，
混音（`output: "mix"`）和单独底乐（`output: "bed"`）分别检查、分别报告，包含首次越界的秒数；
整数格式的 WAV 在 0 dBFS 处削波，浮点格式保留原值。`--depth`、`--bed-gain`、`--mix-gain`
后可直接跟负数（如 `--depth -16`），不必写成 `--depth=-16`。

## 合成素材与验证

`fixtures/audio/` 由 `fixtures/synthesize.js` 生成，底乐是带慢速幅度脉动的 220 Hz 音，
旁白是只在区间内发声的 1 kHz 门控音：

| 场景 | 旁白 | 底乐 | 验证点 |
| --- | --- | --- | --- |
| `overlap` | 8.0 s，1 声道，3 段（两段重叠） | 6.5 s，2 声道 | 重叠只压一次；两轨长度、声道都不等 |
| `phrases` | 8.0 s，1 声道，两段间隔 0.12 s | 8.5 s，2 声道 | 短停顿被 hold 桥接，不压两遍 |
| `tail` | 5.0 s，1 声道 | 8.0 s，2 声道 | 片尾释放完整，余下底乐回到 0 dB |

`npm test` 会实际调用 CLI 渲染这些素材，用 processed/source 的 RMS 比值在固定窗口上核验
-16 dB 的实测下压、释放是否完成、片尾是否回到 0 dB，以及重叠区间的 attack 段是否只有一个。

## 浏览器试听

`npm run demo` 后打开 `http://localhost:4175/demo/`。页面里拖动下压/攻击/保持/恢复和试听窗口，
可以从区间中间起播；面板并排显示「试听第几秒」和「整段导出第几秒」，画布上高亮框标出窗口在
整段增益曲线里的位置。

## 代码结构

```
ducking/
  cli/duck.js          命令行入口：render / preview / fixtures
  src/wav-format.js    WAV 读写（PCM 8/16/24/32、float 32/64、EXTENSIBLE）
  src/wav.js           Node 文件读写包装
  src/intervals.js     区间校验、排序、合并与短语桥接
  src/intervals-input.js 区间文本/JSON 解析
  src/envelope.js      增益包络、分段、切片、绘图列
  src/render.js        混音、补零对齐、升/降混、越界检测、试听切片
  src/export.js        写混音/底乐 WAV、时间轴 sidecar、报告
  src/plot.js          增益 SVG 与终端文本图
  fixtures/synthesize.js 合成素材生成器
  demo/                浏览器试听页（复用 src/render.js）
  test/                node --test 用例
```

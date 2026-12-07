# audio_check：分轨重混与母带抵消离线校验

纯 Python 标准库实现（无需 numpy/第三方依赖），用于交付前核对：按交接表把
分轨重混成立体声，与母带逐采样抵消，输出差值 WAV、窗口报告与带证据的
故障诊断。

## 命令

```bash
# 生成一组合成分轨与四个母带版本（exact / offset / invert / gap）
python3 verify_audio.py make-fixtures /path/to/fixtures

# 执行校验
python3 verify_audio.py check MASTER.wav MANIFEST.csv -o out_dir
```

处理来源不可信的 WAV 时建议用隔离模式：`python3 -I verify_audio.py ...`。
退出码：`0` 正常且无可疑窗口；`2` 输入或交接表错误；`3` 校验完成但存在
可疑区段（CI 可据此拦截）。

## 交接表格式（UTF-8 CSV，首行表头）

```csv
stem,path,gain_l,gain_r,offset,invert_l,invert_r
music,stems/music.wav,1.0,0.9,0,0,0
voice,stems/voice_mono.wav,dB:-6.02,dB:-6.02,-4800,1,0
```

| 列 | 含义 |
|---|---|
| `stem` | 分轨名，报告/诊断中的候选轨标识，表内唯一 |
| `path` | WAV 路径，相对交接表目录解析 |
| `gain_l`/`gain_r` | 送到母带左/右声道的增益；纯数字为线性倍率，`-6dB`、`dB:-6` 为分贝 |
| `offset` | 整数采样偏移，从母带起点计时；正=晚到，负=提前（头部落出母带） |
| `invert_l`/`invert_r` | 声道反相开关，`1/0`、`true/false`、`yes/no` |

母带必须是立体声；分轨支持单/双声道，单声道同时送左右。全部文件必须同
采样率，支持 8/16/24/32 bit PCM 与 32 bit IEEE float（含 WAVE_FORMAT_EXTENSIBLE）。

## 输出物（`-o` 目录）

* `remix_float.wav`：重混音，32 bit float，**不做整数限幅**，超过 1.0 的
  越界混音原样保留。
* `diff_float.wav`：逐采样差值 `mix - master`，同为 32 bit float。差值在
  浮点动态范围内直接相减，绝不为塞进整数声压而先各自限幅。
* `windows.csv`：逐窗口（默认 100 ms）完整数据，含母带/残差 RMS、峰值、
  母带有声标记、相对比例与可疑标记，可独立复算。
* `report.txt`：人读报告，含全局电平、越界丢弃的头尾采样数与峰值、
  可疑窗口与区段诊断。

母带静音的窗口只显示绝对差，相对比例列留空（`n/a`），不给出零分母的
误导性百分比。

## 诊断口径（只在证据充分时下结论）

* **缺段/少片尾（gap）**：分轨放置区间内出现数字零段且残差能量集中在该段；
  或母带侧残差热点相对区段外基线突增 ≥3 倍、且残差与该轨正向贡献
  Pearson ≥0.9、能量解释率 ≥80%。命中后该声道跳过反相/错位判定，
  避免同向残差被误判反相。
* **反相（invert）**：残差与某轨（或整条重混）的**正向**贡献高相关
  （Pearson ≥0.9）且能解释 ≥50% 残差能量；数字零段不参与统计。
* **错位（offset）**：逐分轨有界整数滞后搜索（默认 ±50 ms），最佳滞后处
  Pearson 绝对值 ≥0.9、解释率 ≥60%，且单位采样残差比零滞后下降 ≥20%。
  长区段切成分段投票，同滞后分段 ≥2 才称“固定错位”，否则只称局部错位。
* 证据不足的区段只报告差异（`unexplained`），工具不替编辑修改交接表。

所有门限均可通过 CLI 参数调整（`--silence-db`、`--abs-peak`、`--rel-db`、
`--max-lag-ms`、`--r-thresh` 等）。

## 合成夹具

`make-fixtures` 生成 48 kHz / 8 s 的三条分轨（两条立体声、一条带负偏移且
超长的单声道）与四个母带：

* `exact`：按表重混可准确抵消，残差停在 16 bit 量化地板（峰值约 2⁻¹⁵）。
* `offset`：母带里 music 整体固定错位 240 采样（5 ms）。
* `invert`：母带里 music 左右声道极性取反。
* `gap`：母带里 music 中段缺 0.4 s（分轨保留该段）。

信号为确定性 LCG + 固定频率谐波 + 周期窄脉冲，无外部随机源；脉冲只放在
被动手脚的 music 上，为滞后搜索提供唯一、尖锐的时间标记。

## 测试

```bash
python3 -I -m unittest discover -s tests
```

端到端测试从写出的 WAV/CSV **独立复算**差值与窗口统计（不调用被测统计
函数自证），并断言四个母带版本的诊断结论、证据数值与退出码。

## 模块划分

| 文件 | 职责 |
|---|---|
| `wavio.py` | PCM/float WAV 手工 RIFF 解析与 float/PCM 写出 |
| `manifest.py` | 交接表 CSV 解析与校验（线性/dB 增益、偏移、反相） |
| `mix.py` | 分轨放置、越界丢弃统计、float64 重混与逐采样差值 |
| `diagnose.py` | 窗口统计、可疑区段合并、缺段/反相/错位证据化诊断 |
| `report.py` | 文本报告与窗口 CSV |
| `synth.py` | 确定性合成夹具 |
| `cli.py` / `../verify_audio.py` | 命令行入口 |

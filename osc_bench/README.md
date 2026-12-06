# osc_bench — 振荡器混叠离线试听台

给小型合成器挑振荡器用的离线对比工具：把**同一段音高变化**分别用
普通波形（naive）和限制高频分量的较少混叠波形（BLEP）各生成一遍
单声道 PCM16 WAV，并给出可核对的带内频谱、预期谐波/折叠位置、
绝对采样位置 × 频率刻度的频谱图与报告。

- 纯 Python 标准库实现（FFT、WAV、PNG/SVG 均无第三方依赖），Python 3.10+
- 支持锯齿波 / 可变脉宽方波；采样率 44100 或 48000 Hz
- 控制参数以**绝对采样时刻**的控制点给出，段类型支持恒定（hold）与线性变化（linear）
- 相位由绝对采样序列积分决定：整段、中间段、任意分块写出三者逐样本一致

## 一键运行

```sh
cd osc_bench
bash run.sh          # 同步 inputs/ -> 跑 30 项测试 -> 生成 outputs/ -> 段导出核对
```

只生成、不跑测试：

```sh
python3 -m oscbench.cli list                 # 查看三枚内置输入
python3 -m oscbench.cli write-inputs         # 重新写出 inputs/*.json
python3 -m oscbench.cli generate --all       # 生成三枚预设到 outputs/
python3 -m oscbench.cli generate --preset fixed-high --chunk 2048
python3 -m oscbench.cli generate --input inputs/02_up_sweep_boundary.json
python3 -m oscbench.cli segment --preset sweep-boundary --start 48000 --length 24000
```

试听：直接用浏览器打开 `outputs/index.html`（每枚预设的 `report.html`
内嵌播放器与频谱图）；或 `python3 -m http.server 8000` 后访问
`http://localhost:8000/outputs/`。

## 三枚可生成输入（`inputs/`）

| 文件 | 内容 | 核对点 |
|---|---|---|
| `01_fixed_high_saw.json` | 固定 8000 Hz 锯齿，44.1 kHz，2 s | 带内真谐波只有 8k/16k；h=5→折叠 4100、h=6→3900、h=4→12100 等落回可听带。实测 BLEP 路这些折叠分量衰减约 40–48 dB |
| `02_up_sweep_boundary.json` | 48 kHz，220→8000 上扫、8000 保持 0.3 s（h=3 恰在 Nyquist）、再→12500（穿过 h=2 边界 12000） | 报告/SVG 给出每个 `f_b(h)=fs/(2h)` 边界的绝对采样位置（如 h=3 @k=96000、h=2 @k≈182933） |
| `03_variable_duty_square.json` | 440 Hz 方波，duty 0.5 保持 → 0.02 → 扫过 0.5 → 0.98 → 0.995 | 0.5 保持段频谱只剩奇次谐波（440/1320/2200…）；近两端 0.001/0.999 为有效设置，`duty≤0` 或 `≥1`（含 1.05/-0.01）被拒绝并以退出码 2 报错 |

## 输入 JSON 格式

```json
{
  "schema": "oscbench-control/1",
  "name": "my-line",
  "sample_rate": 44100,
  "duration_samples": 88200,
  "initial_phase_cycles": 0.0,
  "waveform": "saw",
  "controls": {
    "frequency": [
      {"t": 0, "v": 220.0, "shape": "linear"},
      {"t": 96000, "v": 8000.0, "shape": "hold"},
      {"t": 192000, "v": 12500.0}
    ],
    "amplitude": [
      {"t": 0, "v": 0.0}, {"t": 1200, "v": 0.8, "shape": "hold"},
      {"t": 189600, "v": 0.8}, {"t": 192000, "v": 0.0}
    ],
    "duty": [
      {"t": 0, "v": 0.5}, {"t": 72000, "v": 0.02}, {"t": 144000, "v": 0.995}
    ]
  },
  "analysis": {"window_samples": 32768, "center_sample": 44100}
}
```

约定：

- `t` 是**绝对采样下标**（整段从 0 开始，必须严格递增，首点为 0，不超过 `duration_samples`）；`v` 为该采样时刻的值。
- 段类型写在**出发点**控制点的 `shape` 上：`linear`（默认）按采样位置线性插值；`hold` 保持出发点值到下一点。控制点本身取控制点值。
- `frequency` 单位 Hz，必须 `0 < f ≤ fs/2`；`amplitude` 为线性增益，`0 ≤ a ≤ 1`；方波必须有 `duty`，且严格 `0 < duty < 1`（接近两端的 0.001/0.999 合法；0、1 是退化为直流的边界，与超范围值一样拒绝）。
- `initial_phase_cycles` 单位为周期，默认 0：约定锯齿 `y=2p-1`（p=0 时为 -1 并上升），方波 `y=+1` 当 `p<duty`。
- 也可用 `duration_seconds` 代替 `duration_samples`（按 `round(s*fs)` 取整）。

## 输出（`outputs/<name>/`）

- `naive.wav` / `blep.wav`：两路单声道 PCM16，同 fs、同帧数、同控制序列。
- `report.md` / `report.json` / `report.html`：配置、控制点时间线（绝对采样+秒）、
  稳定窗口 FFT 峰与**预期谐波表**（系数、理论频率、折叠关系、实测频率/分贝）、
  折叠监视点衰减对照、扫频边界采样位置、一致性检查。
- `preset.svg`：上下两块频谱热力图，横轴绝对采样 `k` 与秒，纵轴 Hz；
  叠加基频/真谐波轨迹与 Nyquist 边界竖线。
- `spectrogram_naive.png` / `spectrogram_blep.png`、`peak_tracks.csv`
  （每帧中心采样、时间、最强峰频率/幅度）。
- `segment-demo/segment_*.wav` 与 `segment_check.json`：中间段导出及其与整段切片的逐样本核对。
- `outputs/index.html`：全部预设的试听索引。

## 实现要点

- **相位积分（唯一真相）**：第 k→k+1 步的相位增量为
  `Δφ_k = (1/fs)·∫_k^{k+1} f(τ)dτ`；线性段取区间中点频率（梯形精确积分），
  恒定段取保持值。所有渲染路径都从采样 0 按同一顺序累加相位，因此不存在
  “切换处理方式重置相位”的问题。
- **普通波形**：直接按采样相位取锯齿/方波，等价于连续波形采样，高次谐波按
  `f_alias = |f_h − round(f_h/fs)·fs|` 折叠回基带。
- **较少混叠（BLEP）**：在每个跳变沿（锯齿 wrap Δ=-2；方波 wrap Δ=+2 与
  duty 穿越 Δ=-2，近两端时同一可能步内两个事件都保留）叠加截止于 Nyquist 的
  限带阶跃校正 `Δ·(B(x)−H(x))`，其中 `B(x)=½+Si(πx)/π`，核半宽 32 采样、
  细网格插值。扫频全程同一算法，无模式切换。
- **一致性架构**：`render_range(spec, mode, start, length)` 是段导出/整段的
  同一核心（BLEP 带守护带）；`ChunkedRenderer` 是跨块保持状态的流式渲染器，
  CLI 分块写 WAV 走它；`WavWriter` 支持多次 `write_samples`，close 时回填长度。
  测试锁定：段 == 整段切片（逐样本）、任意块长拼接 == 整段（naive 逐位、
  blep 误差 ~1e-16）、不同写出块长的 WAV 字节相同。
- **频谱核对**：纯标准库 radix-2 FFT + Hann 窗幅度校正 + 抛物线峰插值；
  预期谐波系数：锯齿 `2/(πh)`，方波 `4|sin(πh·d)|/(πh)`（另含直流 `2d−1`）。

## 测试

```sh
cd osc_bench
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -v
```

30 项测试覆盖：输入校验与近两端脉宽、插值积分、三枚附件 JSON 同源、
段/分块/流式一致性、WAV 分块字节一致与往返、折叠数学与固定高音衰减、
半占空比方波奇次谱、扫频边界采样位置、CLI 集成与非法输入退出码。

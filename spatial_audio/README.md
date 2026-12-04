# Spatial Audio 离线双耳混音

把若干路已摆好位置的现场单声道收音，按听众头部的实时朝向混成立体声
WAV，用于耳机离线试听。纯 Python 标准库实现，无需安装第三方包。

## 角度约定

- 正前为 `0°`，向右转为正，向左转为负；声源方位角可以超过一整圈
  （如 `450°` 等价于 `90°`）。
- 声源相对头部的方位 `alpha = wrap(声源方位 - 头部朝向)`，折叠到
  `(-180°, 180°]`。

## 声学模型

每个输出采样、每一路声源依次经过：

1. **头部朝向插值**：朝向由带时间戳的角度表给出，时间戳之间线性过渡；
   跨 ±180° 时先做角度展开（unwrap），始终走短的一边。第一条之前、
   最后一条之后保持端点朝向。
2. **耳间电平差（ILD）**：半角等功率声像法则
   `gL = g·√(1−sin α)`、`gR = g·√(1+sin α)`，其中 `g` 为该路
   响度增益与距离增益（`1/距离`，参考距离 1 米）的乘积。正前与正后
   两耳严格对称，正右只有右耳、正左只有左耳，整条 360° 曲线连续。
3. **耳间时间差（ITD）**：`τ = τmax·sin α`（默认 `τmax = 0.65 ms`）。
   右侧声源右耳先到、左耳延迟，左侧反之；延迟可为小数个采样，用线性
   插值实现分数延迟。
4. **越界处理**：延迟或播放偏移导致的越界索引一律按静音处理，绝不会
   回绕读取音轨另一端；素材越过输出起止的部分被截去，缺样位置补静音。
5. **浮点叠加与削顶检测**：各路先在浮点域相加，再量化写盘。峰值超过
   PCM 满刻度（1.0）的采样数会被统计并告警；可通过场景里的
   `master_gain_db` 整体衰减，或设 `"normalize": true` 自动归一化。

头部转动时 ILD/ITD 都是逐采样连续变化的，不存在按段硬切换。

## 快速试用

```sh
# 生成四路可复现样例（脉冲 ×2、持续正弦、短扫频）并完成混音
python3 -m spatial_audio demo ./demo_out
```

产物：

| 文件 | 内容 |
| --- | --- |
| `mix_stereo.wav` | 立体声混音（默认 16 位，可 `--bit-depth 24`） |
| `mix_summary.json` | 总峰值、削顶统计、各路相对角/ITD/增益范围 |
| `source_<name>.csv` | 每路逐采样摘要：相对角、ITD、左右增益、左右延迟 |
| `*.wav`、`scene.json` | 生成的单声道素材与场景配置 |

## 自定义场景

场景 JSON 的相对 WAV 路径以 JSON 所在目录为基准：

```json
{
  "sample_rate": 48000,
  "output_seconds": 4.0,
  "master_gain_db": 0.0,
  "normalize": false,
  "max_itd_seconds": 0.00065,
  "sources": [
    {
      "name": "left_impulse",
      "wav": "impulse_left.wav",
      "azimuth_deg": -90.0,
      "distance_m": 1.0,
      "gain_db": 0.0,
      "offset_seconds": 0.2
    }
  ],
  "headings": [
    {"time_seconds": 0.0, "azimuth_deg": 0.0},
    {"time_seconds": 2.0, "azimuth_deg": 170.0},
    {"time_seconds": 3.0, "azimuth_deg": -170.0}
  ]
}
```

所有输入 WAV 必须同为场景指定采样率的单声道整数 PCM（8/16/24/32 位
均可读）。渲染：

```sh
python3 -m spatial_audio render scene.json ./out --bit-depth 16
# --stride N 可调整每路 CSV 的抽样步长（默认约每 10ms 一行）
```

字段含义：

- `distance_m`：距离（米），只影响该路增益（反比），不影响角度。
- `gain_db`：该路响度（分贝）。
- `offset_seconds`：开始播放偏移，正数延后、负数提前；提前到输出起点
  之前的部分被截去。

## 测试

```sh
python3 spatial_audio/tests/test_spatial_audio.py
# 或
python3 -m unittest discover -s spatial_audio/tests -t .
```

27 个用例覆盖：角度折叠/展开与短弧插值、端点保持、左右对换、正前/正后
对称、±180° 接缝等价、超过一圈的方位、非整数采样 ITD 与偏移、不回绕
读取、负偏移与首尾截断、短素材在长输出中的静音、削顶检测/整体衰减/
自动归一化、8/16/24/32 位 PCM 读写与端到端 demo。

## 模块结构

| 文件 | 职责 |
| --- | --- |
| `angles.py` | 角度折叠、短弧展开、三角工具 |
| `headings.py` | 带时间戳的头部朝向表与插值 |
| `wavio.py` | 单声道 PCM WAV 读取、立体声 WAV 写入与削顶统计 |
| `config.py` | 声源/朝向数据类与场景 JSON 载入 |
| `render.py` | 渲染引擎（ILD + 分数采样 ITD + 叠加削顶检测） |
| `generate_samples.py` | 确定性可复现样例素材生成 |
| `cli.py` / `__main__.py` | `demo`、`render` 命令行入口 |

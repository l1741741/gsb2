# WavCut —— 本地 PCM WAV 批量取样工具

一批现场采样需要交给音效编辑分段处理：段名和起止位置已经定好。WavCut 是一个
**纯 Python 标准库、零第三方依赖**的本地命令行工具，按清单从长 PCM WAV 中
批量切出小段，切出的文件可直接试听、做下一轮标记；同时产出一份外部坐标清单，
记录核心段、余量裁切、实际切点与迁移后的 cue 标记。

- 支持输入：单声道 / 立体声、**16-bit / 24-bit** 未压缩 PCM WAV
  （`WAVE_FORMAT_PCM`，以及 PCM 子格式的 `WAVE_FORMAT_EXTENSIBLE`）
- 保留采样率、位深、声道顺序；音频载荷**逐字节复制**，不做重编码
- 清单时间可填**采样数**或**十进制秒**，全工具只有一套公开取整规则
- 每段可加前后余量；余量越出文件时按实际可用范围裁切
- 自动迁移源文件的 `cue ` 标记与 `LIST/adtl/labl` 名称，位置按新文件重算，
  名称按 cue ID 关联，不因重新编号错配
- 同源片段允许重叠、乱序；长文件按需 seek、分块读取，不整段载入内存
- 重名 / 范围无效 / 输出已存在等问题**预检阶段一次性报出**，默认绝不覆盖已有文件
- 仓库自带四种不同位深/声道的确定性样本（含首尾标记、INFO 等非音频块、负值
  采样）、生成器、37 个 unittest 与独立核验脚本

要求 Python 3.9+（开发验证环境为 Python 3.14 / macOS）。

---

## 快速开始

```sh
# 1. 生成仓库自带的小型样本到 samples/（已随仓库提供，可跳过）
python3 scripts/make_samples.py

# 2. 用示例清单切出 6 段（输出到 output/）
python3 -m wavcut samples/manifest.example.csv --outdir output --overwrite

# 3. 端到端核验（逐字节一致 / 余量裁切 / 核心边界 / 标记对齐）
python3 scripts/verify.py

# 4. 运行全部测试
python3 -m unittest discover -s tests -v
```

也可以安装为命令（可选，不安装也能用 `python3 -m wavcut`）：

```sh
pip install -e .          # 之后可用 wavcut manifest.csv --outdir out
```

`Makefile` 提供了等价目标：`make samples` / `make test` / `make verify` /
`make demo`。

---

## 清单格式

支持 CSV（`.csv`，UTF-8；带 BOM 的 UTF-8-SIG 也可，Excel 可直接编辑另存）
与 JSON（`.json` / `.jsonl`，顶层为数组或 `{"segments": [...]}`）。

规范列名 / 字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 段名，用作输出文件名 `<name>.wav`；清单内唯一 |
| `source` | 否 | 源 WAV 路径；相对路径相对于**清单所在目录**；也可用 CLI `--source` 给默认源 |
| `start` | 是 | 核心段起点（含），时间规格见下 |
| `end` | 是 | 核心段终点（不含），时间规格见下 |
| `margin_before` | 否 | 核心段前余量，默认 `0` |
| `margin_after` | 否 | 核心段后余量，默认 `0` |
| `margin` | 否 | 前后余量共用值；某一侧单独列优先 |
| `note` | 否 | 备注，原样保留在清单行中（不影响切割） |

CSV 表头同时接受常见中英文别名，例如 `名称/段名`、`源文件`、`开始/起点`、
`结束/终点`、`前余量`、`后余量`、`备注`（完整别名表见
`wavcut/manifest.py` 的 `HEADER_ALIASES`）。

`samples/manifest.example.csv` 是一份覆盖各种写法的示例：

```csv
name,source,start,end,margin_before,margin_after,note
开场_16m_贴边,field_16mono_8k.wav,0,0.25s,0.05s,0.05s,核心 0~2000 采样；前余量超出文件起点被裁切
中段_16m_重叠,field_16mono_8k.wav,1500,3000,100,200,与上一段同源且范围重叠；裸整数按采样数
尾段_16m_越界,field_16mono_8k.wav,3000smp,4000smp,200,500,结束即文件尾；后余量越界按实际可用范围
立体声_16s_双侧贴边,field_16stereo_8k.wav,100,2500,0.02s,0.1s,立体声保持左右声道顺序
24bit单声道_秒填写,field_24mono_16k.wav,0.05,0.12s,0.01s,,裸小数 0.05 按秒=800 采样
24bit立体声_大余量,field_24stereo_16k.wav,1200smp,2000smp,10000,10000,余量远大于文件；实际截取整段
```

JSON 写法示例：

```json
{
  "segments": [
    {
      "name": "seg_001",
      "source": "recording_2026-12-05.wav",
      "start": "12.5",
      "end": "18.25s",
      "margin_before": "0.2s",
      "margin_after": 4800
    }
  ]
}
```

### 时间规格与唯一取整规则（公开）

所有时间字段（`start` / `end` / `margin_*`）走同一个解析函数
`wavcut.timefmt.parse_time_spec`，规则只有一套：

1. **纯整数 = 采样数**：CSV 中不带小数点和单位的数字串（如 `44100`）、
   JSON 整数（`44100`），表示从文件起点开始的 **0-based 采样帧序号**，
   原样使用，不做取整。也可用后缀显式标注：`1234smp`、`1234samples`、
   `100frame`、`100frames`。
2. **十进制秒**：带小数点的裸数字（如 `1.25`）、JSON 小数（`1.5`），或带
   秒后缀的数字（`1.5s`、`1.5sec`、`2seconds`）。换算公式：

   ```
   samples = round_half_up(Decimal(seconds) × sample_rate)
   ```

   即**四舍五入到最近采样，恰好 0.5 时向上进一位**；全程用 `Decimal`
   精确计算，不经过二进制浮点（例如 44.1 kHz 下 `0.1s` 精确得到 4410，
   不会出现 4409/4411）。半值例子：8 kHz 下 `0.0001875s × 8000 = 1.5`
   → 取 **2**（不是银行家舍入的 2 之外的歧义）。
3. 带未知单位、小数配采样单位、负数、无法解析的字符串都会在预检阶段报错并
   指出行号与字段。

> 约定：所有区间都是**半开区间 `[start, end)`**——包含起始采样，不包含结束
> 采样。因此 `end` 处的那一帧不属于该段。

---

## 余量、实际切点与坐标体系

设源文件共 `N` 帧，采样率 `R`。清单给出核心段 `[s, e)` 与请求余量
`mb` / `ma`（均已换算为采样）：

```
期望截取范围（含余量）:  [ s - mb,  e + ma )
实际切点（贴到文件边界）:  cut0 = max(0, s - mb)
                          cut1 = min(N, e + ma)
输出 WAV 帧数:            cut1 - cut0
```

- 余量没有越界时，输出 = 前余量 + 核心段 + 后余量；
- 余量跨出文件时，越界部分按实际可用范围截取，并在报告中置
  `margin_before_clipped_to_file_edge` / `margin_after_clipped_to_file_edge`
  为 `true`（核心段本身必须完整落在源文件内，`e > N` 属于无效范围，会预检
  报错；只有余量允许裁切）。

外部清单 `segments_report.json` / `segments_report.csv` 对每段同时记录两套
坐标：

- **源文件坐标**：`core.start_source_sample` /
  `core.end_source_sample_exclusive`、`actual_cut.start_source_sample` /
  `end_source_sample_exclusive`、以及来自原文件的首尾采样
  `first_source_sample = cut0`、`last_source_sample = cut1 - 1`；
- **输出文件坐标**：`core.start_output_sample = s - cut0`、
  `core.end_output_sample_exclusive = e - cut0`、
  `actual_cut.start_output_sample = 0`、
  `end_output_sample_exclusive = cut1 - cut0`（即输出帧数）。

报告还包含源文件参数、输入原始值、请求余量、裁切标志、每个标记的源/输出
坐标与名称、被排除标记及原因、输出字节数与 SHA-256。CSV 用
`utf-8-sig` 写出，Excel / Numbers 打开中文不乱码，可直接作为下一轮标记的
工作清单。

---

## cue 标记与名称迁移

工具自行遍历 RIFF 块（不依赖 `wave` 模块的块限制），完整支持标准
`cue ` 块：

- 解析 `dwNumCuePoints` 计数与每个 24 字节 `CUEPOINT`；标记帧位置以
  `dwSampleOffset`（data 块内采样偏移）为准；
- 名称从 `LIST/adtl` 的 `labl` 子块按 **cue ID** 关联
  （`LIST/INFO` 中的 `INAM/IART/ICMT` 等信息块会原样复制到输出）；
- 命中规则与截取区间一致，为半开区间：

  ```
  cut0 <= marker_source_frame < cut1
  ```

  位于**截取结束边界 `cut1` 的标记不写入**；位于起始边界 `cut0` 的标记
  写入（输出坐标为 0）。加了余量时，核心边界上的标记会随余量进入输出；
- 写出时位置重算为 `output_sample = source_sample - cut0`，**cue ID 保持
  原值**，并按同一 ID 重建 `cue ` 计数块与 `LIST/adtl/labl`，所以即使片段
  乱序、重叠或只取一部分，名称也绝不会因重新编号而错配；
- 标记文本写出统一用 UTF-8；读取源文件时按 UTF-8 → GBK（中文 Windows
  常见）→ latin-1 兜底解码，兼容现场旧机器导出的 WAV。

兼容性已用 FFmpeg/ffprobe 与 macOS `afinfo` 交叉验证：切割后的文件中
ffprobe 能列出全部迁移标记及其正确坐标/中文标题，afinfo 能按正确帧位置与
ID 识别标记（afinfo 对 UTF-8 标签的显示可能按 MacRoman 呈现乱码，属于
Apple 显示层编码问题，标记字节与 ID/位置均正确；FFmpeg、本工具及测试的
解析结果一致）。

---

## 批量行为与安全保证

- **全量预检，先报后切**：启动后先读完清单并校验全部行，任何错误（段名
  为空/含路径分隔符/控制字符、清单内重名、仅大小写不同的碰撞、缺
  `start/end/source`、时间规格非法、`start >= end`、核心超出总帧数、源文件
  打不开、输出 WAV 或报告已存在且未加 `--overwrite`）都会一次性列出并带
  行号；预检失败时不创建输出目录、不写任何文件。
- **默认不覆盖**：目标 `<name>.wav`、`segments_report.json/csv` 已存在即
  报错退出；确认可覆盖时显式加 `--overwrite`。每个 WAV 先写同目录临时文件，
  成功后原子 `os.replace`，不会留下半个 WAV。
- **无位置状态**：每个片段渲染时独立打开源文件、seek 到
  `data_offset + cut0 × block_align`，按 1 MiB 分块拷贝到输出；同一源的
  重叠、乱序片段互不影响（有专门测试覆盖）。
- **长文件友好**：头部只解析小块元数据；音频数据永不整体读入内存，内存占用
  有界。
- 退出码：`0` 成功；`2` 清单读取/校验失败（错误已打印）；`1` 运行期错误。

命令行参数：

```
python3 -m wavcut MANIFEST [--outdir DIR] [--source DEFAULT.wav] [--overwrite]
```

---

## 仓库自带样本与验证

`scripts/make_samples.py` 用 `wavcut/samplegen.py` 确定性生成四个小样本
（无随机数、无时间戳，重复生成逐字节相同），每个都包含：首帧与尾帧附近的
cue 标记（含中文名）、`LIST/adtl/labl` 名称、`LIST/INFO` 非音频信息块
（INAM/IART/ICMT）、位于 data 之后的自定义 `note ` 块，以及含明显负值的
波形（24-bit 为真实有符号 3 字节编码，立体声左右声道波形不同以验证声道
顺序）：

| 文件 | 位深 | 声道 | 采样率 | 帧数 | 大小(约) |
|---|---|---|---|---|---|
| `samples/field_16mono_8k.wav` | 16-bit | 单声道 | 8 kHz | 4000 | 8.4 KB |
| `samples/field_16stereo_8k.wav` | 16-bit | 立体声 | 8 kHz | 3200 | 13 KB |
| `samples/field_24mono_16k.wav` | 24-bit | 单声道 | 16 kHz | 2400 | 7.6 KB |
| `samples/field_24stereo_16k.wav` | 24-bit | 立体声 | 16 kHz | 2000 | 12 KB |

验证手段：

- `python3 -m unittest discover -s tests -v`：37 个用例，覆盖时间取整
  （含半值 tie）、四种位深/声道解析、**输出音频与源切片逐字节一致**、
  余量裁切、核心/输出坐标、cue 半开边界、标记声音帧对齐、名称 ID 匹配、
  重叠乱序、重名/非法范围/已存在保护、中英文表头与 JSON 清单、CLI 子进程
  退出码，以及标准 cue 计数前缀和第三方 GBK 标签解析的防回归测试；
- `python3 scripts/verify.py`：对 `samples/manifest.example.csv` 的 6 段
  做独立端到端核验并逐项打印 PASS/FAIL（8 项），退出码非 0 即失败。

---

## 仓库结构

```
wavcut/                  工具包（仅标准库）
  __init__.py / __main__.py
  timefmt.py             时间规格解析 + 唯一取整规则
  riff.py                RIFF/WAV 块解析、标准 cue/labl、流式切片与写出
  samplegen.py           确定性测试样本生成
  manifest.py            CSV/JSON/JSONL 清单读取与表头别名
  cutter.py              预检、规划、批量执行、JSON/CSV 外部清单
  cli.py                 命令行入口
scripts/
  make_samples.py        生成 samples/ 下的标准样本
  verify.py              四项要求的端到端核验脚本
samples/                 已生成的样本 + manifest.example.csv
tests/                   unittest 测试套件（无需 pytest）
pyproject.toml           打包配置（零依赖，可选 pip install -e .）
Makefile                 samples / test / verify / demo / clean
renderer/                仓库内另一个独立的 Canvas 2D 演示基线，与本工具无关
```

## 处理自己的现场素材

1. 把录音 WAV 放到任意目录，按上面的格式写一份清单（段名、起止；时间拿不准
   时优先用采样数，或用 `秒数s` 显式标注）；
2. 运行 `python3 -m wavcut 清单.csv --outdir 切分输出`；若要重跑同一输出
   目录，加 `--overwrite`；
3. 到输出目录试听各 `<段名>.wav`，对照 `segments_report.csv` 里的核心坐标
   与标记位置做下一轮标记；报告 JSON 可被后续脚本直接消费。

## 已知边界

- 仅支持 16/24-bit PCM、单/立体声；8-bit、32-bit float、压缩格式会在预检
  读取阶段给出明确错误，不做隐式转换（本工具的目标是无损取样而非转码）。
- 不做重采样、不做响度处理；输出与源共享采样率/位深/声道布局。
- cue 标签写出编码为 UTF-8；若下游软件只认本地 ANSI/GBK 标签且需要回写，
  可在其侧转码，或按需扩展 `wavcut/riff.py` 的名称编码。

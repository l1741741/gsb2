# wavcue —— WAV cue 标记检查 / 更新工具（Python 标准库）

面向声音素材交接场景的本地命令行工具：检查并写回剪辑员标注的**采样点**与
**选段**（cue 点、`labl` 名称、`ltxt` 选段长度），同时完整保留 `bext` 广播
扩展、素材编号、`LIST/INFO` 以及各种未知块。**不重新编码音频**，音频正文与
无关块按字节区间原样复制。

- 仅依赖 Python 3.8+ 标准库，无需安装任何包；
- 支持小端 RIFF/WAVE 整数 PCM（`wFormatTag=1`，以及
  `WAVE_FORMAT_EXTENSIBLE(0xFFFE)` + PCM 子格式，8/16/24/32-bit）；
- 位置与长度一律以**采样帧**计：立体声一帧 = 左右各一个采样，对应时间轴上
  一个位置（44.1kHz 立体声 1 秒 = 44100 帧，不是 88200）；
- 清单按 ID 幂等合并：按 ID 修改、新增、移除；同位置不同 ID 可共存；
- 流式处理（固定 1 MiB 缓冲），内存占用不随音频正文大小增长（实测 120MB
  音频更新时进程峰值 RSS ≈ 33MB，其中约 30MB 是 Python 解释器本身）；
- 失败安全：所有校验先于写出；成品先写同目录临时文件，回读校验并逐字节比对
  保留区间后才 `os.replace` 原子替换，源文件与已有成品不会被半截写入覆盖。

---

## 1. 一分钟跑通演示

```bash
cd wavcue_tool

# 一键：生成样例 → 检查 → 移除一个标记 → 复查 → 幂等验证 → 深度校验 → 测试
bash demo.sh
```

`demo.sh` 会在 `demo_work/` 下生成：

| 文件 | 说明 |
|---|---|
| `demo_sample.wav` | 自行生成的双声道 44.1k/16bit/2s 样例：含 `bext`（素材编号 `MAT-47430-DEMO-0001`）、奇数长度顶层未知块 `XUNK`（5 字节载荷+填充）、`LIST/INFO`、两个同位置（44100 帧）标记：ID=1 单点「剪辑点 A」、ID=2 选段（22050 帧）「选段 B」；`adtl` 内还有奇数未知子块 `z9u1` 与后续 `z9u2` |
| `demo_removed.wav` | 应用 `examples/manifest_remove_id2.json`（`{"remove":[2]}`）后的成品：ID=2 的 cue/labl/ltxt 全部清除，ID=1 与音频、所有无关块完好 |
| `demo_removed_second_apply.wav` | 同一清单再次应用的产物，与 `demo_removed.wav` **逐字节相同**（幂等） |
| `full.wav` | 应用完整清单 `examples/manifest_update.json` 的产物（改 1、增 100/101、删 2） |

也可以只手动生成样例：

```bash
python3 make_demo.py [输出路径] [--seconds 2.0]
```

生成的样例可用 macOS 自带 `afinfo demo_work/demo_sample.wav` 或
`ffprobe` 查看；`demo.sh` 末尾会自动运行全部单元测试（32 个）。

---

## 2. 命令用法

所有命令都在本目录执行；也可以在仓库根目录用 `python3 wavcue.py ...`
（根目录的 `wavcue.py` 是等价入口），或直接 `python3 wavcue_tool/wavcue.py ...`。

### 2.1 检查标记

```bash
python3 wavcue.py inspect <file.wav> --json     # 默认，机器可读 JSON
python3 wavcue.py inspect <file.wav> --text      # 人类可读文本（明确标注 单点/选段）
python3 wavcue.py check  <file.wav>             # check/list/info/read 都是 inspect 别名
python3 wavcue.py <file.wav>                    # 不带子命令且参数是 wav 路径 => inspect
```

JSON 示例（节选）：

```json
{
  "file": "demo_work/demo_removed.wav",
  "audio": {
    "codec": "pcm", "channels": 2, "sample_rate": 44100,
    "bits_per_sample": 16, "frame_size": 4,
    "data_bytes": 352800, "total_frames": 88200, "duration_seconds": 2.0
  },
  "markers": [
    {
      "id": 1, "type": "point",
      "position": 44100, "position_seconds": 1.0,
      "length": null, "length_seconds": null,
      "label": "剪辑点 A", "note": null
    }
  ],
  "adtl_only": []
}
```

- `"type": "point"` = 单点（cue 有记录但无有效 `ltxt` 长度）；
- `"type": "segment"` = 选段（存在 `ltxt` 且 `dwLength > 0`），`length` 即
  选段长度（采样帧），结束帧 = `position + length`；
- `adtl_only` 列出标签列表里有名称/选段但 cue 中无对应 ID 的孤立项。

### 2.2 更新标记

```bash
# 输出到新文件（推荐，源文件不动）
python3 wavcue.py update <源.wav> <清单.json> -o <成品.wav> --text

# 不给 -o：在同目录写临时文件 + 原子替换源文件（失败不会破坏源）
python3 wavcue.py update <源.wav> <清单.json>

# 只校验和预演，不写文件
python3 wavcue.py update <源.wav> <清单.json> --dry-run
```

成功后 stdout 输出 JSON 摘要（加 `--text` 为中文摘要）：

```json
{
  "ok": true,
  "source": ".../demo_sample.wav",
  "output": ".../demo_removed.wav",
  "added": [], "updated": [], "removed": [2],
  "remove_not_present": [],
  "markers_total": 1, "output_bytes": 353630
}
```

出错时（越界、ID 冲突、JSON 非法、块声明超长等）向 stderr 打印
`错误: ...`（带块 FourCC / 文件偏移 / 清单 JSON 位置），退出码 1，
且**不会创建或覆盖任何目标文件**。

---

## 3. 更新清单格式

规范格式（UTF-8 JSON）：

```json
{
  "markers": [
    {
      "id": 1001,
      "position": 44100,
      "label": "片头",
      "length": 88200
    },
    {
      "id": 1002,
      "position": 22050
    }
  ],
  "remove": [1003]
}
```

字段语义：

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 标记 ID（对应 cue 的 `dwName` / labl·ltxt 的 `dwCuePointID`），uint32；**修改已有标记按 ID 定位** |
| `position` | 是 | 采样帧位置，`0 .. total_frames`；立体声按一帧计；`position == total_frames` 表示文件末尾点，合法 |
| `length` | 否 | 选段长度（采样帧）。省略 = 不改选段属性；`> 0` 写 `ltxt`（`purpose='rgn '`，保留旧 ltxt 的 purpose/语种等后缀字段）；`0` = 显式把选段降级为单点并删除 `ltxt`。要求 `position + length <= total_frames` |
| `label` | 否 | 名称字符串（写 `labl`，UTF-8 + NUL 结尾）。**省略 = 保留原名称**；给字符串 = 设置/替换（`""` 写空名称）；不能含 NUL |
| `remove` | 否 | 要删除的 ID 数组；删除时同时清除该 ID 的 cue 记录与 `labl`/`ltxt`/`note`，不留名称或选段描述；删除不存在的 ID 视为幂等 no-op（摘要记入 `remove_not_present`） |

合并规则与幂等：

1. `markers` 中每条按 ID **upsert**：文件里已有同 ID 的 cue 记录则原位更新
   位置（及名称/选段），没有则追加新 cue 记录与 adtl 子块；
2. 未在清单中出现的既有标记**原样保留**（cue 位置/ID 与 adtl 子块不动）；
3. 同一清单重复应用到上一次产物：所有操作以 ID 为键重新合并，结果确定，
   不会重复添加；本工具的写出是确定性的，二次产物与首次产物**逐字节相同**
   （`demo.sh` 步骤 5 与测试 `test_add_update_remove_and_idempotent_bytes`
   均验证）；
4. 冲突即报错并停止写出：同一 `markers` 内出现重复 ID；同一 ID 同时出现在
   `markers` 与 `remove`；ID/位置/长度超出 uint32 或音频帧数。

为兼容不同来源的清单，还接受：

- 顶层直接是标记数组：`[{"id":1,"position":0}, ...]`；
- 标记项里 `"action": "remove"`（或 `"op": "delete"`）表示删除；
- 字段别名：`cue_id/marker_id/dw_name` ↔ `id`；`pos/frame/sample_offset/
  dw_position` ↔ `position`；`duration/len/dw_length` ↔ `length`；
  `name/text/title` ↔ `label`；`remove_ids/deleted/delete` ↔ `remove`；
- `markers` 也可以是 `{"<id>": {...}, ...}` 的 ID 映射对象。

---

## 4. 文件改写与保留策略

WAV 布局按 RIFF 规范流式遍历：`FourCC(4) + size(u32) + data(size) +
(size&1 填充)`，顶层块与 `LIST/adtl` 子块都严格跳过填充。

- **逐字节复制**：`fmt `、`data`（音频正文）、`bext`、`LIST/INFO`、
  所有未知顶层块，以及 adtl 内不认识的子块 / `note` / 未被清单触碰的
  `labl`·`ltxt`——写出时按源文件字节区间用固定 1MiB 缓冲拷贝，包括原始
  块头、size 与奇数填充；
- **重建**：仅 `cue ` 块与 `LIST/adtl` 列表。cue 记录统一规范化为
  `(id, position, 'data', 输出中 data 头偏移, 0, position)` 24 字节，
  保证不同工具写出的字段惯例都能被一致地重新检查；adtl 合并时：
  - 被清单修改的 ID：用新 `labl`/`ltxt` 替换（更新 length 时保留旧
    `ltxt` 的 purpose/country/language/dialect/codepage 12 字节后缀）；
  - 被移除的 ID：丢弃其全部 adtl 子块；
  - 其余子块（含未知子块、奇数长度子块及其填充）按原跨度保留；
- 源文件没有 `cue`/`adtl` 时（例如 `wave`/ffmpeg 导出的纯音频），在文件
  末尾追加新块，已有块顺序与字节不变；
- 写出后、替换前，工具会**回读临时文件**重新解析并核对：cue ID/位置集合、
  名称/长度、删除残留，以及每个保留区间与源文件逐字节比对；任一不符则删除
  临时文件并报错，目标路径保持原样。

已用以下方式交叉验证产物：Python 标准库 `wave`、macOS `afinfo`、
`ffprobe`（ffmpeg 63）均可正常读取；另有不依赖本工具代码的独立结构 dump
核对 cue/adtl 字段与偏移。

---

## 5. 目录与测试

```
wavcue_tool/
├── wavcue.py            # 工具本体（CLI + 可 import 的 API，纯标准库）
├── make_demo.py         # 自行生成双声道演示样例
├── verify_demo.py       # 演示产物 33 项深度校验
├── demo.sh              # 一键端到端演示（生成→检查→移除→复查→幂等→校验→测试）
├── examples/
│   ├── manifest_remove_id2.json
│   └── manifest_update.json
├── tests/
│   └── test_wavcue.py   # 32 个 unittest（解析/合并/幂等/保留/错误/原子性/长文件/CLI/格式）
└── README.md
```

运行测试：

```bash
cd wavcue_tool
python3 -m unittest discover -s tests -v
# 或模拟隔离模式：
python3 -I -m unittest discover -s tests
```

作为库使用：

```python
import sys
sys.path.insert(0, "wavcue_tool")
import wavcue

info = wavcue.inspect_wav("demo_work/demo_sample.wav")
summary = wavcue.update_wav("in.wav", "manifest.json", dst="out.wav")
# 也可以直接传 dict/list 清单：
wavcue.update_wav("in.wav", {"remove": [2]}, dst="out.wav")
```

退出码：`0` 成功；`1` 校验/IO 错误（stderr 有 `错误: ...` 与位置）；
`2` 命令行参数错误（argparse）。

## 6. 边界与约定

- 仅支持**小端 RIFF/WAVE 整数 PCM**；大端 RIFX、IEEE float、ADPCM、MP3
  等会明确报错，不做转码；
- 经典 WAV 的块 size 为 uint32，位置/长度也按 uint32 帧处理；超过
  2^32 帧的 RF64/大文件不在范围内；
- `labl` 文本本工具按 **UTF-8 + NUL** 写出；读取时先按 UTF-8 解码，失败
  回退 cp1252/latin-1，因此旧工具的 ANSI 名称至少可被显示；未被修改的
  旧 `labl` 字节原样保留，不会被重编码；
- 一个文件按单个 `cue ` 与单个 `LIST/adtl` 处理；检测到多个 adtl 列表会
  报错以避免丢标记；
- 演示与测试产物默认写入 `demo_work/` 与系统临时目录，不进入版本库。

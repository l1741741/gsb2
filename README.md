# animframe —— GIF / APNG 按播放结果展平切帧工具

把美术发来的 GIF 或 APNG 短动图，按**实际播放结果**逐帧展平为**完整画布的透明 PNG**
序列，并输出带原帧号、原始延迟、有效时长、截取/轮次/合并来源的**时间表**
（`timeline.json` + `timeline.csv` + `timeline_sources.csv`），方便交给逐张修图的同事。

- 纯 Python 标准库实现，**无需 pip 安装任何依赖**（Python 3.9+）。
- 同时支持 GIF（含 LZW、交错、局部色表、1-bit 透明、disposal 2/3、零延时）
  与 APNG（fcTL/acTL/fdAT、Adam7、全部 PNG 颜色类型与滤波、dispose/blend）。
- 展平结果与 `ffmpeg` 逐帧对照：随仓库附带的两份小样在 alpha 与颜色上
  与 ffmpeg **逐像素一致（最大差异 0）**；第三方复杂压力样本也达到
  alpha 全同、直色最大差 ≤1（多层半透明的 8-bit 舍入差异）。

## 快速开始

```sh
# 基本用法：输出到 <输入名>_frames/
python3 extract_frames.py samples/assets/sample_restore.gif

# 指定输出目录与截取范围（毫秒，单遍源时间轴；支持 1.5、1450/3 这类分数写法）
python3 extract_frames.py input.gif -o out/ --start-ms 100 --end-ms 450

# 把截取片段连续展开 3 轮；连续相同画面合并为一张 PNG（来源仍逐条可追溯）
python3 extract_frames.py input.apng -o out/ --plays 3 --merge-same

# 零延时帧的固定有效时长（默认 100ms；原始延迟仍记录在时间表）
python3 extract_frames.py input.gif --zero-delay-ms 100
```

查看全部参数：`python3 extract_frames.py --help`（也可 `python3 -m animframe --help`）。

退出码：`0` 成功；`2` 输入/参数/解析错误（含损坏文件）。

## 输出内容

```
out/
├── 0001.png                # 完整画布 W×H、RGBA；编号与时间表 index 一致
├── 0002.png
├── ...
├── timeline.json           # 完整时间表（源信息、规则、每个输出行及其 sources）
├── timeline.csv            # 每张 PNG 一行的主表（Excel 可直接打开，UTF-8 BOM）
└── timeline_sources.csv    # 每个原始来源片段一行的追溯表（轮次/原帧号/时长/区间）
```

`timeline.json` 每个 `frames[]` 行对应一张 PNG：

- `index` / `file`：输出编号与文件名（`0001.png` ↔ `index=1`）；
- `start_ms_exact` / `end_ms_exact` / `duration_ms_exact`：展开输出时间轴上的
  精确毫秒（分数显示为 `100/3`），另附浮点 `ms` 字段；
- `image.sha256`：PNG 像素（RGBA）哈希；
- `sources[]`：该 PNG 由哪些「轮次 × 原帧」片段构成，每条含
  `source_frame_number`（文件中的原始帧号，1 起）、`loop`（第几轮，0 起）、
  `delay_raw`（如 `delay_cs=10`、`delay_num=1,delay_den=30`）、
  `delay_ms_raw`、`effective_delay_ms`、`zero_delay_substituted`、
  `disposal`、`blend`、`source_interval_ms`（单遍源时间轴区间）、
  `kept_interval_source_ms`（截取交集）等。

合并模式下一行 PNG 的 `sources` 含多个来源；`sources[]` 顶层与
`timeline_sources.csv` 永远保留合并前的全部片段。

## 时间与合成语义（固定规则）

1. **累计时长与切换点**：第 i 帧占据半开区间 `[cum[i], cum[i+1])`。
   时刻恰好等于 `cum[k]`（帧 k 的起点）时，按「进入下一帧」处理，即取帧 k。
2. **零延时**：容器编码延迟换算为 0（GIF `delay_cs=0`；APNG `delay_num=0`，
   或 `delay_den=0` 按规范视为 100）时，统一替换为 `--zero-delay-ms`
   （默认 **100ms**）；原始值与 `zero_delay_substituted=true` 保留在时间表。
3. **截取**：`[--start-ms, --end-ms)` 与各帧区间取交集；首尾切在帧中间时，
   输出 PNG 仍是该帧的完整展平画面，只把该片段的 `duration` 记为交集长度。
   `--end-ms` 省略时取单遍总时长。
4. **播放轮次**：`--plays N` 把截取结果连续展开 N 轮，时间轴连续累加；
   每一轮都从初始透明画布经同一状态机确定性重放，因此**每一轮第一张图与
   单独播放（同样截取）的第一张逐字节一致**。
5. **合并**：`--merge-same` 把展开序列中相邻且展平 RGBA 完全相同的片段
   合并为一张 PNG，时长累加；所有来源在 JSON/CSV 中逐条可追溯，PNG 编号
   与合并后的时间表行一一对应。
6. **展平与 disposal**：所有取帧（顺序遍历、直接定位第 k 帧、CLI 批量）
   共用 `animframe.flatten.Compositor` 同一状态机；`render_at(k)` 只是重放
   到 k，保证连续读取与直接定位同一帧结果逐字节一致。
   - `leave`（GIF 0/1、APNG 0）：帧结果留驻；
   - `background_restore`（GIF 2、APNG 1）：帧矩形恢复为透明黑
     `(0,0,0,0)`（与 APNG 规范、ffmpeg、主流解码器一致）；**全文件完全不透明
     的 GIF** 则按 GIF 规范恢复为逻辑屏幕背景色（LSD 背景索引→全局色表）；
   - `previous_restore`（GIF 3、APNG 2）：帧矩形恢复为合成该帧之前的画布内容；
   - 透明像素（GIF 透明索引 / PNG alpha）按 source-over 处理，alpha=0 不改动
     画布；APNG `blend=SOURCE` 时整区域（含 alpha）替换。

## 损坏输入与成品安全

- 输入文件**只读**；解析/展平/编码全部在内存完成后才写盘。
- 成品先写入输出目录同级的临时暂存目录，全部成功后再原子交换发布；
  旧输出目录先备份、交换成功后删除，失败自动回滚。
- 损坏/截断/CRC 错误的输入会以退出码 2 报错，**原片不被修改，上一次成功
  导出的目录（文件集合与哈希）原样保留**，也不会留下暂存目录。

## 两份可生成小样与核对方式

```sh
python3 samples/make_samples.py     # 生成 samples/assets/ 下 4 个文件 + manifest.json
python3 samples/verify_samples.py    # 118 项自动核对（含可选 ffmpeg 对照）
```

- `sample_restore.gif/.apng`（200×140，5 帧）：检验**局部帧结束后的恢复**——
  局部徽章用 `restore_previous`（结束后还原底景），局部绿补丁用
  `restore_background`（结束后在底景上清出 24×24 透明洞），洞里再有带透明边的
  蓝方块。
- `sample_alpha.gif/.apng`（160×120，5 帧）：检验**半透明叠加与不等时长**——
  APNG 含 alpha=128 的 OVER 绿幕、alpha=96 的橙块、`blend=SOURCE` 的
  alpha=128 紫块（验证 alpha 原样保留）、alpha=64 白高光；延迟包含
  100/250/33⅓（1/30 秒）/0（零延时→100）/120ms；GIF 版用不透明等价配色
  覆盖同样的节奏与零延时。

**跨循环边界的人工核对**（脚本已自动执行，也可手动）：

```sh
python3 extract_frames.py samples/assets/sample_restore.gif -o /tmp/loop2 --plays 2
# 应有 10 张 PNG；0001.png 与 0006.png 逐字节相同，且都等于不带 --plays 的 0001.png
cmp /tmp/loop2/0001.png /tmp/loop2/0006.png && echo "round boundary OK"
python3 - <<'PY'
import json
tl=json.load(open('/tmp/loop2/timeline.json'))
r=tl['frames']
assert r[4]['end_ms_exact']=='500' and r[5]['start_ms_exact']=='500'
assert r[0]['sources'][0]['loop']==0 and r[5]['sources'][0]['loop']==1
print('boundary timeline OK')
PY
```

**只截尾帧一部分的人工核对**：

```sh
# sample_alpha.apng 单遍总时长 1810/3 ms，最后一帧(原帧5)区间 [1450/3, 1810/3)
# --start-ms 570 落在最后一帧内部（570 = 1710/3），省略 --end-ms 取到总时长：
python3 extract_frames.py samples/assets/sample_alpha.apng -o /tmp/full >/dev/null
python3 extract_frames.py samples/assets/sample_alpha.apng -o /tmp/tail --start-ms 570
# 应只有 1 张 0001.png，对应原帧号 5，保留时长恰为 100/3 ms，
# 且画面与整段提取的 0005.png 逐字节相同（时长被截、画面不截）：
cmp /tmp/tail/0001.png /tmp/full/0005.png && echo "tail partial picture OK"
python3 - <<'PY'
import json
tl=json.load(open('/tmp/tail/timeline.json'))
f=tl['frames'][0]
assert len(tl['frames'])==1
assert f['sources'][0]['source_frame_number']==5
assert f['duration_ms_exact']=='100/3', f['duration_ms_exact']
print('tail timeline OK')
PY
```

`python3 samples/verify_samples.py` 会把以上及更多检查（探针像素、ffmpeg
逐帧对照、切换点、帧中切尾、合并追溯、损坏安全、API 一致性、单元测试）
全部跑一遍并打印 PASS/FAIL 汇总；若机器上有 `ffmpeg` 会自动加入独立解码对照，
没有则跳过该项。详见 [`samples/README.md`](samples/README.md)。

## 测试

```sh
python3 -m unittest discover -s tests -v
```

18 个用例覆盖 PNG/LZW 编解码往返、合成状态机（含半透明叠半透明、两种
disposal）、累计时长/边界/截取/轮次/合并排期、CLI 成功路径与损坏输入安全。

## 目录结构

```
animframe/            # 零依赖工具包
  model.py            # Source/RawFrame/Slot/OutputRow 与枚举
  pngcodec.py         # PNG 编解码（全部颜色类型/滤波/Adam7）+ PNG 写出
  gifcodec.py         # GIF 解析/LZW/交错/调色板 + GIF 写出（小样/测试用）
  apngcodec.py        # APNG 解析/fcTL 合成元数据 + APNG 写出
  loader.py           # 魔数分派
  flatten.py          # 播放展平状态机（顺序读取与直接定位共用）
  schedule.py         # 累计时长、截取交集、轮次展开、连续同画面合并
  timeline.py         # timeline.json / CSV 序列化
  exporter.py         # 暂存 + 原子发布 + 旧成品保护
  cli.py / __main__.py
extract_frames.py     # 命令行启动脚本
samples/
  make_samples.py     # 两份小样（GIF+APNG）生成器
  verify_samples.py  # 端到端核对脚本（118 项检查）
  assets/             # 已生成的小样与 manifest.json
  README.md           # 小样与人工核对说明
tests/                # unittest 套件
```

## 作为库使用

```python
from animframe import load_source_file, render_all, build_schedule, export_frames

src = load_source_file("input.gif")          # 损坏会抛 animframe.AnimError
states = render_all(src)                     # 每帧完整画布 RGBA(bytes)
rows, slots, meta = build_schedule(
    src, states, start_ms="100", end_ms="450", plays=1, merge_same=False
)
export_frames(src, rows, slots, meta, "out/")
```

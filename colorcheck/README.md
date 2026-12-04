# colorcheck — 视频色彩核图工具

同一台播放器黑色发灰、另一台肤色偏，怀疑转码时**色彩范围（range）或矩阵
（matrix）标签**填错时，用本工具在本地对**同一帧**做四种解释的对照，
再决定回查哪次转码输出。

只依赖本机 `ffmpeg`/`ffprobe` 与 Python + numpy。核心原则：

- **只解码一次**：ffmpeg 把指定帧解成原始 8 位 YUV 字节，四种
  矩阵/范围解释全部在 Python 侧对同一份画面计算，不重复解码；
- **不套用设备色彩管理**：RGB 由 8 位量化常数直接算出，忽略显示器、
  操作系统的色彩管理差异；
- **不把猜测当确认**：标签缺失或流/帧两层冲突时，不会默默选一个默认值，
  状态标为 `intervention_required`，必须用 sidecar 或命令行显式选择。

## 支持范围

| 项目 | 支持 | 不支持时的行为 |
|---|---|---|
| 容器 | MP4 / MOV | 报错并说明容器原因 |
| 位深 | 8 位 SDR | 10/12 位报具体位深与 pix_fmt，拒绝运行 |
| 像素格式 | planar 4:2:0（`yuv420p`/`yuvj420p`） | NV12、4:2:2、4:4:4 等报具体格式原因 |
| 矩阵解释 | BT.601、BT.709 | 文件声明 BT.2020 等时在报告提示，不冒充正确解释 |
| 范围 | limited（16–235）、full（0–255） | — |

## 安装

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
# ffmpeg / ffprobe 需已在 PATH 中（建议 ffmpeg 6+，在 9.x 上验证）
```

## 快速开始

```bash
# 1. 生成自带已知码值的样片
.venv/bin/python tools/make_samples.py

# 2. 对第 0 帧做四解释对照，带两个探针（像素 + 矩形），并导出单格
.venv/bin/python -m colorcheck.cli samples/generated/sample_709_tagged.mp4 \
    -f 0 --probe 10,10 --probe 0,180,79,269 --singles
```

输出在 `./colorcheck_out/`：

- `*_montage.png`：四宫格（709/limited、709/full、601/limited、601/full），
  canonical 解释带绿色 `[CANONICAL]`；
- `*_<解释>.png`：`--singles` 时导出，**原始分辨率、无缩放**；
- `*_report.json`：机器可读报告（标签、裁决依据、探针读数、截断统计、
  实际采用的每个字段及来源）。

## 命令行参数

```
colorcheck INPUT [-f 帧号] [--matrix {bt601,bt709}] [--range {limited,full}]
                 [--sidecar FILE] [--probe x,y | x0,y0,x1,y1]...
                 [--out-dir DIR] [--base NAME] [--singles]
```

- `-f, --frame`：**显示顺序**帧号（按 PTS 升序，从 0 开始），含 B 帧时
  与解码顺序 n 不同，工具会在报告里注明二者对应关系；
- `--matrix` / `--range`：人工覆盖，优先级最高；
- `--sidecar`：标记文件；缺省时自动查找 `<视频>.colorcheck.json`；
- `--probe`：可重复。像素 `x,y` 输出转换前 Y/Cb/Cr 与四解释 RGB；
  矩形 `x0,y0,x1,y1`（含端点）输出区域统计与截断计数。

退出码：`0` 已确认（标签一致/sidecar/覆盖）；`2` 需人工选择
（四宫格与报告仍产出，但无 canonical）；`3` 输入或参数不支持。

## 标记裁决优先级与“不猜测”

高 → 低：

1. 命令行 `--matrix` / `--range`（状态 `override`）；
2. sidecar 中针对该帧号的条目（`sidecar:frame`）；
3. sidecar 全局 `interpretation`（`sidecar:global`）；
4. 流级与帧级两层标记——**两层都在且一致**才算 `confirmed`；
   只有一层有、或两层冲突，都进入 `intervention_required`。

sidecar 示例（`sample_missing_tags.mp4.colorcheck.json`）：

```json
{
  "_comment": "针对漏写标签的样片给出人工确认的解释",
  "interpretation": { "matrix": "bt709", "range": "limited" },
  "frames": { "0": { "matrix": "bt709", "range": "limited" } }
}
```

## 报告里有什么

- `tags.stream` / `tags.frame`：两层各自的 matrix、range、primaries、
  transfer、chroma_location 原始值与规范值、缺失字段；
- `tags.conflicts` / `tags.missing`：两层冲突与缺失的逐字段说明；
- `interpretation`：最终状态、canonical（可能为 null）、每个字段的
  值/来源/状态/原因、sidecar 路径、标签不自洽提示；
- `grid`：四解释各自的截断像素/分量统计（取整前的 float 越界计数）；
- `probes`：转换前亮度色度读数（含色度样本来源索引、是否落在色度
  共享区边缘、center 对齐时的双线性邻居）与四解释 RGB；
- 报告中的 RGB 与导出 PNG 的像素**同源同值**（同一取整结果）。

## 色度上采样与奇数尺寸

4:2:0 色度平面为 `ceil(W/2) × ceil(H/2)`，奇数宽高的最后一条色度样本
没有右/下邻居，单独处理：

- `left`/`topleft`（H.264 默认）：最近邻复制，亮度 `(x,y)` 取
  色度 `(x//2, y//2)`；
- `center`：亮度偶数像素与色度样本同位直接取样，奇数像素在两个色度
  样本正中 50/50 平均，边缘退化。与教科书双线性参照逐点差 ≤ 1
  （可分离逐级定点取整，确定可复现）。

`chroma_location` 两层都缺失时按 H.264 规范回退 `left`，但报告明确
标注这是回退假设、未经文件确认。

> 注：本机 ffmpeg 的 4:2:0 帧池会把奇数宽高规整为偶数（实测 639×361
> 被改为 638×360，仅 4:4:4 保留奇数尺寸），因此奇数尺寸的边缘对齐由
> `tests/test_pipeline.py` 用合成奇数平面直接覆盖，不依赖视频样片。

## 样片集（tools/make_samples.py）

| 文件 | 真实内容 | 标签 | 用途 |
|---|---|---|---|
| `sample_709_tagged.mp4` | BT.709 limited | 正确 | 基线，应 confirmed |
| `sample_601_tagged.mp4` | BT.601 limited | 正确 | 矩阵对照基线 |
| `sample_fullrange_tagged.mp4` | BT.709 full | 正确 | 全范围（黑得下去） |
| `sample_missing_tags.mp4` | BT.709 limited | 全漏写 | 配合 sidecar / 触发介入 |
| `sample_wrong_matrix.mp4` | BT.709 limited | 标成 601 | 矩阵错标 |
| `sample_wrong_range.mp4` | BT.709 full | 标成 limited | 范围错标（黑位发灰） |

每帧含：全范围 0–255 灰阶（贴近黑白端点）、有限范围 16–235 灰阶、
红/绿/蓝/青/品/黄饱和色块（矩阵选错时色调明显变化）、肤色近似块与
端点块。样片用 x264 **无损**（`-qp 0`）编码，报告里的码值可被测试
精确断言。

## 测试

```bash
.venv/bin/python -m unittest tests.test_pipeline -v
```

覆盖：色彩数学与截断、奇数尺寸/色度共享区边缘（left 与 center）、
标签缺失/单层/两层冲突/覆盖/sidecar、帧显示顺序、探针校验、
不支持容器/位深/像素格式的报错、PNG 与报告像素同源、与 ffmpeg
swscale 的四解释交叉验证（最大差 ≤1）。

## 目录结构

```
colorcheck/          核心包
  color.py           矩阵/范围常数、YUV->RGB、截断统计
  chroma.py          4:2:0 色度上采样（left/center，含奇数尺寸）
  ffmpeg_io.py       ffprobe 标记读取、单帧解码（只解一次）
  interpret.py       两层比对、sidecar、覆盖优先级
  report.py          探针、四宫格拼版、PNG/JSON 导出
  font5x7.py         内嵌点阵字体（无 Pillow 依赖）
  cli.py             命令行入口
tools/make_samples.py 样片生成
tests/test_pipeline.py 测试
```

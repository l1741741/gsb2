# chroma_proof — 小屏广告 JPEG 色度采样本地校样命令

针对“定稿不透明 RGB PNG 在浏览器里红字/蓝线清晰, 转成体积较小的 JPEG 后
边缘向旁边染色”的问题, 提供一个纯本地 Python 校样工具:

- 用本地编码器(Pillow 自带 libjpeg-turbo)以**同一质量**出
  **4:4:4 / 4:2:2 / 4:2:0** 三个版本;
- 报告实际文件大小, 并**直接解析 JPEG 文件 SOF 标记**回读每个分量的
  水平/垂直采样因子(再与 Pillow `layer` 交叉核对), 防止编码器静默换默认配置;
- 按给定像素区域出**逐像素放大对照图**(最近邻 + 像素边界网格, 一格=一个解码像素),
  坐标始终保留在原图坐标系; 奇数宽/高图片的 MCU 填充绝不计入可见区域;
- 出 **Y / Cb / Cr 三路共享量程差异图**, 并可对任意水平/垂直像素线导出
  **原值 / 回读值 / 误差 CSV** 与曲线 SVG;
- 同一选区对比两种交付方式:
  - `whole`: 整张图编码后, 从解码结果按原坐标裁局部;
  - `crop`: 先从原图裁出同一区域, 再把该裁片单独编码;
  - 支持一次给若干个等大、起点只差 1 像素的裁框, 观察染色是否随裁切起点变化;
- 一份作业可包含多张图与各自选区; 单张坏输入(缺失/损坏/不可读)在清单和报告中
  明确标为失败, 统计只计实际成功产出;
- 自带合成校样图: 尽量等亮(Y 相同)但色度不同的 1px 细竖线/细横线、
  一块中性无色的 1× 点阵细字、一张 **121×99 奇数尺寸**主图(含最后一列/行特征)、
  一张 64×48 偶数图, 以及两组只差 1 像素起点的裁框。

所有产物都是本地文件, 不访问网络。

---

## 1. 安装

需要 Python 3.10+(开发验证环境为 Python 3.14 + Pillow 13 + numpy 2)。

```sh
./scripts/setup_venv.sh
# 或手动:
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

之后所有命令用 `.venv/bin/python -m chroma_proof ...`;
若已在系统 Python 装好 `Pillow`、`numpy`, 也可直接 `python3 -m chroma_proof ...`。

仓库根目录还有一个可执行包装器 `./chroma-proof`(自动优先使用 `.venv`),
下面所有命令都可以把 `.venv/bin/python -m chroma_proof` 换成 `./chroma-proof`。
也可以 `pip install -e .` 后使用 `chroma-proof` 命令。

## 2. 30 秒跑完整演示

```sh
./scripts/demo.sh
# 等价于:
./chroma-proof synth --dir samples
./chroma-proof run samples/job.demo.json
```

产物在 `proof_out/demo/`:

- `index.html` — 设计师入口: 全部放大对照图、差异图、像素线曲线、指标表;
- `report.md` — 文字版清单(可贴进工单);
- `manifest.json` — 机器可读全量结果(每个 JPEG 的回读采样因子、字节数、
  每个选框每条链的 Y/Cb/Cr 指标、像素线误差、成败与总计);
- `artifacts/...` — 三个整图 JPEG、每框 6 条链的裁片 JPEG、
  `zoom_pixels.png`、`diff_ycbcr.png`、`lines/*.csv|*.svg`。

在浏览器打开(本仓库的自动化沙箱不能代为打开, 请在你自己的终端执行):

```sh
open proof_out/demo/index.html
```

演示作业里两个最值得先看的现象:

1. `boxes/hshift_0..3`(跨 y=33 绿色细横线、起点 y 差 1):
   4:2:2 的色度 MAE 与 4:4:4 接近, 而 **4:2:0 的 Cb/Cr MAE 跳到 ~20**——
   1px 横线在垂直方向被色度子采样平均, 颜色沿上下方向染色;
2. `boxes/vshift_0..3`(跨 x=12 红色细竖线、起点 x 差 1):
   **4:2:2 的 Cr MAE 就已升到 ~14**(4:4:4 约 4)——1px 竖线在水平方向被
   2×1 子采样稀释; 而 `gray_thin_text` 框里 `crop_*` 三链色度误差恰为 0
   (框内全是中性灰), `whole_*` 却有明显色度误差与彩色镶边——
   因为整图编码时该 16×16 MCU 同块内包含了框外上方的蓝色横线。
   这正是“同一张图、同一选区, 两种交付方式结果不同”的直接证据,
   也说明裁切起点/编码网格对齐会影响边缘染色。

## 3. 命令参考

### 3.1 生成合成样图

```sh
.venv/bin/python -m chroma_proof synth --dir samples
```

生成:

- `samples/chart_odd_121x99.png` — 奇数主图(布局常量见 `chroma_proof/synth.py`);
- `samples/chart_even_64x48.png` — 偶数对照图;
- `samples/broken_not_a_png.png` — 故意损坏的 PNG(坏输入演示);
- `samples/job.demo.json` — 覆盖全部能力的演示作业(含 20 个选框、14 条像素线、
  2 个坏输入)。

### 3.2 执行作业 JSON(主工作流)

```sh
.venv/bin/python -m chroma_proof run path/to/job.json \
  [--out proof_out/myjob] [--quality 82] [--diff-range auto|32]
```

- `--quality` 覆盖作业里的统一质量; 三个采样版本始终共用同一 quality
  (因而量化表相同, 差异只来自色度采样);
- `--diff-range auto`(默认)用**整个作业所有链/分量的全局最大绝对误差**
  向上取整作为共享量程; 也可给固定整数(如 `--diff-range 24`)方便跨作业对比。

### 3.3 单图快捷校样

```sh
.venv/bin/python -m chroma_proof proof 定稿广告.png \
  --box 'redtext=8,46,60,18' \
  --box 'blueblock=8,66,108,18' \
  --box 's0=9,8,14,14' --box 's1=10,8,14,14' \
  --quality 80
```

`--box` 可重复; 格式为 `x,y,w,h` 或 `名称=x,y,w,h`(坐标为原图 0-based 像素,
`w/h` 为半开区域尺寸)。每个框自动加一条中心水平线和一条中心垂直线探测。
输出到 `proof_out/<图片名>/`。

### 3.4 单条像素线查询

```sh
# 水平线 y=12, 沿线 x=10..56(半开)
.venv/bin/python -m chroma_proof line samples/chart_odd_121x99.png \
  --orient h --at 12 --start 10 --end 56 --quality 80
# 垂直线 x=96, 沿线 y=46..93
.venv/bin/python -m chroma_proof line 广告.png --orient v --at 96 --start 46 --end 93
```

输出目录里的 `lines/*.csv` 是宽表: 每个像素一行, 含原图 RGB/YCbCr,
以及三条整图链(`whole_444/422/420`)的回读 Y/Cb/Cr 与误差;
同名 `.svg` 是三分量原值 vs 回读曲线。

### 3.5 只回读某个 JPEG 的采样因子

```sh
.venv/bin/python -m chroma_proof inspect xxx_q80_420.jpg
```

直接打印 SOF 标记、帧尺寸、各分量 `H/V` 采样因子、判定标签和
Pillow `layer` 交叉核对结果。

## 4. 作业 JSON 格式

路径相对于**作业 JSON 所在目录**解析; `output` 同理(也可用 `--out` 覆盖)。

```json
{
  "job": "ad-48609-proof",
  "quality": 80,
  "diff_range": "auto",
  "output": "../proof_out/ad48609",
  "notes": "给设计师的说明(会显示在报告页顶部)",
  "images": [
    {
      "name": "small_screen_ad",
      "path": "ad_final_rgb.png",
      "description": "已定稿不透明 RGB PNG",
      "boxes": [
        {"name": "red_title",  "x": 12, "y": 40, "w": 220, "h": 48},
        {"name": "blue_rule",  "x": 12, "y": 96, "w": 300, "h": 12},
        {"name": "shift_a", "x": 100, "y": 200, "w": 16, "h": 16},
        {"name": "shift_b", "x": 101, "y": 200, "w": 16, "h": 16}
      ],
      "lines": [
        {"name": "line_through_red", "box": "red_title", "orient": "h", "at": 24},
        {"name": "line_through_blue", "box": "blue_rule", "orient": "v", "at": 60}
      ]
    },
    {
      "name": "bad_shot",
      "path": "missing.png",
      "boxes": []
    }
  ]
}
```

字段说明:

- `quality`: 1–100, 三个采样版本共用; 命令行 `--quality` 可覆盖;
- `diff_range`: `"auto"` 或正整数;
- `images[].boxes[]`:
  - `x,y,w,h` 均为**原图坐标**; 允许框到图像边缘(自动记录触及的边);
    部分超出时裁剪到图像内并在清单标 `clipped=true`; 完全无交集或宽高≤0 记该框失败;
  - 同一作业里的等大起点组就是普通的多个 box(如 `shift_a/shift_b`);
- `images[].lines[]` 两种写法:
  - 挂在选框上(推荐, 六种链全部覆盖):
    `{"box": "red_title", "orient": "h|v", "at": <框内本地行/列>,
      "name": "...", "start": <可选沿轴起点>, "end": <可选沿轴终点>}`;
    水平线上 `at` 是本地行(对应原图 `y+at`), 垂直线上 `at` 是本地列(对应原图 `x+at`);
  - 整图级(只对比三种整图链):
    `{"orient":"h","pos":<原图y>,"x0":..,"x1":..}` 或
    `{"orient":"v","pos":<原图x>,"y0":..,"y1":..}`。

## 5. 输出与指标怎么读

每个成功图片:

- `*__whole_444/422/420_q<q>.jpg`: 任务要求的三个整图版本;
  `manifest.json` 的 `images[].encodings[]` 记录每个文件的字节数、
  `sof_marker`、`factor_map_from_file`(从文件解析)、`sampling_label_from_file`
  与 `pillow_layer`。若编码器偷偷用了别的默认配置, 这里会立刻露馅。
- 每个选框目录:
  - `zoom_pixels.png`: 2 行 × 4 列。上排 = 原图 + `whole` 三采样;
    下排 = 同一原图 + `crop` 三采样。每格最近邻放大并叠加像素边界网格;
    标题与标签给出原图坐标区间 `[x,y]–[x+w-1,y+h-1]` 与 `w×h`;
  - `diff_ycbcr.png`: 6 行(六条链)× 3 列(`dY/dCb/dCr`),
    蓝=负误差、白=0、红=正误差, 全部 18 个面板共用色标量程;
    行内给出 MAE、最大误差与边缘色度 MAE;
  - `crop_crop_*_q<q>.jpg`: `crop` 交付方式各自的裁片 JPEG
    (也回读了采样因子与输出尺寸);
  - `lines/`: 像素线 CSV/SVG。
- 选区指标(manifest / report 表格):
  - `MAE Y/Cb/Cr`: 解码回读相对原图的平均绝对误差(JPEG 的 BT.601 全范围
    YCbCr 空间);
  - `max_abs_all_channels`: 三路最大绝对误差;
  - `edge_chroma_mae`: 参考图强边缘像素(任一 RGB 通道相邻差 ≥28)上的
    平均 `(|ΔCb|+|ΔCr|)/2`, 专门量化“边缘往旁边染色”;
  - `output_size`: 解码后可见尺寸, 必须等于框的 `w×h`。
- `totals` 只累加实际完成的输出: 成功/失败图片数、选框数、像素线数、
  实际写出的 JPEG 个数与字节合计。失败图片只出现在错误清单里。

## 6. 方法口径与边界

- 编码/解码均为本机 Pillow 捆绑的 libjpeg-turbo, 无外部服务;
  `subsampling` 显式传 `0/1/2`, 不使用 Pillow 随质量变化的默认子采样。
- 采样因子以自研 SOF 标记解析为准(支持 SOF0/1/2/3), Pillow `layer` 仅作交叉核对。
- YCbCr 采用 JFIF/BT.601 全范围矩阵:
  `Y=0.299R+0.587G+0.114B`;
  `Cb=-0.168736R-0.331264G+0.5B+128`;
  `Cr=0.5R-0.418688G-0.081312B+128`。
- 4:2:2 在这里指 **Y 水平 2×1、Cb/Cr 1×1**; 4:2:0 指 **Y 2×2、Cb/Cr 1×1**
  (libjpeg 标准布局; 不同编码器的色度相位/上采样策略可能不同, 本工具固定用同一编码器,
  隔离采样设置这一个变量)。
- 奇数尺寸: JPEG 内部按 MCU 对齐填充, 但 SOF 帧尺寸与 Pillow 解码数组仍是
  原始 W×H; 所有比较只切可见的 `w×h`, 并有形状断言与测试守护。
- 输入按任务前提为不透明 RGB PNG; 工具对 RGBA(含透明像素)会合成到白底并告警,
  对 P/L 等模式自动转 RGB; 完全无法识别的文件记为该图失败。
- 本工具做的是**校样与量化对比**, 不替设计师选择最终设置; 建议把
  `index.html` 里同框的 zoom/diff 与 CSV 指标连同真实广告图一起评审。
  若要与线上实际编码器(如浏览器/服务端其它 JPEG 库)对齐, 可把对应 JPEG
  放进作业或用 `inspect` 核对其采样因子后再比较。

## 7. 测试

```sh
.venv/bin/python -m unittest discover -s tests -v
```

覆盖: 三种采样写出后从文件回读的因子与标签、奇数尺寸解码不被填充改变、
SOF 解析对坏文件报错、等亮合成色的 Y 一致性、框坐标/裁剪/越界规则、
多图作业的坏输入隔离与统计口径、端到端产物与 HTML 引用完整性、
演示作业的 1px 起点框组与奇数尺寸。

## 目录

```
chroma_proof/
  cli.py        # 命令行: synth/run/proof/line/inspect
  runner.py     # 作业执行、两种交付方式、指标、manifest
  jpegio.py     # 本地编码 + SOF 采样因子回读 + 解码/读图
  color.py      # BT.601 YCbCr、误差/边缘指标、共享量程配色
  viz.py        # 像素放大图、差异总览、像素线 CSV/SVG
  synth.py      # 合成样图与演示作业生成
  report.py     # report.md + index.html
  font5x7.py    # 内置 5x7 点阵字
tests/          # unittest
samples/        # synth 生成的样图与 job.demo.json(可重新生成)
scripts/        # setup_venv.sh / demo.sh
requirements.txt
```

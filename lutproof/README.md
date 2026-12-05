# lutproof —— 本地 3D LUT 校样工具（给美术 / 调色与合成同学）

品牌片的同一套三维 LUT 用在**静帧**和**透明产品图**上时，暗部与浅色边缘
经常对不上。`lutproof` 把这件事变成可核对的本地流程：

- 导入常见文本 **`.cube` 三维 LUT**（颜色格 `LUT_3D_SIZE` + 输入范围
  `DOMAIN_MIN/MAX`）；
- 读取 **8 位 / 16 位 RGB、RGBA PNG**，明确并固定颜色空间约定；
- 按格坐标做三线性插值，格点 / 格边 / 最外层采样一致，越界可选处理方式并计数；
- 支持**串接两张表、顺序可调**，全程 float64 精度，只在输出时量化到 8/16 位；
- 生成**原图 vs 结果同坐标比较图**，并打印 / 输出指定像素的
  **原值 → 格位置 → 插值轨迹 → 输出值**；
- 透明像素按 alpha 正确合成预览，完全透明像素的杂色 RGB 不会显示、也不影响邻居；
- 自带**恒等表、暖调偏色表、通道交换表、仿射偏色表**和**可重建的边界色卡**，
  以及一套数值 / 透明度自检（70 项）与单元测试（25 项）。

**零第三方依赖**：Python 3.9+ 标准库即可（macOS 自带 `/usr/bin/python3` 3.9
或 Homebrew Python 均可）。不需要联网、不需要安装 Pillow / numpy。

---

## 1. 快速开始

在仓库根目录（本 README 的上一级）打开终端：

```sh
# 方式 A：直接用模块（推荐，任何 Python 3.9+）
python3 -m lutproof.cli assets assets        # 生成自带 LUT / 色卡 / 样图到 assets/

# 方式 B：用启动器
./lutproof.sh assets assets

# 可选：安装成全局命令 lutproof
python3 -m pip install -e .
lutproof assets assets
```

生成的演示资产：

```
assets/luts/identity.cube          # 33³ 恒等表
assets/luts/warm-tint-17.cube      # 17³ 暖调偏色表（美术向，非线性曲线）
assets/luts/rb-swap-2.cube         # 2³ R<->B 交换表（仿射、插值精确，核对用）
assets/luts/warm-bias-2.cube       # 2³ 暖偏仿射表（数值核对用）
assets/cards/boundary-card-8.png   # 边界色卡（8 位，98 个色块）
assets/cards/boundary-card-16.png  # 边界色卡（16 位，同一布局）
assets/cards/boundary-card-*.manifest.json  # 每个色块的坐标/矩形/期望码值
assets/samples/still-gradient-16.png        # 16 位 RGB 程序静帧
assets/samples/product-transparent-8.png    # 8 位 RGBA 透明产品图（含浅边/阴影）
assets/samples/product-transparent-16.png   # 同场景 16 位 RGBA
```

跑一张最常用的对照（透明产品图 + 暖调表，并标记三个关键像素）：

```sh
python3 -m lutproof.cli compare \
  assets/samples/product-transparent-16.png \
  --lut assets/luts/warm-tint-17.cube \
  --at 128,140 --at 97,140 --at 128,214 \
  --sheet examples/my-product-compare.png \
  -o examples/my-product-result-16.png \
  --report examples/my-product-report.json
```

打开 `examples/my-product-compare.png`：左原图、右结果，共用坐标尺；
品红十字是 `--at` 指定的像素（两面板同一坐标）；页脚有每个探针的原值 /
格位置 / 输出值摘要，完整浮点轨迹在终端和 JSON 里。

一键复现仓库里的全部示例小样与读数：

```sh
./scripts/demo.sh        # 产物在 examples/（比较图、分级 PNG、探针日志、JSON）
./scripts/verify.sh      # 单元测试 + 70 项自检 + 重建资产
python3 -m lutproof.selftest   # 只跑核对套件，全部通过退出码为 0
```

---

## 2. 当前颜色空间约定（重要，先读这一节）

“暗部 / 浅色边对不上”很多时候不是插值 bug，而是**约定不一致**。本工具明确采用：

1. **PNG 通道 = sRGB 编码码值域**。普通导出的 PNG（无 ICC，或带 `sRGB` 块）
   都按此解释：8 位码值归一化 `v/255`，16 位 `v/65535`。
2. **`.cube` 的格坐标与格输出处于同一个归一化编码域**：
   格输入坐标由 `DOMAIN_MIN/MAX`（缺省 `0 0 0` / `1 1 1`）映射到
   `[0, N-1]` 格索引；格输出值直接作为该域的结果。工具**不在中途插入**
   sRGB EOTF/OETF、gamma 或线性化转换——绝大多数调色 `.cube` 就是直接
   作用于显示编码码值的。
3. **所有串接与插值用 Python `float`（IEEE-754 binary64）**，多张表串接时
   前一张的 float 输出直接喂给后一张，**中途不量化**；只有写出 PNG 时才按
   `--depth 8|16` 做一次 round-half-up 并夹取到满量程。
4. **Alpha 与颜色管线分离**：同深度输出时 alpha 码值逐码值原样保留；
   跨深度（如 16 位输入 → 8 位输出）时 alpha 按同一量化规则转换。
5. 比较图是 8 位 RGB 预览页：原图 / 结果先各自转到 8 位预览码，再按 alpha
   做 source-over 合成到棋盘 / 纯色底。**比较图本身不改变分级输出 PNG**。

> 如果美术手里的 LUT 是为 **Linear / Log** 工作空间制作的，应先在外部完成
> 传递函数转换再用本工具校样；本工具会在终端、JSON 报告和比较图抬头反复
> 写明上述约定，方便在团队里对齐“我们到底在哪个域里读值”。
>
> 若需要把 PNG 的 ICC profile 纳入转换，属于另一个议题；当前版本只读取并
> 记录 `sRGB/gAMA/iCCP` 块的存在（报告 `input.profile`），不做 ICC 变换。

---

## 3. 命令参考

所有命令都用 `python3 -m lutproof.cli <子命令> ...`（或 `./lutproof.sh ...`）。

### 3.1 `info` —— 查看 LUT 规格

```sh
python3 -m lutproof.cli info assets/luts/warm-tint-17.cube
```

打印格尺寸（如 `17 x 17 x 17`）、数据行数、`DOMAIN_MIN/MAX`、
R/G/B 输出范围、标题与解析备注。

### 3.2 `apply` —— 应用一张 / 串接两张表，写出分级 PNG

```sh
python3 -m lutproof.cli apply 输入.png \
  --lut 第一张.cube [--lut 第二张.cube] \
  [--mode clamp|mirror|repeat] \
  [--depth 8|16] \
  [-o 输出.png] \
  [--probe X,Y]... \
  [--report 报告.json] \
  [--sheet 比较图.png] [--bg checker|white|black|gray] [--zoom N]
```

- `--lut` 可重复，**按命令行顺序串接**：先传的先做。交换顺序就是把两个
  `--lut` 对调；两张表不对易时，结果差异会直接出现在输出与比较图里。
- `--depth` 默认与输入位深一致。
- `--probe X,Y`（0 基像素坐标，`x` 列 / `y` 行，可重复）在处理整图的同时
  打印这些像素的完整轨迹。
- `--sheet` 可顺带生成同坐标比较图（探针会自动标在图上）。

### 3.3 `compare` —— 专门出同坐标比较图

参数与 `apply` 的变换参数相同，另需 `--sheet 输出.png`；`--at X,Y` 标记并
核对像素（可重复）；`-o` 可选同时写分级 PNG；`--report` 写 JSON。

比较图包含：标题与颜色空间约定、输入/输出位深与越界模式；左右两个同尺寸
面板（带 X/Y 坐标尺与刻度）；中间顺序箭头；探针十字与 `Pn` 标签；页脚的
链顺序、每阶段越界统计、每个探针的原值→输出码与最后一格位置。

### 3.4 `probe` —— 只核对像素，不写图

```sh
python3 -m lutproof.cli probe assets/cards/boundary-card-8.png \
  --lut assets/luts/warm-bias-2.cube --lut assets/luts/rb-swap-2.cube \
  --at 429,111 --at 190,474
python3 -m lutproof.cli probe ... --at 128,140 --json   # 机器可读完整轨迹
```

人类可读输出对每个像素给出：输入原始码值（含 alpha）→ 每张表每通道的
归一化输入、连续格坐标 `u_raw`、越界侧、越界处理后的落点 `u_used`、
下格索引 `i0`、向上权重 `f`、格单元下角索引与三权重、8 个角点（JSON）、
float64 插值输出 → 末端量化码值与 alpha。

### 3.5 `assets` / `selftest`

```sh
python3 -m lutproof.cli assets [目录]     # 默认重建仓库 assets/
python3 -m lutproof.cli selftest [--keep 目录]
```

---

## 4. 采样与越界语义（核对要点）

设某通道归一化颜色为 `x`，LUT 边长 `N`、域 `[dmin,dmax]`：

```
u_raw = (x - dmin) / (dmax - dmin) * (N - 1)     # 连续格坐标（格点 u 为整数）
```

- **格点**：`u=i` 时权重为 0，结果严格等于该节点数据；
- **格边**：一个坐标在格点、另外两个在格间，等价于沿该边的一维线性插值；
- **最外层**：`u=0` 取 `(0,*,*)` 角点；`u=N-1` 取下格 `N-2`、权重 1，
  与直接读最外层节点完全一致（不会出现边界双采样不一致）。
- **越界统计**：像素任一通道 `x<dmin` 或 `x>dmax` 即记 1 个越界像素；
  另统计通道越界次数与 R/G/B 各自低/高次数。串接时**每张表各自统计**
  （前一张的 float 输出可能超出下一张域，这在 JSON 的 `stage_stats` 里可见）。
- **越界处理** `--mode`：
  - `clamp`（默认，行业常见）：夹到 `[0,N-1]`，即沿用最外层格值；
  - `mirror`：在域边界三角反射（周期 `2(N-1)` 格距）；
  - `repeat`：按一个域宽（`N-1` 格距）周期重复。

---

## 5. 支持的 LUT 格式与排列

当前完整支持 **Adobe Cube 文本三维 LUT**（`.cube`；扩展名是 `.txt/.lut`
但内容为 cube 文本也会尝试解析）：

- 注释以 `#` 开头；`TITLE "..."`；
- `LUT_3D_SIZE N`（必填，缺失时若数据行数是完全立方数会推断并备注）；
- `DOMAIN_MIN r g b` / `DOMAIN_MAX r g b`（也接受
  `LUT_3D_INPUT_RANGE min max`）；
- 数据行每行 3 个浮点数（输出 R G B），共 `N³` 行；
- **排列：R 变化最快，G 次之，B 最慢**，即第 `k` 行对应
  `k = (ib*N + ig)*N + ir`——与 Adobe / DaVinci / Nuke 的通用约定一致。

写出的内置表也严格按此顺序，可用任意主流 LUT 工具或本工具 `info` 复核。
一维 LUT（`LUT_1D_SIZE`）会给出明确报错；`.3dl` / `.csp` / 二进制 LUT
当前不支持，可先在 Resolve / 导出工具里转成 `.cube`。

PNG 支持：非隔行、位深 8/16、颜色类型 2（RGB）/6（RGBA）；
解码器实现了 PNG 全部五种行滤波（None/Sub/Up/Average/Paeth，含 16 位
按字节滤波），已用手工构造的滤波文件与 macOS `sips` 交叉验证。
Adam7 隔行 PNG、灰度 / 调色板 PNG 会给出清晰错误，请先导出为 RGB/RGBA。

---

## 6. 透明度与“不影响邻居”的具体保证

- LUT 颜色变换是**逐像素、无空间算子**的，不存在邻域混合，因此一个像素
  读到的值只取决于它自己的 RGB；自检里专门验证了“单像素调用”与“大图中
  同像素”结果一致。
- Alpha 通道不参与 LUT 插值，也不被颜色运算修改（同深度逐码值保留）。
- 比较图合成时，`alpha=0` 的像素直接取棋盘 / 底色，**其 RGB（常见导出
  残留的黑、或极端情况下的杂色）不会被画出来**；半透明像素按
  `out = src*a + bg*(1-a)`（整数舍入）做 source-over。自检用
  “alpha=0 且 RGB=品红/绿色杂色”的图验证了合成结果严格等于棋盘色。
- 对透明产品图，建议把探针打在三类位置核对：**瓶身不透明区**、
  **抗锯齿浅色边**（alpha 介于 0/满之间且 RGB 偏亮）、**柔和阴影**
  （低 alpha 深色）。`examples/probes/product-warm-swap-AB.txt` 里
  `(97,140)` 就是浅色边、`(128,214)` 是阴影。

---

## 7. 串接顺序与“交换两张不对易表”的对照方法

1. 用相同输入分别跑两条链，仅调换 `--lut` 顺序，各出一张 `compare` 图与
   JSON，例如仓库示例的 `card-chain-AB.png`（`warm-bias → rb-swap`）与
   `card-chain-BA.png`（`rb-swap → warm-bias`）。
2. 打开两张比较图的右面板：颜色分布 / 背景冷暖 / 棱色排列明显不同即说明
   两表不对易、顺序在你们的管线里必须固定。
3. 用同一组 `--at` 探针比较 JSON 里的 `output_rgb_codes`。仓库示例在
   色卡 `(429,111)`（原色 `(153,0,0)`）上：
   - `warm-bias→rb-swap`：输出 8 位 `(5, 0, 150)`；
   - `rb-swap→warm-bias`：输出 8 位 `(13, 0, 135)`。
   自检套件对这两条链的 4 个 RGBA 像素做了逐码值解析期望核对，全部一致。

精度说明：串接中间结果是 float64；例如仿射表 + 置换表的复合在数学上精确，
CLI 落盘为 16 位后与解析公式的量化结果**逐码值相等**（见
`examples/selftest-output.txt` 中第 7 节）。

---

## 8. 自带资产与边界色卡怎么用 / 怎么重建

- `boundary-card-{8,16}.png` 是一张“立方体边界展开式”色卡：
  - 三条过原点的棱（R/G/B 轴，各 6 个格点）；
  - 两个最外层表面 `B=0` 与 `B=1` 的 6×6 格网（共 72 块）；
  - 8 个外角落点。合计 **98 个色块**。
  - 每块颜色就是格坐标 `K/(N-1)`（`N=6`，步长对 255 与 65535 都整除：
    8 位步长 51、16 位步长 13107），所以色块中心像素码值可逐码核对。
  - 同名 `.manifest.json` 给出每个色块的 `id / section / lattice_index /
    coord_norm / rect / center / expected_codes`；自检会回读 PNG 中心并
    与 manifest 比对（8 位与 16 位各 98 块全部一致）。
- 重建：`python3 scripts/make_fixtures.py assets`（或
  `python3 -m lutproof.cli assets assets`）。生成过程纯代码、无随机数，
  两次重建内容稳定。
- 推荐核对流程：对色卡分别跑 `identity.cube`（结果应与色卡逐块一致）、
  任意美术表（格点色块应读到该表对应节点值）、以及 `--mode` 三种越界处理
  （可临时构造带 `DOMAIN_MIN/MAX` 的表或用 API 喂超域颜色）。

---

## 9. 验证与证据

```sh
python3 -m unittest discover -s tests     # 25 个单元测试（PNG 滤波/往返、cube、插值、CLI）
python3 -m lutproof.selftest              # 70 项端到端/数值/透明度核对
./scripts/verify.sh                       # 上面两者 + 重建资产，一条龙
```

最近一次运行的完整输出保存在 `examples/selftest-output.txt`
（`通过 70，失败 0`）。关键硬性核对包括：

- ★ 恒等表 + 9×2 个精选 16 位 RGBA 像素（含 `0/1/边界码/全量程` 与
  `alpha=0` 杂色 RGB）经 CLI 落盘回读，**码值与输入逐码值完全一致**；
  8 位全 256 码值往返同样一致；16→8 量化符合 round-half-up 公式；
- 4 张内置表的全部格点采样 == 节点值（warm-tint 4913 点等）；
- 格边中点、最外层角点、越界 clamp/mirror/repeat 落点与统计；
- 两条串接顺序的解析复合数值与 16 位输出逐码值一致、alpha 原样；
- AB/BA 比较图字节不同；完全透明杂色像素不污染棋盘预览；
- 98×2 个色卡色块中心码值与 manifest 一致；
- 写出的 PNG 经 macOS `sips` 与 `file` 外部识别为合法 8/16 位 RGB/RGBA。

`examples/` 下另有一套已生成的小样（`compare/` 比较图、`out/` 分级 PNG、
`probes/*.txt` 像素读数、`*.json` 完整报告、`selftest-output.txt`）。

---

## 10. 给美术的日常工作流建议

1. 把品牌片实际使用的 `.cube`（可两张）放进一个目录，用
   `python3 -m lutproof.cli info 表.cube` 确认格数与输入范围。
2. 对**静帧**和**透明产品图**分别跑 `compare`，链顺序按成片管线的真实顺序
   传入；`--at` 优先点：最暗部、最亮高光、产品浅色边、阴影、半透明边缘。
3. 打开比较图先看左右整体色调与边缘（棋盘底能暴露透明边的色差 /  halo）；
   再看页脚 / JSON 里每个探针的 `原值 → 格位置 → 输出`，确认读到的就是
   预期格点 / 插值。
4. 若静帧与产品图在同一像素语义下仍不一致，优先排查：输入 PNG 位深 /
   是否带 ICC / 导出时是否做过 premultiply 或 gamma；本工具的报告抬头
   与 JSON `color_space_convention` 可直接贴给管线 / 程序同学对齐约定。
5. 大尺寸图（如 4K）纯 Python 插值会慢一些；校样阶段建议先裁出关键小样
   （几百像素），或用 `--zoom` 放大比较图标记；工具的 API 也支持后续接
   numpy 加速而不改变语义。

---

## 11. 目录结构

```
lutproof/                  # Python 包（零第三方依赖）
  __init__.py              # 约定与常量
  pngcodec.py              # PNG 读写（8/16 位 RGB/RGBA，五种滤波）
  lut.py                   # .cube 解析/写出、内置表构造
  colorconv.py             # 归一化与末端量化
  interp.py                # 格坐标映射、三线性采样、越界统计、串接
  draw.py                  # 8 位画布/图元/棋盘合成/十字标记
  font5x7.py               # 内置 5x7 点阵字体
  compare.py               # 原图/结果同坐标比较图排版
  fixtures.py              # 内置 LUT/边界色卡/样图的确定性生成
  pipeline.py              # 读图→串接→量化→写盘→探针/报告
  cli.py                   # 命令行入口
  selftest.py              # 70 项核对套件
  README.md                 # 本文件
tests/                     # 25 个 unittest
scripts/make_fixtures.py   # 重建 assets/
scripts/verify.sh          # 测试+自检+重建
scripts/demo.sh            # 生成 examples/ 全套小样
assets/                    # 自带 LUT、色卡+manifest、样图（可重建）
examples/                  # 已生成的示例比较图/结果/读数/自检日志
lutproof.sh                # 命令行启动器
pyproject.toml             # 可选 pip install -e .（提供 lutproof 命令）
requirements.txt           # 说明：无第三方依赖
```

## 许可

内部校样工具，随任务仓库提供；内置字体为自绘 5×7 点阵字形，全部代码为
本仓库原创。

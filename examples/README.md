# examples/ —— lutproof 示例校样产物

由 `./scripts/demo.sh` 用 `assets/` 里的确定性资产重新生成；全部为真实 CLI
运行产物，可直接打开查看，也可用 `python3 -m lutproof.cli probe ...` 复算。

## compare/ —— 原图 vs 结果同坐标比较图（8 位 RGB PNG）

| 文件 | 输入 | 链顺序（左→右应用） | 看点 |
|---|---|---|---|
| `still-identity.png` | `samples/still-gradient-16.png`（16 位 RGB） | `identity.cube`（33³） | 左右应完全一致；P0 `(192,128)` 落在格点 `u=(16,16,16)`，16 位码值逐值不变 |
| `product-warm.png` | `samples/product-transparent-16.png`（16 位 RGBA） | `warm-tint-17.cube` | 暖调偏色；棋盘底上透明边缘与浅色 rim 的合成 |
| `product-warm-swap-AB.png` | 同上 | `warm-tint-17.cube` → `rb-swap-2.cube` | 串接 + 通道交换后瓶身偏冷蓝、瓶盖偏红；alpha 不变 |
| `card-chain-AB.png` | `cards/boundary-card-8.png` | `warm-bias-2.cube` → `rb-swap-2.cube` | 边界色卡串接 A→B；探针数值见下 |
| `card-chain-BA.png` | 同上 | `rb-swap-2.cube` → `warm-bias-2.cube` | 仅交换顺序；与 AB 右面板明显不同（两表不对易） |

比较图中品红十字 `Pn` 对应命令行 `--at` 坐标（两面板同一坐标）；页脚有
链顺序、每阶段越界统计与探针读数摘要。

## out/ —— 分级结果 PNG

- `identity-still16.png`：16 位静帧经恒等表、输出 16 位（像素码值与输入一致）。
- `still-identity16.png`：同上链路的 compare 附带输出。
- `product-warm-tint-16.png`：产品图 + 暖调表，16 位 RGBA，alpha 原样。
- `product-chain-AB-16.png`：产品图串接 AB，16 位 RGBA。
- `card-chain-AB.png` / `card-chain-BA.png`：边界色卡两种串接顺序的 8 位结果。

## probes/ 与 *.json —— 像素读数与完整报告

- `probes/*.txt`：人类可读的探针轨迹（原值码值、每通道格坐标/索引/权重、
  float64 输出、末端量化码值与 alpha），由 demo 命令的终端输出保存。
- `identity-still16.json`、`product-warm.json`、`product-chain-AB.json`、
  `card-chain-AB.json`、`card-chain-BA.json`：机器可读完整报告
  （颜色空间约定、输入 profile、链顺序、每阶段统计、每探针逐通道轨迹与 8 角点）。
- `selftest-output.txt`：`python3 -m lutproof.selftest` 完整输出，
  最近一次为 **通过 70，失败 0**。
- `demo-run.log`：`./scripts/demo.sh` 的完整运行日志（`.log` 被 git 忽略，
  仅本地留存）。

## 关键数值对照（边界色卡探针，8 位输出）

色卡 `(429,111)` 是 R 棱第 4 块，输入 `(153,0,0)`（归一化 0.6）：

| 链顺序 | 输出 RGB（8 位码） | 解析核对 |
|---|---|---|
| `warm-bias → rb-swap`（AB） | `(5, 0, 150)` | warm-bias：`(0.59,0,0.02)`；交换：`(0.02,0,0.59)` → 量化 |
| `rb-swap → warm-bias`（BA） | `(13, 0, 135)` | 交换：`(0,0,0.6)`；warm-bias：`(0.05,0,0.53)` → 量化 |

同坐标两顺序结果不同，正是“交换两张不对易表应在对照中被看出来”的实例；
`lutproof/selftest.py` 第 6/7 节对这些数值与 alpha 做了逐码值断言。

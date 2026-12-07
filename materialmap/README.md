# materialmap — 材质标记图修复工具

关卡贴图里的材质标记图按纯色区分金属、木料、布面等材质，每个颜色在项目色表里
对应一个编号。绘图软件导出时的缩放会在边缘产生大量不在色表里的混合色。本工具
在本地把**能确定**的像素还原成材质编号，把**证据冲突、无法确定**的位置单独标出
交给美术，全程零第三方依赖（只用 Python 标准库，自带 PNG 编解码）。

## 运行要求

- Python 3.10 或更高（开发与验证使用 3.14）
- 无需安装任何第三方包，无需联网

## 快速开始

```sh
# 1. 生成自带样图（双色斜边 + 一像素合法饰条 + 三色挤角）
python3 -m materialmap make-sample --out-dir sample_assets

# 2. 修复：输出编号图、颜色校样、存疑遮罩和报告
python3 -m materialmap repair \
    sample_assets/sample_scaled.png \
    sample_assets/sample_palette.json \
    --out-dir out --prefix level

# 3. 查看每类材质的像素占用量（不写文件）
python3 -m materialmap stats sample_assets/sample_scaled.png sample_assets/sample_palette.json

# 4. 查看指定坐标的编号 / 状态 / 存疑原因
python3 -m materialmap probe sample_assets/sample_scaled.png sample_assets/sample_palette.json 14,2 15,15

# 5. 美术为存疑坐标指定编号后重新导出
python3 -m materialmap apply \
    sample_assets/sample_scaled.png \
    sample_assets/sample_palette.json \
    assignments.json \
    --out-dir out --prefix level
```

`repair` / `stats` / `probe` / `apply` 都接受 RGB 或 RGBA 的 PNG（8/16 位均可，
16 位取高字节归一化）。

## 色表格式

JSON，支持对象或数组两种形态；颜色支持 `#rrggbb` / `#rgb` 或 `[r,g,b]`：

```json
{
  "background_id": 0,
  "materials": [
    {"id": 0, "name": "background", "rgb": [40, 40, 48]},
    {"id": 1, "name": "metal",      "rgb": "#dc3c3c"},
    {"id": 2, "name": "wood",       "rgb": "#5aaa46"},
    {"id": 3, "name": "fabric",     "rgb": "#466edc"},
    {"id": 4, "name": "trim",       "rgb": "#f0c828"}
  ]
}
```

颜色与编号都必须唯一；完全透明的像素统一记为 `background_id`。

## 判定管线

1. **精确匹配（最终结论，绝不改判）**
   - 完全透明（alpha=0）→ 背景编号；
   - RGB 精确命中色表 → 保留原编号。
   - 一像素宽的合法饰条正是靠这一步通长保留：精确像素永远不会被后续邻域投票
     覆盖，哪怕周围都是别的材质。
2. **颜色距离**：对每个非法像素测量到各色表颜色的距离。最近材质同时满足
   “足够近”且“明显比第二近更近”时自动收回；否则进入仲裁。颜色结论还要过一道
   **冻结邻域确认门**——最近材质在周围精确像素里几乎没有支持时（典型的三色
   挤角混合色），不凭颜色单判，移交仲裁，避免混合色碰巧像某个远处材质而误判。
3. **邻域 + 边走向仲裁**（多轮，半径可配，逆距离加权投票）：
   - 用两个候选材质的加权质心确定边界法线，判断像素落在边的哪一半空间；
   - 干净两边上的 50/50 对称点，邻域支持差距足够大时按支持高的一侧定，完全
     平局时按可配置的色表约定确定性打破（接缝偏差不超过 1px）；
   - 当最近两色之外的第三材质在窗口里占显著比例、而两个候选色合起来不占多数时，
     判定为三色挤角，证据冲突 → 留待美术处理。

## 输出产物（`--out-dir/--prefix`）

| 文件 | 内容 |
| --- | --- |
| `<prefix>.ids.png` | 无插值编号图（灰度，像素值=材质编号，255=存疑） |
| `<prefix>.ids.indexed.png` | 同编号图的索引 PNG（索引=编号，调色板=材质色，背景项透明） |
| `<prefix>.proof.png` | 可见颜色校样：已定像素用材质色，存疑像素用醒目标记色（默认品红） |
| `<prefix>.pending_mask.png` | 存疑遮罩：存疑处白，其余黑 |
| `<prefix>.pending.csv` | 存疑坐标、原色、原因、最近/次近材质及距离，末列 `assigned_id` 留空给美术填 |
| `<prefix>.report.json` | 每类占用量、各状态计数、自动/人工/未决数量、所用门槛、全部存疑明细 |

报告里的三类计数：`automatic_changes`（自动改动）、`manual_changes`（人工改动）、
`still_pending`（仍未决定），以及 `exact_kept`（精确保留）与
`transparent_as_background`（透明记背景）。

## 人工指派格式

JSON：

```json
{"assignments": [{"x": 15, "y": 15, "id": 3}, {"x": 17, "y": 14, "id": 1}]}
```

或直接在导出的 `pending.csv` 里填 `assigned_id` 列后把该 CSV 传给 `apply`。
指派给已是定论的坐标会被跳过并计入 `already_decided`；编号不在色表或坐标越界
会报错。仍有存疑时 `apply` 返回退出码 2，加 `--allow-pending` 可返回 0。
`--from-report` 可复用上次报告里的门槛配置，命令行显式传入的门槛优先级更高。

## 可配置门槛

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--distance-threshold` | 90 | 仍可收回的最大 RGB 距离 |
| `--margin-threshold` | 24 | 最近材质须领先次近材质的距离差 |
| `--neighborhood-radius` | 2 | 仲裁窗口的切比雪夫半径（1=3×3） |
| `--support-threshold` | 1.5 | 自动定案所需的最小加权支持 |
| `--dominance-ratio` | 1.5 | 赢家支持相对次家的支配倍数 |
| `--foreign-fraction` | 0.35 | 容忍的异材质邻域比例 / 挤角否决阈值 |
| `--tie-margin` | 1.0 | 能分开 50/50 边点的最小支持差 |
| `--tie-break` | lower-id | 完全平局约定：lower-id / higher-id / pending |
| `--max-rounds` | 4 | 邻域仲裁轮数 |
| `--metric` | euclidean | RGB 距离：euclidean / manhattan |

## 设计边界

- 缩放已经抹掉的细材料带不会被凭空补回；但保留下来的合法细线（哪怕只有一像素
  宽、通长）会被精确保留，不会因为周围像素更多而被抹成旁边的材质。
- 工具只在颜色、局部邻域和边走向提供的证据上下结论；证据冲突时宁可留待人工，
  也不猜测。
- 不支持 Adam7 隔行 PNG；遇到会明确报错。

## 测试

```sh
./run_tests.sh
# 或
python3 -m unittest discover -s tests -v
```

测试覆盖 PNG 编解码往返、色表校验、精确/透明处理、一像素细线保护、距离收回、
三色挤角留待选、人工指派全流程，以及自带样图的契约点和 CLI 端到端冒烟。

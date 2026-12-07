# 规则高程格等高线检查器（TypeScript）

从一张规则高程格导出坡地等高线，附带浏览器预览、SVG 出图和逐条线的坐标清单。
面向“用调好的等高间距检查地形”的场景：两个山包之间的鞍点是否把环连成一圈、
小水洼为什么开口、恰好同高的边归哪一侧，都能在预览里点格查看并复核。

## 快速开始

```sh
npm install          # 只装 TypeScript 和 Node 类型（用于类型检查）
npm test             # 25 个测试，覆盖 5 条需求
npm run preview      # 生成浏览器包并起本地服务，打开 http://127.0.0.1:4174/preview/
npm run cli -- --job examples/jobs/saddle-fixture.json --out examples/output
```

`npm run build:preview` 会先执行 `build-preview.mjs`：用 Node 内置的
`stripTypeScriptTypes` 把 `src/*.ts` 与 `examples/fixture-saddle.ts` 生成到
`preview/lib/*.js`。TypeScript 是唯一源码，浏览器包不手改。

## 输入

一个声明式 job（JSON，便于存盘、diff 和复跑）：

```json
{
  "grid": {
    "columns": 8, "rows": 8,
    "spacingX": 1, "spacingY": 1,
    "originX": 0, "originY": 0,
    "missingMarker": -9999,
    "values": [[...], ...]
  },
  "levels": [5, 6]
}
```

- `values` 可以按行嵌套，也可以是一维行主序；`missingMarker` 命中或直接写
  `null` 的节点视为缺数据。
- 等值高度支持三种写法（可混用，取并集、去重、升序）：
  - 显式列表 `"levels": [4, 5, 6]`
  - 起点+间距+个数 `"levelStart": 4, "levelStep": 1, "levelCount": 4`
  - 起点+间距+止值 `"levelStart": 0, "levelStep": 2.5, "levelStop": 7`
  - 计数用索引运算，浮点步长不会因累积误差少一层。
- **唯一地面坐标**：节点 `(c,r)` 固定是
  `(originX + c*spacingX, originY + r*spacingY)`，行 0 在北（y 小），列向东。
  预览、SVG、CSV、JSON 全部用这一套坐标，导出不做翻转。

## 算法约定

**跨格对齐、无双线。** 每条栅格边有规范边键（横边 `H<行>:<列>`，纵边
`V<列>:<行>`，列/行取较小端）和规范插值方向。相邻两格都从同一个
`crossingForEdge` 取交点，得到逐位相同的坐标；线图直接按边键连边，同一条边
只有一条线。导出里的 `edgeKeys` 可逐点核对。

**鞍形格由格内高度解释。** 四角掩码 5/10 时比较中心均值与等值：均值 ≥ 等值
→ 高角经中心连通；否则高角被中心分开。选中该格时，预览会给出
`TL=7 TR=4 BR=7 BL=4，中心均值 5.5` 并写明“高角经中心连通/被中心分开”。

**等于即高侧（顶点与平边同一归属）。** 高度恰等于等值的节点算作高侧：
- 两端都等于等值的边全边归高侧，不产生交点，因此等高线绝不沿平边跑，也不会
  在共享边上出现第二条线；
- 插值若恰好落在等值节点，交点按 `TIE_EPSILON = 1e-6` 的边比例挤向低于等值
  的邻点，几何上保持在边内部，不产生零长线段；
- 孤立尖点（四邻都更低、本身恰等于等值）会收成一个无地面面积的微环，单独记
  为“孤立点”，不计入闭环。

**只有真正闭合的线算闭环。** 连通分量没有度 1 的交点才是环；否则是开路，
并在每条线记录里写明结束原因：
- `grid-edge`，附 `north/east/south/west`；
- `missing-data`，附缺数据格的 `column/row`。

**可复跑、可核对编号。** 所有线在全部层追踪完后统一按
`(等值, 起点 x, 起点 y, 起点边键, 点数)` 排序编号；同输入重跑，编号、格内连线
与交点坐标逐位一致（测试与逐字节比对都覆盖）。

## 预览

`preview/index.html`（无框架、无远程资源）提供：

- 高程格底色 + 数值、格网、边交点、格内线段、缺数据斜纹块；
- 每层一张标签，点标签可叠放两层做相邻等值对比；
- 点格选中：显示四角 TL/TR/BR/BL、中心均值、平边、逐等值的连线说明与鞍形
  解释；Shift 点相邻格会同时选中两格，并自动取出夹住该格中心均值的两个相邻
  等值叠放显示，逐格核对环如何合并或分开；
- 开关：高程格 / 格网 / 边交点 / 结束原因 / 交点标记；
- 等值输入：起点+间距+个数、逗号分隔列表、重算、载入人工示例；
- 导出：SVG、坐标清单 CSV、完整分析 JSON、当前输入 job JSON。

## 导出

| 文件 | 内容 |
| --- | --- |
| `<job>.svg` | 每层一色的等高线；闭环实线、开口虚线 + 菱形端点 + 原因标签；缺数据格斜纹；图首注释记录坐标约定 |
| `<job>.lines.csv` | 头两行声明坐标系统，之后每行一个交点：`line_id,level,closed,status,status_text,vertex_index,x,y,edge_key` |
| `<job>.analysis.json` | 输入回显、坐标系统、逐线记录、逐层逐格的掩码/中心/平边/交点/连线/解释、警告汇总 |

坐标格式统一为最多 6 位小数并去尾零，同一输入两次运行产物逐字节相同。

## 人工示例

`examples/jobs/saddle-fixture.json`（8×8，1 m 间距）：

- 两个对角隆起（峰值 9），中间夹一个鞍形格 (3,3)，四角 `TL=7 TR=4 BR=7 BL=4`；
- 相邻等值 **5** 与 **6** 正好把中心均值 5.5 分在两侧：
  - 等值 5：高角经中心连通，两个隆起合成 **1 个闭环**；
  - 等值 6：高角被分开，变成 **2 个闭环**；
- 节点 (5,4)、(6,4) 恰为 6.0，形成一条恰好同高的平边；
- 节点 (0,5)、(1,5)、(0,6)、(1,6) 为缺数据块，穿越该处的线保持开口并标原因。

`examples/output/` 是同一 job 的 SVG/CSV/JSON 产物，可用来对照。

## 目录

```
contour/
  src/
    grid.ts      高程格模型、坐标约定、输入校验、等值解析
    squares.ts   边键、规范交点、格分类、鞍形解歧、平边与说明文字
    trace.ts     线图、连通分量、闭环/开路判定、结束原因
    contour.ts   逐层分析、稳定编号、汇总与警告
    export.ts    SVG、逐线坐标、完整分析文档
    job.ts       job JSON -> 结果（CLI 与浏览器共用）
    cli.ts       命令行：--job --out --svg/--csv/--json --print-json
  examples/
    fixture-saddle.ts   人工高程格（预览与测试共用）
    jobs/               可复跑的 job JSON
    output/             示例产物
  preview/              浏览器预览（lib/ 由 build-preview.mjs 生成）
  tests/                提取算法与预览接线测试
```

## 验证

```sh
npm test        # node:test，25 个用例
npm run typecheck
```

测试覆盖：输入与等值解析、共享边交点逐位一致且无重复线段、鞍形格由高度解歧、
示例格 5→6 合环/分环、图边与缺数据开口及原因、等于即高侧（顶点/平边/孤立点）、
SVG/CSV/JSON 内容与确定性、预览启动/改层/选格/对比标签。

浏览器预览的视觉检查仍需人工：`npm run preview` 后打开页面，
点 (3,3) 格，Shift 再点相邻的 (4,3)，预览会自动叠放夹住中心均值 5.5 的等值 5 与 6，
应看到 1 圈合并 ↔ 2 圈分开。

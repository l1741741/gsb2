# Route Lab · 本地矢量路线样张生成器

面向「四季街区示意图」的白天/夜里、色觉异常友好对照工具。核心问题不是改整张图，而是保证**相邻路线在交叉点与共享路段上仍可分清**：

- 读取路线几何、既定（受保护）颜色、允许的「线形 × 标记」组合，标出全部重叠；
- 区分**真正的共享路段**（沿一段距离共行，需沿线看出各线归属）与**只在一点相交**；
- 切换昼/夜背景与多种色觉模拟时，对照**同一处几何、同一套线形/标记与同一图例**；
- 把当前方案导出为 SVG 与冲突清单；满足不了的交叉点/近线**保留为问题**，**不自动改动受保护颜色**；
- 自带三个本地样例，覆盖「共享后分流」「两条极相近线」「缩放可辨识性」。

零第三方运行时依赖（仅 Node 内置模块 + 浏览器原生 SVG/Canvas 之外的 DOM API），Node ≥ 20。

## 快速开始

```sh
cd route-lab

npm test          # node --test：37 个几何/色觉/分析/SVG 测试
npm run demo      # 启动静态服务器 http://127.0.0.1:4180 ，浏览器打开 /demo/
npm run check     # 命令行批量分析 data/*.json，导出 SVG + 冲突清单到 dist/
```

> 页面必须经 `npm run demo` 的 http 服务打开（样例用 `fetch` 读取本地 JSON；直接双击 `demo/index.html` 的 `file://` 会被浏览器拦截）。
> 也可以直接把任意符合数据契约的 JSON 拖进页面，或用左上角「导入本地路线 JSON」。

`npm run check` 产物（`dist/` 已被仓库 `.gitignore` 忽略）：

- `<sample>.day.svg` / `<sample>.night.svg`：当前推荐方案在昼/夜背景下的独立矢量样张；
- `<sample>.compare.svg`：**2×2 对照页**（白天·正常 / 白天·绿色盲 / 夜里·正常 / 夜里·绿色盲），四个面板同一几何、同一方案、同一图例，色盲面板内嵌 Machado 模拟矩阵滤镜；
- `<sample>.conflicts.json`：结构化冲突清单（含走廊、交点、近线、缩放像素检查、全部 finding）；
- `<sample>.conflicts.md` 与汇总 `conflicts.md`：可读清单。

## 界面工作流

左栏依次为：样例与场景焦点 → 对照条件（昼/夜、5 种视觉模拟、2×2 并排）→ 方案开关与每条路线的允许组合下拉 → 相机缩放 → 导出。
中间是 SVG 样张：滚轮以光标为中心缩放、拖拽平移；点击右侧问题卡片或图中的虚线交点环，相机自动定位并加黄色高亮环。
右栏是实时冲突清单（按严重度/状态排序）与缩放像素核验卡；带「应用推荐线形」「开启车道分离/光晕」快捷修复按钮。

「应用推荐线形/标记」只在每条路线声明的 `allowedCombos` 内为所有路线分配**互不相同**的组合（贪心 + 回溯，无解返回 `null` 并保留 `style-not-allowed` 问题），**全程不读写路线颜色**。

## 样例

| 文件 | 场景 | 关键构造 |
| --- | --- | --- |
| `data/four-seasons.json` | 四季街区综合样例 | 春/夏/秋/冬四条 `protectedColor` 季节色；夏(红)与秋(橙)共享 340 单位中央走廊后北/南分流；春(绿)与冬(蓝)中线间距仅 5 单位平行 610；y=150、y=600 各有一组相隔 5 单位的相邻交点 |
| `data/shared-split.json` | 共享后分流（聚焦） | 甲/乙共享 400 单位走廊（初始同为 `dashed-square` 以暴露问题），中段丙线垂直穿过形成三路线交点，端点分别北/南分流 |
| `data/close-pair.json` | 两条极相近线（聚焦） | 甲(y=300)/乙(y=305) 净距 5 单位平行 740；丙线在 5 单位间隔内连续穿过两线，配 0.5×–5× 缩放核验 |

每个样例的 `scenarios` 给出相机焦点与缩放倍数，界面按钮一键跳转。

## 数据契约（`data/*.json`）

```jsonc
{
  "meta": {
    "title": "...", "subtitle": "...",
    "viewBox": [0, 0, 1200, 800],   // 设计坐标系（导出 SVG 的画布）
    "cssReferenceWidth": 1000,       // 缩放像素估算的参考 CSS 宽度
    "legendPosition": "top-center"   // 可选：top-right(默认) | top-left | top-center
  },
  "backgrounds": {
    "day":   { "base": "#eef2ee", "ink": "#2c3a33", "halo": "#ffffff", "emphasis": "#b45309",
               "block": "...", "park": "...", "water": "...", "road": "..." },
    "night": { "base": "#0d1a25", "ink": "#d7e3ec", "halo": "#0a141d", "emphasis": "#fbbf24", ... }
  },
  "map": { "water": [{"points":[[x,y],...]}], "parks": [{x,y,width,height,radius}],
           "blocks": [{x,y,width,height}], "roads": [{ "points": [[x,y],...] }] },
  "routes": [
    {
      "id": "summer", "name": "夏 · 榴火线",
      "color": "#d83a34",            // 既定颜色
      "protectedColor": true,        // true = 受保护：工具绝不自动改色
      "allowedCombos": ["dashed-square", "solid-circle", ...], // 允许的组合 id
      "style": { "combo": "dashed-square" },                    // 初始方案
      "geometry": [[30,170], [150,170], ...],                  // 折线顶点
      "labels": [{ "at": [44,128], "text": "夏 · 榴火线" }]
    }
  ],
  "scenarios": [{ "id": "shared-split", "title": "...", "center": [590,430], "zoom": 2.0 }]
}
```

组合目录见 `src/styles.js`：7 种「线形（实线/长虚线/点线/点划线/短虚线）× 标记（无/圆/方/三角/菱形）」搭配。不在 `allowedCombos` 中的当前组合会报 `style-not-allowed` 阻断。

## 分析与判定规则（`src/analysis.js`，阈值集中在 `THRESHOLDS`）

- **共享路段**：线段级共线重叠 → 合并相邻记录（要求弧长连续、方向一致），长度 ≥ `sharedMinLength=20` 才认定为走廊；走廊按参与者分配横向车道偏移（间距 `laneGap=12`），显示路径仅在共行区间内沿法向错开、边缘 smoothstep 缓变（`src/layout.js`），原始几何不变。
- **一点相交**：cross/touch 事件按 2.5 单位去重为交点簇；共享段内部冗余顶点产生的事件被滤除，走廊端点标记为汇合/分流点，走廊内部的第三方交点单独保留。
- **极近线**：折线间最小距离 < `closeGap=9` 单位即入清单，并统计贴近段长度与各缩放档下的屏幕净距（`px = 距离 × cssReferenceWidth × zoom / viewBoxWidth`，≥ `zoomPxPass=6px` 视为可读）。
- **样式合规与区分**：走廊/交点上所有路线组合键 `pattern|marker` 相同 → 阻断/重要问题；推荐分配保证组合互异。
- **色觉模拟**：`src/cvd.js` 内置 Machado et al. 2009 红色盲/绿色盲/蓝色盲矩阵与灰度；对交互路线对计算模拟后 sRGB→Lab 的 CIE76 ΔE，任一模拟模式 ΔE < `cvdDeltaE=12` 报 `cvd-collision`（**开放问题**：颜色受保护，只能靠线形/标记/车道/标签补偿）。预览与对照 SVG 用 `feColorMatrix` 实时套用同一矩阵。
- **背景对比度**：每条路线原色对昼/夜底计算 WCAG 对比度，< `contrastMin=3` 报 `low-contrast`；开启背景色光晕时标记为已缓解（光晕是描边处理，不改颜色）。
- 每条 finding 带 `severity`（blocker/major/minor/info）、`status`（open/mitigated）、位置、涉及路线、中文说明与建议；导出的 JSON/MD 即冲突清单。当前三个样例在推荐方案下仍保留的开放问题为：5 单位极近几何、以及灰度/CVD 下偏近的受保护色对——这些正是要求中「保留为问题、不自动改动」的条目。

## 架构

```
src/geometry.js   向量/折线/相交/共线重叠/最近距离（纯函数）
src/cvd.js        CVD 矩阵、模拟色、WCAG 对比度、ΔE76
src/styles.js     组合目录、样式解析、允许清单校验、推荐分配（回溯）
src/layout.js     走廊聚类、车道偏移显示路径
src/analysis.js   两两几何 → 走廊/交点/近线 → 色觉/对比度/缩放检查 → findings
src/sheet.js      与 DOM 无关的 SVG 节点模型 + 字符串序列化 + 浏览器 DOM 构建 + 2×2 对照合成
src/report.js     冲突清单 JSON / Markdown
src/dataset.js    样例索引、校验、归一化、浏览器 fetch
scripts/check.mjs  CLI 批量导出
demo/index.html   界面结构与样式
demo/app.js       浏览器控制器（相机/交互/编辑/导出）
tests/*.test.js   node:test 覆盖（37 项）
```

浏览器预览与文件导出共用 `buildSheetModel` 同一节点树：`createSheetElement` 走 DOM、`serializeSheet` 走字符串，保证所见即所导。

## 验证记录

- `npm test`：37/37 通过（几何分类、样例工作流、CVD 数值、SVG 结构与标签配平、报告内容）。
- `npm run check`：三个样例各产出昼/夜/对照 SVG 与 JSON/MD；全部 9 个 SVG 经 `xmllint --noout` 校验为合法 XML。
- 已用 resvg 对昼/夜、初始/推荐、绿盲模拟与 2×2 对照 PNG 做过光栅化目检：共享走廊双车道归属、5 单位近线与相邻交点簇、夜底对比度、CVD 滤镜均符合预期。
- 本会话的命令沙箱禁止 Chromium 系浏览器注册 Mach 端口/写 `~/Library`，因此未做无头浏览器自动截图；请在本机终端运行 `npm run demo` 后打开 `http://127.0.0.1:4180/demo/` 做最终交互验收（沙箱内无法替你打开浏览器）。

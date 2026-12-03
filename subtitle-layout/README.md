# 字幕禁放区排版预览与位置单（gsb2-subtitle-layout）

为讲解视频的横屏 / 竖屏两个画幅生成本地字幕排版预览，并输出可直接交给后期排版的
**字幕位置单（JSON）**。不合成、不重新编码视频，零第三方依赖。

## 解决的问题

画面上已有片名、手语窗、展品标签等元素，字幕不能盖住它们；字幕文本与起止时间已经审定，
不允许改动。本工具在每个画幅配置的**安全区**内、避开按时间变化的**禁放矩形**，为每条字幕
寻找稳定可读的位置，并处理同屏两条字幕的避让与冲突上报。

## 口径约定（全工程固定，位置单内也有同文字段）

- **坐标**：原点在目标画幅左上角，x 向右、y 向下，单位像素，矩形坐标取整数。
- **矩形覆盖**：半开集合 `[x, x+width) × [y, y+height)`。两个矩形只在边界坐标处相接时
  不算相交。
- **时间**：内部统一为相对片首的整数毫秒；所有区间都是半开 `[start, end)`。
  `t === start` 生效，`t === end` 恰好失效；`end: null` 表示持续到片尾。
- **端点交接不占帧**：前一区间 `end` 等于后一区间 `start` 时，两者不共享任何毫秒，
  25fps 下对应“前条止于第 n 帧、后条起于第 n+1 帧”，不会多占一帧。
- **字幕文本**：SRT 原文逐字符保留（含空格、中英文混排、标点）；SRT 文本块内部的显式换行
  结构化为 `hardLines`，软折行只在 `hardLine` 内部进行，两条显式换行永远不会被合并成同一句。
- **不缩字号**：单个词/字超宽时标记 `overflow`；某时间段确实放不下时输出冲突对象，
  绝不把字幕压到读不清。

## 目录结构

```
subtitle-layout/
├── cli.js                 # 命令行入口
├── src/
│   ├── time.js            # 时间码、半开区间、帧号换算
│   ├── srt.js             # UTF-8 SRT 解析/序列化（保留原文与显式换行）
│   ├── text.js            # 中英混排分词与软折行（折行可逆，不丢字符）
│   ├── metrics.js         # 字宽模型（确定性 em 模型 / Canvas 模型）
│   ├── geometry.js        # 半开矩形几何
│   ├── config.js          # 禁放区/安全区配置加载与校验
│   ├── layout.js          # 排版引擎：稳定优先、分段迁移、同屏避让、冲突上报
│   ├── sheet.js           # 位置单构建/解析/画幅隔离/回读查询
│   └── draw.js            # 纯 Canvas 2D 绘制（不碰 DOM）
├── preview/               # 浏览器预览（时间轴、画幅切换、引擎 vs 位置单回读对照）
├── samples/
│   ├── demo.srt           # 短 SRT：中途手语窗、两句同屏、一条长英文
│   ├── zones.config.json  # 主示例禁放区配置（横屏 + 竖屏，可重建）
│   ├── tight.srt          # 紧凑冲突示例 SRT
│   ├── zones.tight.json   # 空间不足、触发冲突上报的配置
│   └── demo-sheet.json    # 由主示例生成的位置单（构建产物，可随时重建）
└── tests/                 # node:test 单元与集成测试
```

## 使用

需要 Node.js 20+。

```sh
# 跑全部测试（45 个用例）
npm test

# 生成位置单并在终端查看排版报告
node cli.js --srt samples/demo.srt --config samples/zones.config.json \
  --out samples/demo-sheet.json

# 只重算一个画幅；--update 在已有位置单上替换该画幅，另一画幅原样保留
node cli.js --srt samples/demo.srt --config samples/zones.config.json \
  --aspect landscape --update samples/demo-sheet.json --out samples/demo-sheet.json

# 浏览器预览（静态服务，无需构建）
npm run demo            # 默认 http://localhost:4174/preview/
```

预览页支持：数据集切换（主示例 / 紧凑冲突）、画幅切换、**引擎实时排版 vs 位置单回读重画**
两条数据源对照、播放/暂停、逐帧（25fps）与时间轴拖动；页面加载时会在所有分段边界上
自检两条数据源的矩形是否一致。若 4174 端口被占用，可自行
`python3 -m http.server <端口>` 后打开 `/preview/`。

## 排版规则

1. 收集字幕有效区间内的全部禁放区变更时刻，把时间轴切成 segment。
2. **稳定优先**：先尝试找一个在该字幕全段每个 segment 都合法的候选位置，全段不动
   （位置单中 `stable: true`，只有一条 placement）。
3. 找不到全段位置时退化为逐 segment 放置，相邻且同矩形的 segment 自动合并；
   每条 placement 都带有效区间与矩形，受影响的时间段一目了然（`stable: false`）。
4. 同屏多条按序号贪心放置：后放者同时避开禁放区与已占位字幕（统一外扩 `cueGap`）。
5. 某 segment 所有候选都不合法时，该 placement 的 `rect` 为 `null` 并给出
   `conflicts`（禁放区 id/标签 或 同屏字幕序号），预览画红色诊断条，不缩字号硬塞。
6. 所有已放置矩形都保证落在安全区内。

候选位置顺序：底部居中 → 顶部居中 → 底部左右角 → 顶部左右角 → 两侧/正中 →
禁放区上沿/下沿对齐位。

## 位置单格式（节选）

```json
{
  "schemaVersion": 1,
  "coordinateSystem": {
    "origin": "top-left",
    "units": "pixels",
    "rectCoverage": "half-open [x, x+width) x [y, y+height)",
    "timeCoverage": "half-open [start, end) in integer milliseconds"
  },
  "aspects": {
    "landscape": {
      "canvas": { "width": 1920, "height": 1080 },
      "safe": { "x": 96, "y": 80, "width": 1728, "height": 920 },
      "font": { "family": "sans-serif", "weight": 700, "fontPx": 48, "lineHeight": 1.3 },
      "metrics": { "boxPaddingX": 28, "boxPaddingY": 14, "lineGap": 6, "cueGap": 20 },
      "zones": [ ... ],
      "entries": [
        {
          "cueIndex": 2,
          "start": 4500, "end": 10500,
          "startTc": "00:00:04,500", "endTc": "00:00:10,500",
          "stable": true, "overflow": false,
          "box": { "width": 1064, "height": 90 },
          "displayLines": ["手语解说同步进行中，字幕会避开右下角手语窗"],
          "placements": [
            { "start": 4500, "end": 10500,
              "startTc": "00:00:04,500", "endTc": "00:00:10,500",
              "rect": { "x": 428, "y": 80, "width": 1064, "height": 90 } }
          ]
        }
      ]
    },
    "portrait": { ... }
  }
}
```

每条 entry 至少记录：字幕序号（`cueIndex`）、有效区间（毫秒 + SRT 时间码）、
画幅（外层 `canvas`/`safe`）、矩形（每个 placement 的 `rect`）与分行结果
（`displayLines`）。冲突 placement 的 `rect` 为 `null` 并带 `conflicts`。

### 回读与画幅隔离

- `parseSheet()` 做结构校验（版本、整数矩形、时间码与毫秒一致性、分行非空）。
- `frameFromSheet(sheet, aspect, t)` 与引擎的 `frameAt()` 同构，预览回读重画走的就是它；
  测试在所有分段边界上比对两条路径，要求矩形逐像素一致。
- 横屏、竖屏是位置单的两个独立顶层键，`mergeAspect()` 只替换指定画幅，
  横屏重算不会覆盖竖屏结果（有字节级保留的测试）。

## 禁放区配置（可重建的纯 JSON）

时间字段可用 SRT 时间码字符串或整数毫秒；`end` 省略或为 `null` 表示持续到片尾。

```json
{
  "duration": "00:00:27,000",
  "aspects": {
    "landscape": {
      "width": 1920, "height": 1080,
      "safe": { "x": 96, "y": 80, "width": 1728, "height": 920 },
      "font": { "family": "sans-serif", "weight": 700, "fontPx": 48, "lineHeight": 1.3 },
      "boxPaddingX": 28, "boxPaddingY": 14, "lineGap": 6, "cueGap": 20,
      "zones": [
        { "id": "ls-sign", "label": "手语窗",
          "start": "00:00:05,000", "end": "00:00:11,000",
          "rect": { "x": 1490, "y": 640, "width": 380, "height": 400 } }
      ]
    },
    "portrait": { ... }
  }
}
```

## 限制

- 不做视频合成/编码，只产出数据与 Canvas 预览。
- Node 侧使用确定性 em 字宽模型（宽字符 1.0em、窄字符 0.55em、空格 0.28em），
  与具体字体解耦，保证位置单可复现；浏览器侧提供 Canvas `measureText` 模型可替换。
  后期若按真实字体微调，应以位置单矩形为基线调整，不要改 SRT 原文。
- 不自动旋转、不缩放字幕；无法满足时只上报冲突，由人工裁决。

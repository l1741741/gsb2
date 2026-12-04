# 音游谱面检查器（Chart Inspector）

面向谱面作者 / 关卡组交接前的**本地只读检查工具**：载入编辑器导出的 JSON 谱面，
在同一条时间换算上完成「谱面拍数 × 播放器时间」双坐标预览走带、同轨冲突检查与报告导出。
纯 TypeScript 实现核心逻辑，浏览器端是零运行时依赖的原生 ESM + Canvas 2D 页面；
不发起任何网络请求，谱面不出本机。

## 快速开始

需要 Node.js 22+（原生支持直接运行 `.ts` 测试与 CLI；类型检查 / UI 冒烟的 devDependencies
见 `package.json`，仅开发期使用）。

```sh
cd inspector

npm run build      # 用 Node 内置 stripTypeScriptTypes 把 src/**/*.ts 剥成 web/dist/**/*.js（无第三方依赖）
npm run demo       # 启动静态服务器（端口 4188）
# 浏览器打开 http://localhost:4188/web/
# 首屏自动载入内置示例谱面；也可点「打开 JSON 谱面」或把 .json 拖进窗口
```

不安装任何依赖也能跑测试与 CLI（Node 22 原生执行 TypeScript）：

```sh
npm test           # 31 个 node:test 用例：时间换算 / 规则 / 示例一致性 / 报告 / 走带等价 / Canvas 几何
node src/cli.ts table                 # 打印节拍预期毫秒测试表
node src/cli.ts gen-sample            # 重新生成 samples/sample-chart.json
node src/cli.ts check samples/sample-chart.json --threshold 80 --format md
```

开发期（可选）：`npm install` 后可运行 `npm run typecheck`（strict + noUncheckedIndexedAccess）
与 `npm run test:ui`（jsdom 驱动构建产物走完整界面动线）。

## 谱面 JSON 格式

```jsonc
{
  "format": "gsb-chart-inspector",
  "version": 1,
  "title": "我的谱面",
  "divisions": 8,            // 一拍内的整数格数：tick = 拍数 × divisions + 拍内格
  "initialBpm": 125,         // 起始速度，必须 > 0
  "beatPoints": [{ "tick": 0 }, { "tick": 8 }],   // 拍点（整数格，整拍网格上）；可省略，自动补全
  "tempoChanges": [{ "tick": 32, "bpm": 150 }],   // 速度变化，锚定整数格；tick 不能为 0
  "stops": [{ "tick": 48, "durationMs": 500 }],   // 可选停拍：播放器时间停顿毫秒数
  "tracks": [
    { "id": "lane-A", "name": "轨道 A", "color": "#ff6b81" }
  ],
  "notes": [
    { "id": "n01", "trackId": "lane-A", "type": "tap",  "tick": 0 },
    { "id": "n05", "trackId": "lane-A", "type": "hold", "tick": 8, "endTick": 16 }
  ],
  "settings": { "minJudgeGapMs": 80 }
}
```

校验失败时会给出全部中文问题（字段缺失、速度非正、编号重复、轨道引用不存在、
长按 endTick 不大于 tick、拍点不在整拍网格等），界面顶部红条与 CLI stderr 都会展示。

内置示例 `samples/sample-chart.json`（由 `src/sample.ts` 的 `buildSampleChart()` 确定性生成）
覆盖：速度突变（125→150→100 BPM）、同拍点变速 + 500ms 停拍、长按 n08 跨过停拍、
A 轨长按重叠 + 夹点、C/D 轨相邻 60/75ms 密集判定、D 轨长按端点恰好接触，
以及 4 组跨轨道合法齐奏（含 n05 同时参与跨轨齐奏与同轨重叠的叠加情况）。
预期毫秒值见 [`TEST-TABLE.md`](./TEST-TABLE.md)。

## 时间模型与边界约定（唯一换算）

`src/timeline.ts` 的 `createTimeline(chart)` 构建唯一的时间地图，**音符定位、规则检查、
Canvas 绘制、播放 / 拖动 / 单步走带全部调用它**：

- **格 → 时间**：速度段为半开区间 `[changeTick, nextTick)`，段内每格毫秒 =
  `60000 / (bpm × divisions)` 线性插值；速度变化锚点格本身是新旧速度边界。
- **停拍侧别（题面要求的约定）**：停拍锚点 tick 上的音符触发在**停拍入口侧**
  （停拍开始的瞬间，`timeAtTick(anchorTick)` = 入口时刻）。随后播放器时间继续走
  `durationMs`，谱面位置经 `tickAtTime` 反查始终锁定该 tick（画布上表现为琥珀色停拍带，
  播放头在带内移动而拍数读数不变）；出口时刻之后按新速度继续推进。
  同一拍点同时有速度变化与停拍时：入口侧先触发该拍音符 → 进入停拍 → 出口后用新 BPM。
  界面 HUD、画布标记、问题/观察卡片和导出报告都会展示入口 / 出口毫秒。
- **边界规则统一**：
  - 长按重叠按半开区间 `[headTick, endTick)` 严格比较，端点恰好相接（`a.end === b.start`）不判重叠；
  - 长按夹点要求点按 tick 严格位于 `(headTick, endTick)`；
  - 相邻判定间隔取同轨音符**触发时刻**排序后的相邻 Δ，`Δ < 阈值` 才判，`Δ === 阈值` 边界通过；
  - 跨轨道同一 tick 的音符一律视为**合法齐奏**，不产生问题，只在齐奏列表与报告中列出全部编号。

## 检查规则与报告

| 规则 | 级别 | 依据 | 报告证据 |
| --- | --- | --- | --- |
| `hold-overlap` 同轨长按相互重叠 | 错误 | 半开区间严格相交 | 重叠格数 / 推进毫秒、两根头尾时间、音符编号 |
| `tap-in-hold` 长按中夹同轨点按 | 错误 | 点按格严格在 `(head,end)` 内 | 点按距长按头部实际毫秒、头/尾时间、编号 |
| `judge-gap` 相邻判定间隔过近 | 提醒 | 相邻触发 Δ < 可配置阈值 | 实际 Δ ms、阈值、前后音符时间与编号 |

另有两类**观察项**（不算问题）：长按跨过停拍（含停拍计入长按时长的实际毫秒）、
同拍点变速 + 停拍的侧别说明。

报告可从界面导出 Markdown / JSON（文件名带阈值），或用 CLI 生成；报告头部固定写明
当前阈值与全部边界约定，问题表含实际时间差和涉及音符编号，齐奏节列出每组的
`音符@轨道`。**阈值修改后重新导出即与当前界面一致**（报告由当前 `CheckResult` 构建，
有测试断言 80ms 与 60ms 报告内容差异）。

## 界面操作

- **双读数 HUD**：左侧播放器时间（ms + `mm:ss.mmm`），右侧谱面拍数（第 N 拍 · 拍内格
  `c/divisions` · 拍坐标）；停拍中出现锁定提示与剩余毫秒。
- **Canvas 时间轴**：X 轴是播放器时间——拍线标注「第 N 拍」，顶部时间刻度为秒；
  紫色虚线 + `♩=BPM` 标记变速；琥珀斜纹带是停拍；四条轨道行内绘制点按（圆角块）
  与长按（胶囊条 + 头尾圆点）；问题三角标记与选中问题的 Δ 双向箭头 / 区域高亮。
- **定位联动**：点问题卡片 → 自动显示该轨道、把证据时间居中、高亮涉及音符并在画布画依据；
  点齐奏卡片 / 音符行 / 核对表行同理。点击画布中的音符会选中并跳到其判定时刻；
  在空白处按住拖动即拖动定位；滚轮缩放；`←/→` 单步音符、`空格` 播放暂停。
- **轨道显示**：轨道色块 chip 切换显隐（隐藏后画布与音符列表过滤；从问题定位隐藏轨道会自动恢复显示）。
- **阈值**：数字框 + 滑块（0–200ms）+ 三个边界用例快捷核对；阈值持久化到 localStorage。
- **核对表面板**：18 行预期毫秒表（含停拍出口特殊行）逐行显示实测与 ✓，可定位；
  「运行整张测试表核对」在浏览器内复算；拖动核对框实时显示选中音符时间与播放头对齐状态。

## 目录结构

```
inspector/
├── package.json            # 脚本：test / typecheck / build / gen:sample / table / check:sample / demo
├── tsconfig.json           # strict TypeScript（仅 noEmit 类型检查；运行靠 Node 原生 strip）
├── TEST-TABLE.md           # 节拍预期毫秒测试表（由 src/sample.ts 导出 + 核对步骤）
├── samples/sample-chart.json
├── scripts/build-web.mjs   # 零依赖 TS→JS 构建（stripTypeScriptTypes + 导入后缀改写）
├── src/
│   ├── types.ts            # JSON 数据契约与时间坐标约定
│   ├── validate.ts         # 载入 / 校验 / 归一化（ChartValidationError）
│   ├── timeline.ts         # 唯一时间地图：格↔时间、变速段、停拍平台、拍位置、格式化
│   ├── rules.ts            # 三类检查 + 齐奏分组 + 停拍观察
│   ├── report.ts           # Markdown / JSON 报告与边界约定文本
│   ├── sample.ts           # 示例谱面生成器 + 预期毫秒表 / 阈值用例（单一事实源）
│   ├── table.ts            # 测试表 Markdown 生成
│   ├── transport.ts        # 走带状态机 + 音符前后步进
│   ├── cli.ts              # gen-sample / table / check 命令
│   └── ui/
│       ├── roll.ts         # Canvas 绘制与命中测试（纯函数 + 几何）
│       ├── app.ts          # 界面状态、面板渲染、事件与 rAF 循环
│       └── main.ts         # 浏览器入口
├── web/
│   ├── index.html
│   ├── styles.css
│   └── dist/               # 构建产物（npm run build 生成）
└── tests/                  # node:test（*.test.ts，Node 22 直接运行）
    ├── timeline.test.ts
    ├── rules.test.ts
    ├── sample.test.ts
    ├── report.test.ts
    ├── transport.test.ts
    ├── roll.test.ts
    └── ui.smoke.test.ts    # 可选：jsdom 驱动构建产物的界面动线（缺 jsdom 自动 skip）
```

## 验证记录

- `npm run typecheck`：strict 模式无错误。
- `npm test`：31/31 通过，覆盖测试表全部预期毫秒、停拍平台语义、正反查逆映射、
  三档阈值问题集合、边界接触 / 等阈值通过、齐奏编号、报告阈值对应、
  播放 / 拖动 / 单步位置等价、Canvas 几何命中。
- `npm run test:ui`：jsdom 加载构建产物，完成「载入示例 → 点问题定位（HUD 480ms / n10 对齐）
  → 单步 n11 → 阈值 60/75 核对 → 轨道显隐 → 播放按钮 → 表内自检 → 导出」动线并通过。
- 静态服务器下 `index.html`、CSS、全部 ESM 模块与示例 JSON 均以正确 MIME 返回 200。

> 本工具只做作者侧检查与可视化，不修改谱面文件，也不连接任何服务。

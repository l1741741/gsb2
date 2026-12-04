# 防守模式刷怪节奏离线推演器

用 TypeScript 写的零依赖离线推演器：给定一份刷怪配置（路线、敌人类型、分时段候选与权重、路线封闭时间、容量与延期策略），按整数节拍推演整个防守过程，输出逐条事件，用来回答这类问题——

> 路线封住一会儿再打开，被延后的敌人会不会在同一秒全挤出来？

支持同一份配置改一个参数后并排对照两份结果，定位第一处不同的事件。

## 运行环境

- Node.js ≥ 22.6（直接运行 `.ts`，依赖内置的 type stripping，**不需要安装任何第三方包**）
- 一个现代浏览器（看时间轴可视化）

## 快速开始

```sh
npm test          # 构建浏览器产物 + 跑全部 32 个测试
npm run build     # 只构建：src/*.ts -> dist/*.js，web/app.ts -> web/app.js
npm run demo      # 静态服务器，打开 http://localhost:4174/web/
npm run sim       # 用演示配置在命令行跑一遍
```

命令行直接使用：

```sh
node src/cli.ts run configs/demo.json                 # 打印全部事件
node src/cli.ts run configs/demo.json --from 8 --to 12  # 只看某个时间范围
node src/cli.ts validate configs/demo.json            # 只做配置校验
node src/cli.ts export configs/demo.json --out e.csv  # 导出时间顺序一致的事件表 CSV
node src/cli.ts diff left.json right.json             # 对比两份 SimResult JSON
```

## 我应该改哪里？

所有可调项都在一份 JSON 配置里，示例见 `configs/demo.json`。

| 想调整的东西 | 配置位置 | 说明 |
| --- | --- | --- |
| **随机种子** | 顶层 `seed` | 非负整数。同配置同种子重复推演，事件逐条一致；换种子只改变带权选择结果。 |
| **全场容量** | 顶层 `globalCapacity` | 同时存活敌人的容量总和上限。 |
| **单路线容量** | `routes[*].capacity` | 每条路线独立的容量上限。 |
| **每节拍放出数量** | 顶层 `maxSpawnsPerTickPerRoute` | 单条路线每个节拍最多新放出的敌人**实例数**（不是组合数）。路线解除封闭后仍受此限制。 |
| **路线封闭时间** | `routes[*].closures` | 闭区间 `{ from, to }` 列表，区间内该路线不允许刷出新敌人，请求进入延期。 |
| **敌人占用与存活** | `enemyTypes[*]` | `capacity` 是单个敌人占用容量，`lifespan` 是存活节拍数，到期节拍自动释放。 |
| **候选与权重** | `candidates[*]` | `members` 是组合内容（类型→数量），`weight` 为非负整数，0 表示永不选中。 |
| **分时段候选** | `windows[*]` | 闭区间 `[from,to]` 内每个生效节拍产生一次请求，`candidates` 给出该时段允许的组合。 |
| **延期策略** | `deferPolicy` | `retryDelay` 是每次延期后推迟的节拍数；`maxWait` 是相对原计划节拍的最长等待，超过即放弃。 |
| **推演长度** | 顶层 `horizon` | 推演节拍 0 .. horizon-1。 |

典型对照工作流：复制 `configs/demo.json`，只改 `seed` 或某条路线的 `closures`，分别在浏览器 A/B 两个面板粘贴后点“推演两份结果”，再点“定位第一处差异”。

## 节拍内处理顺序（确定性的来源）

每个节拍严格按下面顺序处理，因此结果只取决于配置和种子：

1. **到期释放**：本节拍到期的敌人先释放容量（同节拍多个敌人按实例编号顺序）；
2. **延期队列**：处理已到计划节拍的等待请求，排序键是 `(最早计划时间, 配置顺序)`；
3. **新请求**：本节拍各时间段产生的请求，按 `windows` 配置顺序处理；
4. **占用采样**：记录每条路线本节拍结束后的实际占用。

单个请求的决策：

1. 超过 `maxWait` → 记为 **放弃**；
2. 路线处于封闭区间 → **延期**，不消耗随机数；
3. 逐一检查候选的全场容量、路线容量、每节拍放出数量；
4. 没有可行候选 → **延期**，原因里带上每个候选被哪条限制挡住的快照；全部权重为 0 时单独标记；
5. 存在可行候选 → 只在可行候选之间做整数带权选择（mulberry32 PRNG，不用 `Math.random`），刷出并占用容量。

每次延期和放弃都会在事件的 `reason` 中保留机器可读原因码（`route-closed` / `no-positive-weight` / `global-capacity` / `route-capacity` / `route-tick-rate` / `max-wait-exceeded`）与人类可读说明。

## 事件与数据结构

`SimResult` 包含：

- `events`：全量事件，类型为 `spawn`（刷出）/ `defer`（延期）/ `abandon`（放弃）/ `expire`（到期）。每条事件带全局序号 `seq`、节拍 `tick`、**原计划节拍** `plannedTick`、延期次数 `deferCount`，刷出事件还带决策时刻的三条限制快照（global / route / rate）。
- `occupancy`：每路线每节拍的占用容量与存活数采样。
- `stats`：刷出/延期/放弃/到期计数。

类型定义见 `src/types.ts`。

## 浏览器页面

`http://localhost:4174/web/` 打开后：

- 左右两个面板各持一份配置，默认 A 是演示配置、B 只改了种子；
- 每条路线画两行：上行是按节拍定位的事件圆点（刷出/延期/放弃/到期，颜色见页脚图例，封闭区间有红色底纹），下行是每节拍实际占用容量比例条；
- **点圆点或事件表行**打开详情抽屉，能看到原计划节拍、当时三条限制的已用/需求/上限、原因和完整事件 JSON；
- 顶部“定位第一处差异”会在两个事件表中高亮第一处分叉的事件；
- 每个面板可导出 CSV（按 tick、seq 排序，字段做了标准 CSV 转义，带 UTF-8 BOM，可直接用表格软件打开）。

调整观察时间范围只是视图过滤：引擎一次性推演完整 `horizon`，CLI 的 `--from/--to` 和页面渲染都不会反过来改变事件。

## 目录结构

```
simulator/
├── configs/demo.json        # 演示配置，覆盖三类关键情形
├── src/
│   ├── types.ts             # 全部类型定义
│   ├── rng.ts               # 确定性 PRNG 与整数带权选择
│   ├── validate.ts          # 配置校验，错误带具体配置项路径
│   ├── engine.ts            # 推演引擎（节拍循环、容量、延期队列）
│   ├── diff.ts              # 两份结果并排对比，定位第一处差异
│   ├── export.ts            # 事件表 CSV 导出
│   └── cli.ts               # 命令行入口
├── web/                     # 浏览器页面（index.html / styles.css / app.ts）
├── scripts/build-web.mjs    # 零依赖类型擦除构建
├── scripts/serve.mjs        # 零依赖静态服务器
└── tests/                   # node:test 测试（引擎、校验、对比导出、Web 冒烟、演示场景）
```

## 演示配置覆盖的情形

`configs/demo.json` 同时包含需求中的三类情形，并有集成测试锁定：

1. **两条路线先后封闭再开放**：`north` 封闭 [4,9]、`south` 封闭 [10,13]，开放节拍可以看到积压请求受每节拍放出数量限制排队放出；
2. **开放节拍多个敌人同时到期**：例如 tick 11、14 各有 3 个敌人同节拍到期，容量先释放再处理刷怪；
3. **部分延期请求过期放弃**：多个请求在反复延期后超过 `maxWait=6` 被放弃，同时仍有其他请求正常刷出。

## 设计约束

- 源码只使用可被擦除的 TypeScript 语法（无 enum、namespace、参数属性），因此 Node 能直接运行 `.ts`，浏览器构建也只需删除类型，不需要打包器；
- `dist/` 与 `web/app.js` 是构建产物，已在 `.gitignore` 中忽略，改完源码跑 `npm run build` 重新生成；
- 随机性全部来自 `src/rng.ts`，代码库中不出现 `Math.random`。

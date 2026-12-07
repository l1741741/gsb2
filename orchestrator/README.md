# room-event-orchestrator-checker

本地 TypeScript 关卡房间事件**编排检查器**。输入关卡的有向房间图、候选事件表、路线约束与少量锁定房间，输出一套可复查的配置：

- 校验 ≤ 18 个房间的无环图，明确报告**断开的房间**与**不支持的环**；
- 按**每条实际可走路线**（含两条岔路与汇合后的共享段）检查补给窗口、相邻重复、事件冷却距离、全程成本区间；
- 同配置 + 同种子确定性复现安排；违规时输出**任一违规路线的完整房间序列与触发条件**；
- 内置确定性 CSP 求解器寻找可行安排并产出带指纹的可发布配置；无解时给出**仍需策划修改的约束与涉及房间**，并用放松探针验证修改方向，**不保存为可发布配置**；
- 随附「两条岔路 → 重新汇合 → 含固定事件」的小图，以及一条可解配置和一条锁定后无解配置，报告可逐步核对冲突。

零运行时第三方依赖；TypeScript 源码由 Node 22 直接运行（类型擦除），`typescript` 仅用于 `npm run typecheck`。

## 环境与验证

- Node.js ≥ 22.6（开发机验证：v22.23）
- 安装开发依赖（仅类型检查用）：`npm install`
- 跑测试：`npm test`（`node --test`，19 个用例覆盖图分析、约束求值、种子复现、求解/无解诊断、CLI 退出码）
- 类型检查：`npm run typecheck`
- 一键演示：`npm run demo`（生成 `reports/` 下全部报告与发布配置）

也可以不安装任何依赖直接运行 CLI：

```sh
node --experimental-strip-types src/cli.ts graph fixtures/demo-level.json
```

## 快速开始

```sh
# 1) 看图：环、断开房间、全部 start→exit 路线
node --experimental-strip-types src/cli.ts graph fixtures/demo-level.json

# 2) 跑两个核心场景（报告写入 reports/）
node --experimental-strip-types src/cli.ts orchestrate fixtures/demo-solvable.json --out reports
node --experimental-strip-types src/cli.ts orchestrate fixtures/demo-unsat.json  --out reports   # 退出码 3 = 无解

# 3) 复查可发布配置
node --experimental-strip-types src/cli.ts verify reports/demo-solvable.published.json

# 4) 同配置同种子复现安排
node --experimental-strip-types src/cli.ts reproduce fixtures/demo-solvable.json --seed 64

# 5) 为某个配置搜索「种子生成即通过」的种子
node --experimental-strip-types src/cli.ts find-seed fixtures/demo-solvable.json --from 1 --count 5000
```

### CLI 命令与退出码

| 命令 | 作用 | 退出码 |
|---|---|---|
| `orchestrate <config> [--out dir] [--seed n]` | 完整流水线：图检查 → 候选安排（种子生成或配置 `assignment`）→ 全路线违规检查 → CSP 求解 → 无解诊断；写 `.report.md` / `.report.json`，有解时写 `.published.json` | `0` 存在可发布配置；`2` 图不受支持；`3` 无解/候选违规且未修复 |
| `check <config> [--seed n] [--json]` | 只检查候选安排，打印每条违规的路线序列与触发条件 | `0` 全通过；`2` 图问题；`3` 有违规 |
| `solve <config> [--write f] [--json]` | 确定性 CSP 求解 | `0` 找到解；`2` 图不支持；`3` 无解/超限 |
| `reproduce <config> [--seed n] [--trace]` | 确定性复现种子安排（含逐房抽取轨迹） | `0` |
| `find-seed <config> [--from 1] [--count N]` | 顺序搜索首个生成安排即满足约束的种子 | `0` 命中（stdout 为 JSON）；`3` 范围内未命中 |
| `verify <published.json> [--json]` | 对发布文件内嵌 `assignment` 重跑全部约束 | `0` 通过；`2` 图问题；`3` 违规 |
| `graph <config> [--json]` | 图分析 | `0` 图受支持；`2` 有环/超限/结构问题 |

## 配置格式

配置是一个 JSON 对象（`src/types.ts` 为权威类型）。场景文件可用 `"base": "./demo-level.json"` 共享同一张关卡图与事件表，覆盖 `id/title/seed/locks/assignment/constraints`；`locks` 与 base 合并。

```jsonc
{
  "configVersion": 1,
  "id": "demo-solvable",
  "title": "…",
  "seed": 64,                 // number 按 uint32；string 走 FNV-1a 哈希
  "base": "./demo-level.json", // 可选：基础关卡
  "locks": { "start": "rest", "merge": "supply" } // roomId -> eventId，少数固定房间
}
```

基础关卡包含：

- `graph.rooms[]`：`{ id, name(标签), role?, allowedEvents: string[], lockedEvent? }`
  - `allowedEvents` 是该房间**能放**的事件类型白名单；锁定事件必须在白名单内，否则配置校验报错。
- `graph.edges[]`：`{ from, to }` 有向边；`startId` / `exitId` 指定起止。
- `events[]`：`{ id, name, cost, cooldownDistance, providesSupply }`
  - **冷却距离语义**：同一条路线上同一事件出现在位置 `i<j`（房间序号，起点为 0）时，必须满足 `j - i >= cooldownDistance`；相邻房间序号差为 1。
- `constraints[]`：
  - `{ "type": "supply-window", "windowSize": 4, "minSupply": 1 }`：任意连续 W 个房间至少 M 份 `providesSupply=true` 的事件；
  - `{ "type": "no-adjacent-repeat" }`：每条路线相邻房间事件不同；
  - `{ "type": "event-cooldown" }`：启用事件表冷却距离；
  - `{ "type": "cost-range", "min": 12, "max": 30 }`：每条路线全程成本之和落在区间内（每条路线独立判定）。
- 可选 `assignment`：直接给一份待检安排（`roomId -> eventId`），用于复查上游/策划手摆配置。

## 演示夹具与逐步核对

`fixtures/`：

| 文件 | 内容 | 预期 |
|---|---|---|
| `demo-level.json` | 11 房间、11 边、7 种事件、4 条约束的共享小图 | `graph`：DAG，2 条路线，无断开、无环 |
| `demo-solvable.json` | 4 个锁定（`start=rest`、`R2=shop`、`merge=supply`、`exit=rest`）+ `seed=64` | `orchestrate` 退出 0；种子安排 0 违规；产出 `demo-solvable.published.json` |
| `demo-unsat.json` | 5 个锁定（`L2=trap, L3=combat, merge=elite, M1=trap, M2=combat`） | `orchestrate` 退出 3；2 个补给窗口硬冲突；无 published |
| `demo-violations.json` | 一份手摆的故意违规安排（无锁） | `check` 报 19 条违规；`orchestrate` 经求解修复并产出发布解 |

图结构（两条岔路在 `merge` 汇合，共享 `merge → M1 → M2 → exit`）：

```
start ── L1 ── L2 ── L3 ──┐
  │                        ├── merge ── M1 ── M2 ── exit
  └──── R1 ── R2 ── R3 ──┘
```

### 可解配置为什么成立（seed=64 的安排）

| 房间 | 事件 | 成本 | 补给 | | 房间 | 事件 | 成本 | 补给 |
|---|---|---:|:---:|---|---|---|---:|:---:|
| start 🔒 | 休整营地 rest | 0 | ✓ | | R1 | 补给箱 supply | 1 | ✓ |
| L1 | 机关陷阱 trap | 4 | ✗ | | R2 🔒 | 流动商店 shop | 3 | ✓ |
| L2 | 藏宝箱 treasure | 2 | ✓ | | R3 | 机关陷阱 trap | 4 | ✗ |
| L3 | 机关陷阱 trap | 4 | ✗ | | merge 🔒 | 补给箱 supply | 1 | ✓ |
| M1 | 机关陷阱 trap | 4 | ✗ | | M2 | 精英守卫 elite | 7 | ✗ |
| exit 🔒 | 休整营地 rest | 0 | ✓ | | | | | |

- 两条路线的每个 4 房窗口都包含锁定/选中的补给事件（锁定点 `start/merge/exit/R2` 覆盖全部窗口）；
- 左路线成本 22、右路线 20，均在 `[12,30]`；
- `trap` 在左路线位置 1/3/5，序号差恰好 2，满足 `cooldownDistance=2`；无相邻重复。

用 `verify reports/demo-solvable.published.json` 可独立复查；`reproduce --seed 64` 输出与发布文件一致的安排。

### 无解配置如何逐步核对（见 `reports/demo-unsat-locked.report.md`）

1. **图**：2 条路线，左路线序列 `start → L1 → L2 → L3 → merge → M1 → M2 → exit`。
2. **冲突 C1**：左路线窗口 `[L2, L3, merge, M1]` 四个房间全部被锁定为 `trap/combat/elite/trap`，且全部 `providesSupply=false` → 补给容量 0 < 1。报告给出逐房事件属性与完整路线序列。
3. **冲突 C2**：窗口 `[L3, merge, M1, M2]` 同样全锁定非补给（其中 `L3/M2` 的 `allowedEvents` 本身不含任何补给事件）。
4. **求解证明**：CSP 在根节点的路线感知剪枝即判定不可行（1 个搜索节点），穷尽搜索等价于无解证明。
5. **放松探针**（逐项修改后重跑求解器）：
   - 解除 `merge` 锁定 → ✅ 可解（17 节点）；解除 `M1` 锁定 → ✅ 可解（11 节点）；移除补给窗口约束 → ✅ 可解；
   - 仅解除 `L2` / `L3` / `M2` 锁定仍无解（剩余全锁定窗口仍在，且 `L3/M2` 白名单无补给事件）；移除相邻重复/冷却/成本约束也不能解开补给死局。
   - 策划可据此选择：解锁 `merge` 或 `M1`、把补给事件加入 `L3/M2` 白名单、或调整窗口规则。
6. 该场景**不写** `.published.json`，报告 JSON/Markdown 即为交给策划的整改依据。

## 库 API（`src/index.ts`）

```ts
import {
  loadConfigFile, normalizeConfig, analyzeGraph,
  generateArrangement, evaluateAssignment, solveAssignment,
  diagnoseInfeasible, runPipeline, renderMarkdown,
} from './orchestrator/src/index.ts'; // 测试中用相对路径引用
```

- `analyzeGraph(graph)`：结构问题、环枚举（≤64 个）、可达性、断开房间、全部路线、拓扑序。
- `generateArrangement(norm, analysis, seed?)`：确定性生成 + `trace` 抽取记录。
- `evaluateAssignment(norm, analysis, assignment)`：全量违规列表（每条含 `routeRoomIds / location / trigger / evidence`）。
- `solveAssignment(norm, analysis, opts?)`：MRV + 确定性值序回溯，部分状态可靠剪枝；`opts.locks / constraints / domainAdditions` 供诊断探针复用。
- `diagnoseInfeasible(...)`：静态冲突扫描 + 放松探针。
- `runPipeline(rawConfig, opts)`：CLI 同款流水线，返回 `{ report, publishedConfig?, exitCode }`。

## 实现边界与设计说明

- 支持范围：**≤ 18 个房间的无环有向图**。18 个房间的完全 DAG 最多 `2^16 = 65536` 条起点→出口路径，枚举上限设 100000；超出房间上限、发现环、结构引用错误、无起点→出口路线都会以 `graph-invalid`（退出码 2）中止并在报告中说明。
- 路线语义：所有约束只作用于 `start → exit` 的简单路线；不在任何路线上的房间计入「断开房间」报告，不参与约束。
- 确定性：生成器只用种子 PRNG（mulberry32）与规范顺序；求解器不使用随机数，候选按事件表顺序、变量按 MRV+拓扑序+id；同一输入结果稳定。
- 报告产物：`.report.json` 为结构化契约，`.report.md` 为人工核对视图；发布配置内嵌完整 `assignment` 与 sha256 指纹，`verify` 可脱离生成过程独立复查。
- 本检查器是**本地编排/配置核查工具**，不运行游戏、不联网、不依赖第三方包。

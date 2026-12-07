# workshop-sim · 工坊配方排产本地推演工具

给数值策划用的**离线、确定性** TypeScript 推演工具：输入初始库存、工位数量、配方（耗材/成品/时长）和按秒记录的下单/取消/到货事件，输出**逐事件账表**，并能从任意一张订单反查「它为什么没开始、用了哪个工位、实际起止」，还能自动识别配方循环依赖死锁并给出相关配方编号。

零第三方运行时依赖：源码是仅含可擦除类型语法的 TypeScript，Node.js ≥ 22.6 可直接运行（本仓库验证环境为 Node v22.23）。类型检查需要 `typescript`（已在 `devDependencies`，`npm install` 后可用 `npm run typecheck`）。

## 快速开始

```sh
cd workshop-sim

npm test                 # 22 个 node:test 用例（无需 npm install，Node 直接跑 TS）
npm run typecheck        # 严格类型检查（需先 npm install）

# 跑自带的两台工位小样，完整中文账表输出到 stdout
node src/cli.ts run samples/workshop-two-stations.json

# 生成三份样例的 Markdown 账表 + JSON 报告到 reports/
npm run report

# 反查主小样里争料落败、始终没开工的 O6
node src/cli.ts order samples/workshop-two-stations.json O6

# 按物料查 plank 的实存/预留/可用流水
node src/cli.ts material samples/workshop-two-stations.json plank

# CI 自检：输入校验 + 七项不变量 + 死锁分析（失败退出码 1/2）
node src/cli.ts check samples/workshop-two-stations.json
```

也可以在代码里当库用：

```ts
import { simulate, renderMarkdown } from './src/index.ts';
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync('samples/workshop-two-stations.json', 'utf8'));
const report = simulate(input);          // 结构化报告（JSON 可序列化）
console.log(renderMarkdown(undefined, report));
```

## 输入格式

```jsonc
{
  "meta": { "name": "可选：场景名", "description": "可选：场景说明" },
  "initialStock": { "wood": 10, "iron": 5 },   // 物料 -> 期初实存（非负数）
  "stations": 2,                                // 工位数量，工位同质，编号 S1..Sn
  "recipes": [
    {
      "id": "R_BENCH",                // 配方编号（死锁报告引用的就是它）
      "name": "工作台",               // 可选
      "inputs": { "plank": 2, "gear": 1, "nail": 2 }, // 一轮耗材，整套原子预留
      "output": { "material": "bench", "quantity": 1 }, // 一轮成品
      "duration": 4                   // 单轮生产时长（秒）
    }
  ],
  "events": [
    { "t": 0, "type": "order", "orderId": "O1", "recipeId": "R_BENCH", "quantity": 1, "note": "可选备注" },
    { "t": 8, "type": "cancel", "orderId": "O4", "note": "可选" },
    { "t": 8, "type": "arrival", "materials": { "nail": 2 }, "note": "可选" }
  ]
}
```

约定：

- 时间为整数秒；事件按秒记录，**同一秒内的外部事件以 `events` 数组下标顺序为准**（即策划录入顺序）。
- `orderId` 全局唯一；一张订单的 `quantity` 是它包含的生产轮次（可多次生产）。
- 订单的**下单序号 `seq`** 按 `(t, 数组下标)` 排序后从 1 分配，是 FIFO 派工依据。
- 物料集合自动取并集：期初库存、配方耗材/成品、到货物料；未出现的余额按 0 处理。

## 推演语义（与题面逐条对应）

### 余额三栏

- **实存 `onHand`**：仓库实际数量。到货、完工产出增加；开工扣料减少。
- **预留 `reserved`**：等待订单为「下一轮」整套锁定的数量。预留只增加 `reserved`，不动 `onHand`。
- **可用 `available = onHand − reserved`**：只有每种耗材的可用量都 ≥ 单轮需求时，才允许整套预留。

恒等不变量（每次推演后由 `src/invariants.ts` 校验，测试与 `check` 命令都会跑）：

1. `onHand ≥ 0`、`reserved ≥ 0`、`reserved ≤ onHand`（**材料不会负数**）；
2. 每个物料的总预留 = 所有订单当前预留之和（**不会重复分配**）；
3. 流量对账：`期初 + 到货 + 完工产出 − 开工扣料 = 期末实存`；
   预留流水：`预留新增 = 开工核减 + 取消退回 + 期末预留`；
4. 同一工位的轮次时间区间不重叠；订单轮次计数与运行记录一致；
5. 台账序号 1..N 连续，每行余额快照满足 `available = onHand − reserved`。

### 预留与重评

- 订单下达进入等待、或上一轮完工进入下一轮时，立即尝试为**下一轮**预留整套耗材；配方任一材料不齐就整单不预留（原子性），并在台账写 `reservation-blocked`（含每种材料的需求/实存/预留/可用/缺口）。
- 任何物料余额变化（完工产出、到货、预留退回）后，按下单序号升序对所有 `waiting` 订单重新评估；先评估的早单先得。
- 预留成功后订单进入 `ready`（已锁料、等工位），台账写 `reservation-created` 与每物料的预留变动。

### 取消规则

- 取消 `ready`（持等待预留、未开工）订单：预留**全额退回**（`reservation-released`），订单终止，退回的料立即触发其他等待单重评。
- 取消 `waiting`（从未凑齐预留）订单：直接终止，无料可退。
- 取消 `producing`（某轮在制）订单：该轮**开工时已经扣料**，照常生产、完工入库并释放工位；取消只登记，等该轮完工收尾后订单终止，**后续轮次不再排产**（台账在完工秒写 `order-cancelled`）。
- 对已完成/已取消订单的迟到取消事件只记 `warning`，不改账。

### 派工

- 每个处理秒的最后阶段，把所有 `ready` 订单按 `seq` 升序，依次分配给编号最小的空闲工位（`S1..Sn`）；开工即把该套预留转为消耗（`onHand` 与 `reserved` 同额核减，`available` 不变），记录实际 `start/end = t / t + duration`。
- 材料没凑齐的 `waiting` 订单不参与派工、不占工位；`ready` 但工位已满的订单保持预留排队，台账写 `dispatch-wait`。
- 推演采用事件驱动推进（下一个外部事件秒或最早完工秒），不会空跑整秒；所有事件与在制轮排空后终止，终态仍 `waiting` 的订单即为「没开始」的单。

### 同一秒处理顺序（稳定契约）

这是工具的核心可审计约定，报告第 0 节与 `report.policy` 都会输出：

1. **P1 完工结算**：`end = t` 的轮次按 `(开工时间 ↑, 下单序号 ↑, 轮次 ↑, 工位号 ↑)` 排序，逐个入库成品、释放工位、推进订单；**每结算一条立即重评预留**。
2. **P2 外部事件**：t 秒的下单/取消/到货严格按 `events` 数组下标逐条处理；每个改变余额或等待集合的动作后立即重评预留。
3. **P3 派工**：本秒所有重评完成后，ready 订单按 `seq` FIFO 分配空闲工位。

台账行的全局 `seq` 就是「先发生哪一步」的最终凭据；相同输入重复运行得到逐字节相同的 JSON 报告（有测试固定）。

### 死锁/循环依赖分析

`src/analyze.ts` 把「配方消耗的物料由哪个配方产出」建成有向图并枚举环。对每个环检查环内互相供给的物料是否有期初/到货等外部注入或期末库存：若环上配方互相依赖且**没有任何可用原料能启动第一环**，报告 `analysis.deadlockedCycles` 与 Markdown 第 7 节会给出**输入中的相关配方编号**、依赖边、环内物料、外部注入量和受影响订单。环外订单不受影响（见 `deadlock-cycle.json` 小样里正常做完两轮的 R_X 单）。

## 报告与反查

`run` 默认把完整 Markdown 账表打到 stdout；`--out <dir>` 或 `--md/--json` 落盘。报告包含：

- **第 3 节 逐事件账**：每行一个处理步骤（台账序号、秒、阶段、事件类型、对象、中文因果说明、本步物料变动、全部物料 `实存/预留/可用` 快照）。
- **第 4 节 按物料台账**：每种物料的逐笔变动与滚动三栏余额，外加流量对账式。
- **第 5 节 按订单反查**：状态、下单序号/时间、取消时间、**首次开工与末次完工、使用工位、各轮实际起止表**、反查结论（缺料明细/争料对手）、以及该订单相关的全部台账轨迹。CLI `order <file> <id>` 只打印这张卡。
- **第 6 节 工位台账**：每个工位承担的轮次、实际起止与占用秒数。CLI `material <file> <m>` 打印物料流水。
- **第 7 节 死锁分析**；**第 8 节 不变量自检**。
- `*.report.json` 是同一份结构化报告，便于策划把推演接进自己的表格/脚本。

## 自带小样（`samples/`，生成账表在 `reports/`）

| 小样 | 覆盖点 |
| --- | --- |
| `workshop-two-stations.json` | **题面要求的两台工位小样**。t=8 同一秒内：上游齿轮单 O2 完工（产 `gear` 并释放 S1）→ 取消包装箱单 O4（退回预留的 `plank×2`）→ 钉子到货 `nail×2` → 工作台单 O5（#5）整套预留成功并**当秒在刚空出的 S1 开工（8→12）**；同配方的 O6（#6）争料落败，终态缺 `plank×1/gear×1/nail×2`，从未开始。S2 被铁架单 O8 独占 0→10。 |
| `deadlock-cycle.json` | R_A↔R_B 循环依赖、环内物料零库存零到货，工具报出相关配方编号 `R_A、R_B` 与受影响单 D1/D2；环外 R_X 单 D3 正常完成两轮。 |
| `cancel-midrun.json` | 单工位三器订单 C1 在第 1 轮（0→3）在制时被取消：本轮完工、后两轮取消；同秒下单的 C2 持预留排队，t=2 取消时退回 `steel×1、bolt×2`。 |

主小样 t=8 的台账因果链（`reports/workshop-two-stations.ledger.md` 第 3 节，序号为本次确定性运行的实际行号）：

```
#28 O2 完工入库 gear×1、S1 空出（P1）
#30/#31 重评 O5/O6：plank 可用仅 1（O4 仍锁 2）、缺 nail → 未齐
#32 收到 O4 取消 → #33 退回 plank×2（reserved 2→0）→ #34 O4 取消生效
#35/#36 重评：只剩 nail 缺口
#37 nail×2 到货 → #38 O5 整套预留成功（plank2/gear1/nail2）
#39 O6 评估失败并标注争料对手 O5（此时 plank/gear/nail 可用均为 0/1 缺口）
#40 P3 派工：O5 按下单序在 S1 开工，t=8→12，同额核减实存与预留
```

策划可以从 #28 逐行核对到 #40：每一步后第 8 列的余额快照都满足三栏口径，期末八物料全部流量平衡、无负数、无残留预留。

## 目录结构

```
workshop-sim/
├── package.json            # npm 脚本（test/typecheck/sample/report/check）
├── tsconfig.json           # strict + NodeNext + allowImportingTsExtensions
├── src/
│   ├── types.ts            # 输入/台账/报告类型
│   ├── engine.ts           # 校验、事件驱动 tick、三阶段顺序、预留/派工/取消、报告装配
│   ├── analyze.ts          # 配方依赖图、环枚举、死锁判定与配方编号
│   ├── invariants.ts       # 七项不变量自检
│   ├── report.ts           # Markdown 账表与 CLI 反查文本渲染
│   ├── cli.ts              # run / order / material / check 子命令
│   └── index.ts            # 库 API 出口
├── samples/                # 三个输入小样
├── reports/                # 由小样确定性生成的 .ledger.md / .report.json
└── tests/                  # 22 个 node:test 用例（引擎语义 + 小样叙事 + CLI）
```

## 设计取舍说明

- **为什么用事件驱动而不是逐秒空转**：时长与事件都在整数秒，但只在「有事件/有完工」的秒需要决策；事件驱动天然保证同秒三阶段顺序，也避免大时长场景的无效循环。
- **为什么预留与扣料分两个动作**：题面明确「等待中的预留可以取消并退回，生产中的那一轮已经扣料」。预留只冻结 `reserved`，开工才把该套料从实存核减，因此取消等待单不涉及实物损耗，取消在制单不追溯已扣料。
- **数量用 number 而非整数类型**：样例与校验按正整数/非负数约束；引擎不对数量取整，便于策划试算小数配比。
- **同秒顺序由工具显式定义而非沿用数组隐式顺序**：外部事件保留数组顺序，完工/派工用确定排序键；该契约写进代码常量、报告第 0 节和本 README，保证任何输入下结果可复现、可解释。

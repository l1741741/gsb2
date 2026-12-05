# gsb2 存档升版工具（save-upgrader）

为原创探索游戏《雾谷行记》的三个本地存档版本提供**离线**升版能力，面向关卡组：
批量读取测试存档 → 自动识别版本 → 相邻迁移（v1→v2、v2→v3）或最旧档一次直达（v1→v3）
→ 产出每份存档的核对报告与缺口明细 → 预览确认后导出可带进新版的 JSON。

- **运行时零第三方依赖**：纯 TypeScript + Node 内置模块，Node.js ≥ 22.6 可直接运行 `.ts`（类型擦除），无需编译、无需联网。
- 所有映射规则都是 `src/maps/*.json` 数据，关卡组可直接审阅、调整。
- 预览不写任何文件；确认导出时，坏档与「引用无解/多解」的存档不会被写成标为成功的新档。

## 快速开始

```sh
cd save-upgrader

# 1) 跑全部单元/集成/CLI 测试（15 个用例）
npm test

# 2) 三份样张的「两次相邻迁移 vs 一次直达」核对，打印缺口明细并做批次导出自检
npm run verify:samples

# 3) 预览整批样张（只打印报告，不写盘；退出码默认 0）
node src/cli.ts preview samples/fixtures

# 4) 确认导出到 out/run-1
node src/cli.ts export samples/fixtures --out out/run-1

# 5) 严格模式：批次里有坏档/待核对档时退出码为 3（便于 CI）
node src/cli.ts preview --strict samples/fixtures
```

也可以直接 `./src/cli.ts preview samples/fixtures`（文件带 shebang 且已加可执行权限）。

类型检查（可选，需要开发依赖）：`npm install` 后 `npm run typecheck`（TypeScript 5.9 + 严格模式，当前零错误）。

## 命令行

```
node src/cli.ts preview [--json] [--stack-slots N] <存档文件或目录...>
node src/cli.ts export  --out <目录> [--json] [--strict] [--stack-slots N] <存档...>
```

- 输入可以是多个文件或目录；目录递归收集 `**/*.json`（跳过 `node_modules/.git/out/dist/build`）。
- `preview`：计算并打印每份存档的完整中文报告；`--json` 输出报告数组到 stdout。**不写任何文件。**
- `export`：写出
  - `<out>/saves/<基名>.v3.json`：仅 `migrated` / `latest` 且引用审计通过的存档；
  - `<out>/reports/<基名>.report.json`：**每一份**输入（含坏档、待核对档）的完整报告；
  - `<out>/summary.json`：批次汇总与逐档状态。
- `--stack-slots N`：覆盖 v1→v2 背包总堆位（映射表默认 `backpack.stackSlots = 4`），供关卡组试验。
- 退出码：默认批次跑完即 0；`--strict` 下存在 `invalid` 或 `review_required` 时为 3；参数/路径错误为 2；批次级异常为 1。

## 三个版本与迁移路径

| 版本 | 背包模型 | 道具编号 | 任务/检查点编号 |
|---|---|---|---|
| v1 | 扁平 `inventory: { 道具id: 数量 }` | `herb_green` / `herb_red` / `wood` / `oil` … | `q_*`、`cp_*` 旧体系 |
| v2 | `inventory: { capacity, stacks:[{id,count}] }` 堆栈 | 合并/改名后：`herb`、`wood_plank`、`lantern_oil` … | 仍是 `q_*`、`cp_*`（本阶段不动） |
| v3（最新） | 同堆栈模型 | 统一前缀：`item_herb`、`item_wood_plank` … | `quest_*`、`cp_*_v3` 新体系；含拆分/下线任务 |

- 相邻迁移：`migrateV1ToV2`（背包堆栈化 + 道具合并）、`migrateV2ToV3`（任务/检查点/奖励/待领记录引用重整 + 道具二次改名）。
- 一次直达 `upgrade(v1)` 在同一引擎内按 `v1→v2→v3` 组合两个阶段；`scripts/verify-samples.ts` 用「显式两次相邻迁移（中间 JSON 落盘再读回）」与「一次直达」做深比较，**最终存档与报告（含缺口明细）必须完全一致**。

## 核心迁移规则

### 1. 道具合并：总量守恒 + 拆堆 + 待领取

映射 `src/maps/item-v1-to-v2.json` 中 `herb_green` 与 `herb_red` 都指向 `herb`（多对一合并）。算法：

1. 按目标道具聚合来源数量：`total = Σ 旧道具数量`（**原总量一个不少**），报告列出每个来源。
2. 按新版单堆上限 `targetCatalog[target].stackMax` 切出理论堆尺寸，例如 46、上限 10 → `[10,10,10,10,6]`。
3. 在背包总堆位 `capacity` 内按顺序放堆：每堆占 1 个堆位；放不进的**整堆数量**计入 `pendingClaims`，原因 `merge_overflow`，并在记录 `detail` 中保留来源、拆堆计划与容量。
4. 守恒断言：`旧背包总量 = 入包数量 + 溢出待领数量`；不平则产生 `unmapped-item` 缺口。
5. 已有的 `pendingRewards`（邮件附件等）迁入 `pendingClaims`（`carried_pending`），只改编号、不占堆位。

样张 `scenario-merge-overflow` 的确定结果：`herb_green×12 + herb_red×34 = 46`
→ 计划 `[10,10,10,10,6]`、容量 4 → 背包 `item_herb×10×4`（40）、待领取 `pc-overflow-1: item_herb×6`。

> 「堆位容量 + 单堆上限 + 溢出进待领取」是本工具固化的升版约定，数值都在映射 JSON 中，关卡组可按新版背包规则调整；待领取记录对应游戏内邮箱/待领取入口，数量不丢失。

### 2. 引用同步改写的位置

`v2→v3` 阶段统一处理以下引用，每条改写都记录 `path / from / to / 阶段`：

- 任务：`quests.<id>` 键名、`quests.<id>.id` 字段、`prereq`、`next`（任务链双向互引）；
- 奖励：`quests.<id>.rewards[*].itemId`（跨阶段时会留下两跳记录，如 `herb_red → herb → item_herb`）；
- 检查点：`checkpoints[*].id`、`checkpoints[*].questId`（指向任务表）、`checkpoints[*].next`（检查点链）；
- 背包堆栈：`inventory.stacks[*].id`（**保留同道具的多堆，不合并堆**）；
- 待领取：`pendingClaims[*].itemId`。

### 3. 无解 / 多解映射：只报告，不冒充成功

`src/maps/quest-v2-to-v3.json` 定义三类任务映射：

- `rename`：唯一去向，自动改写；
- `split`（如旧 `q_tower` → `quest_tower_east` / `quest_tower_west`）：**多种可能**，存档未记录分支，禁止自动选择 → `quest-id-ambiguous` 等发现，附候选与影响；
- `removed`（如 `q_festival` 节日任务下线）：映射丢失 → `quest-id-missing`。

指向这些编号的边（`prereq/next`、检查点 `questId/next`）会连锁上报为 `quest-ref-*` / `checkpoint-ref-*`。
只要存在 error 级发现，整份存档状态就是 `review_required`：

- `preview` 与 `reports/*.report.json` 给出逐条缺口、定位路径、候选与业务影响；
- `export` **不向 `saves/` 写该档**，只写报告——杜绝「引用已失效但标为成功」的存档；
- 关卡组补齐映射（或在报告基础上人工定分支）后重跑即可。

### 4. 幂等：最新档重复跑不重复发奖励

- 输入 `formatVersion=3` 且结构合法：只做 v3 编号审计（任务/检查点/道具引用必须都在最新编号表内），状态 `latest`，**不执行任何迁移或奖励发放**，输出与输入深相等。
- 迁移本身也从不「发放」任务奖励：`claimed + rewardClaimed=true` 的任务，其奖励数量早已体现在当前背包（可能已被消耗）；工具只改写奖励里的道具编号。样张中 `q_herb_gather` 的奖励 `herb_green×6` 只被改写为 `item_herb×6` 的历史记录，背包数量仍由合并规则决定。
- 测试覆盖：把升版产物再喂给引擎 / 对导出的 `saves/` 目录二次导出，结果不变、`latest=4`。

### 5. 批次坏档隔离

每份文件独立 try/catch 与独立结果：JSON 解析失败、结构校验失败（含字段类型错误）生成 `invalid` 报告与具体错误，
其余合法存档照常迁移/导出。7 份 fixture 的批次结果固定为：`migrated 3、latest 1、review_required 1、invalid 2`，
写出 `saves/ 4`、`reports/ 7`。

## 样张清单（`samples/fixtures/`）

| 目录 | 输入 | 场景 | 预期状态 |
|---|---|---|---|
| `scenario-normal/` | `save-v1.json` | 完整故事线：已领任务（奖励已入账）、两个进行中任务双向互引、3 个检查点成链、1 条旧邮件待领；含合并与拆堆 | `migrated`（32 处改写） |
| `scenario-normal/` | `save-v2.json` | 同一测试档的 v2 时代形态，验证 v2→v3 相邻迁移，且游戏状态与 v1 链终点一致 | `migrated`（24 处改写） |
| `scenario-normal/` | `save-v3.latest.json` | 正常链产出的最新档，验证幂等 | `latest` |
| `scenario-merge-overflow/` | `save-v1.json` | 两种药草合并 46 → 拆 5 堆、4 堆入包、6 进待领取 | `migrated`（1 条 `merge-overflow` 缺口） |
| `scenario-unresolved/` | `save-v1.json` | `q_tower` 拆分多解 + `q_festival` 丢失，连带 10 条引用缺口 | `review_required`（不写 saves/） |
| `bad/` | `save-broken.json` | 截断的非法 JSON | `invalid` |
| `bad/` | `save-bad-schema.json` | 合法 JSON 但字段结构错误 | `invalid` |

样张故事与「背包数量 / 已领任务 / 进度 / 检查点」的关系见 [`samples/README.md`](samples/README.md)。

## 报告怎么看

每份 `*.report.json`（以及终端预览）包含：

- `status` / `mode` / `stages`：结论与实际经过的阶段；
- `summary`：源任务/检查点/道具种类数、改写数、错误数、结果堆栈与待领条数、数量总账；
- `inventory`：逐合并组的来源、总量、单堆上限、理论拆堆、入包堆、待领数量、守恒标记；
- `rewrites`：全部编号改写明细（路径、from→to、规则、阶段）；
- `findings`：引用问题（码、定位、候选、影响）；
- `gaps`：归并后的**缺口明细**（含合并溢出与无解引用），核对脚本对两条迁移路径的 `gaps` 做深比较。

## 代码结构

```
save-upgrader/
├── src/
│   ├── cli.ts            # 命令行入口（preview/export、参数、退出码）
│   ├── batch.ts          # 目录收集、单档隔离、预览/导出落盘
│   ├── engine.ts         # v1→v2 / v2→v3 迁移、引用解析、v3 审计、直达组合
│   ├── report.ts         # 报告组装、缺口归纳、确定性排序
│   ├── format.ts        # 中文终端报告
│   ├── validate.ts       # 三版本结构校验（坏档判定）
│   ├── catalog.ts        # 读取 src/maps/*.json
│   ├── types.ts          # 存档/映射/报告类型
│   └── maps/             # 版本映射与堆容量约定（数据，可由关卡组维护）
├── scripts/verify-samples.ts   # 链 vs 直达核对 + 业务断言 + 批次自检
├── test/                 # node:test：引擎规则 / 样张集成 / 批处理与 CLI
└── samples/fixtures/     # 上述 7 份样张
```

作为库使用：

```ts
import { createEngine, loadMaps, runBatch } from './src/index.ts';

const engine = createEngine(await loadMaps());
const result = engine.upgrade(JSON.parse(await readFile('save-v1.json', 'utf8')));
// result.status: 'migrated' | 'latest' | 'review_required' | 'invalid'
// result.save 为 v3 候选档；result.report 为完整报告
```

## 扩展映射

新增/调整编号时只改 `src/maps/*.json`：道具映射支持 `rename` 与多对一 `merge`（同 `to`）；
任务/检查点支持 `rename`（必须给 `to`）、`split`（给 `candidates`，运行时按多解拦截）、
`removed`（无承接，按丢失上报）。改完运行 `npm test` 与 `npm run verify:samples` 回归。
若未来出现 v4，在 `types.ts`/`validate.ts`/`engine.ts` 增加相邻阶段并把 `LATEST_VERSION` 前移即可，
`upgrade` 会按版本自动串联全部相邻阶段。

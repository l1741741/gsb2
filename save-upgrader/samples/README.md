# 样张说明：背包数量、已领任务、进度与检查点的关系

这些样张是关卡组回归用的**本地 JSON 存档**，虚构游戏为原创探索游戏《雾谷行记》
（`game: "mist-valley"`）。三份正常/溢出/无解样张讲的是同一张「任务链 + 背包 + 检查点」关系网的不同切面。

## 四个概念怎么互相对应

一份存档里四类数据不是孤立的：

1. **背包数量 `inventory`**：玩家当前持有的道具数（v1 是扁平数量表，v2+ 是堆栈）。
   任务奖励一旦发放，道具就进入背包；之后可能被消耗、合并或拆分。所以**背包数量是「当前存量」，
   不是任务奖励的累计值**——迁移只搬运/合并存量，绝不按任务奖励再发一遍。
2. **已领任务 `quests.<id>.state === "claimed"` 且 `rewardClaimed === true`**：
   表示奖励已经结算过。它的 `rewards` 记录「当时发了什么」，迁移时只把其中的旧道具编号
   改写成新编号（供新版展示/对账），**不会据此往背包里加数量**。这是重复跑升版不产生重复奖励的关键。
3. **进度 `progress / target` 与 `state`**：`in_progress`（进行中）、`ready`（进度满待提交）、
   `claimed`（已领奖）。迁移原样保留进度与状态；任务之间用 `prereq`（前置）和 `next`（后续）
   双向引用成链，编号改名时两条边必须同时改写，否则链会断。
4. **检查点 `checkpoints[]`**：玩家到达过的落点，每个检查点用 `questId` 绑定当时所在任务，
   并用 `progress` 快照任务进度；检查点之间也用 `next` 串成路径链。任务编号或检查点编号改名时，
   `checkpoints[].questId`、`checkpoints[].id`、`checkpoints[].next` 都要同步。

一句话：**任务定义「目标与奖励」，进度记录「做到哪」，检查点把「位置」钉在任务+进度上，背包是「奖励/采集的当前存量」。**
升版改编号时，这张网上的所有引用都要一起换；数量则按合并/拆堆/待领取规则守恒搬运。

## 样张 1：`scenario-normal/`（正常升版）

主角林晓的一段完整链路：

- `q_herb_gather`（药草补给，5/5，**已领取**）：奖励 `herb_green×6` 当时已发；
  玩家炼药消耗后，当前背包是 `herb_green×4 + herb_red×1`（野外另采了赤药草）。
  迁移把两个旧药草**合并**为 `item_herb×5`；奖励记录同步改成 `item_herb×6`，但不补发。
- `q_bridge_repair`（修补木桥，4/6，进行中，奖励未领）：`next → q_ruins_explore`，
  奖励 `wood×10`。背包里有 `wood×25`，按新堆上限 20 拆成 `item_wood_plank×20 + ×5`；
  奖励引用改到 `item_wood_plank`，保证玩家将来通关时发到的是新道具。
- `q_ruins_explore`（遗迹侦察，1/3，进行中）：`prereq → q_bridge_repair`，
  与上面的 `next` 构成双向互引；奖励 `oil×5`。背包 `oil×20` → `item_lantern_oil×20`。
- 三个检查点 `cp_camp / cp_bridge_head / cp_ruins_gate` 分别绑定上述任务并带进度快照，
  且 `next` 串成营地→桥头→遗迹大门；v3 编号改为 `cp_camp_base / cp_bridge_plank / cp_ruins_gate_v3`。
- 另有一条旧邮件待领 `mail-001: oil×4`，迁入 `pendingClaims` 并改写为 `item_lantern_oil×4`。

同目录 `save-v2.json` 是**同一份测试档在 v2 版本运行后的形态**（堆栈已合并、任务编号仍旧），
`save-v3.latest.json` 是工具把 `save-v1.json` 升到 v3 的产物。核对脚本断言：
v1 走两级链与 v2 直走 v2→v3，得到的游戏状态投影完全一致；v3 再跑结果不变。

## 样张 2：`scenario-merge-overflow/`（两种道具合并溢出）

阿禾的档里只有两种药草：`herb_green×12`、`herb_red×34`。

- 合并目标 `herb`（v3 为 `item_herb`）单堆上限 10；总量 46 理论拆成 `[10,10,10,10,6]` 五堆；
- v2 材料栏总堆位约定为 4，前四堆（共 40）入包，最后一堆的 6 个放不进，
  按约定写入 `pendingClaims`：`pc-overflow-1 = item_herb×6 (merge_overflow)`；
- 守恒：46 = 背包 40 + 待领取 6。报告的「缺口明细」会逐项给出拆堆计划、入包堆与待领记录号，
  关卡组据此确认新版邮箱/待领取入口能让玩家取回这 6 个药草。

## 样张 3：`scenario-unresolved/`（引用无解 / 多解）

老周的档里埋了新版编号变更的两类雷：

- **多解**：`q_tower`（登塔，2/3）在 v3 被拆成 `quest_tower_east`（东塔）和
  `quest_tower_west`（西塔）两条互斥支线，旧档没记录分支。任务键本身、
  `q_bridge_repair.next → q_tower`、`cp_tower_top.questId → q_tower` 三处都无法唯一改写。
- **丢失**：`q_festival`（雾谷祭）在 v3 下线且无承接。`q_festival` 任务本身、
  `q_tower.next → q_festival`、`cp_festival_square.questId → q_festival` 三处成为死引用；
  检查点 `cp_tower_top`、`cp_festival_square` 及其检查点链 `next` 也随内容删除而无映射。
- 同档的 `q_herb_gather`、`q_bridge_repair`（除指向 q_tower 的边）、背包道具都能正常迁移，
  报告把「能改的」全部改好、把「不能安全决定的」10 条缺口逐条列出并说明影响；
  该档状态为 `review_required`，导出时只生成报告、不写 `saves/`。

## 坏档样张 `bad/`

- `save-broken.json`：JSON 被截断，解析阶段即失败；
- `save-bad-schema.json`：是合法 JSON，但 `inventory` 是字符串、`quests` 是数组、
  `checkpoints` 是对象，违反各版本结构契约。

批次处理时这两份只在 `reports/` 留下 `invalid` 报告与具体字段错误，不影响其他 5 份。

## 如何复现核对

```sh
cd save-upgrader
npm run verify:samples     # 链 vs 直达深比较 + 上述全部断言 + 批次自检
npm test                   # 15 个单元/集成/CLI 测试
node src/cli.ts preview samples/fixtures        # 看每份档的中文报告
node src/cli.ts export samples/fixtures --out out/manual
```

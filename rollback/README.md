# 输入回滚校验器（Input Rollback Validator）

双人训练原型的确定性回滚网络校验工具。用一份输入文件同时描述“按键原本
发生在哪一步”和“什么时候送达”，复现**按键晚到时，同一回合里闪避和碰撞
的结果为什么会变**，并证明回滚后的最终状态与从第一步就拿到全部有效输入的
离线运行完全一致。

零第三方运行依赖：Node.js ≥ 22.6 原生执行 TypeScript（类型擦除），
测试用内置 `node:test`，画面用浏览器原生 Canvas 2D。

## 目录

```
rollback/
├── src/
│   ├── core.ts       固定步长战斗模拟（纯函数，确定性来源）
│   ├── input.ts      输入文件格式与校验
│   ├── rollback.ts   回滚引擎：预测、快照、重跑、拒收规则
│   ├── offline.ts    离线基准与到达顺序不变性对比
│   └── cli.ts        命令行入口
├── scenarios/        输入文件（targetStep + arriveStep）
├── tests/            node:test 测试（28 个）
├── web/              Canvas 2D 画面（两枚角色标记 + 状态条）
├── traces/           CLI 导出的确定性运行记录
└── scripts/          零依赖构建与静态服务器
```

## 快速开始

```sh
npm test                                   # 全部测试
node src/cli.ts run scenarios/late-dodge.json          # 终端查看回滚全过程
node src/cli.ts check scenarios/late-dodge.json        # CI 校验，失败返回非零
node src/cli.ts run scenarios/late-dodge.json --out traces/late-dodge.trace.json
npm run build                              # 类型擦除生成 web/dist/
npm run demo                               # http://localhost:4174/web/
```

## 固定步长与同一步的处理次序

每步固定 `TICK_SECONDS = 1/60`，`core.ts` 的 `step()` 是纯函数，
相同 `(状态, 输入)` 永远得到相同结果。同一步内严格按以下次序处理：

1. **闪避触发**：满足条件的 `dodge` 扣体力、置无敌（`dodgeRemaining`）。
2. **位移**：闪避中按闪避方向推进，否则按移动方向推进，并夹到场地内。
3. **蓄力**：非闪避、本步未移动且体力为正时增加（碰撞时才会清零）。
4. **体力回复**。
5. **碰撞结算（每步至多一次）**：圆心距 ≤ 碰撞半径时，
   **闪避无敌判定优先于碰撞判定**——本步第 1 段已触发闪避的角色免伤；
   两人都无敌则互相穿过，恰好一人无敌则只惩罚另一方。
6. **收尾**：闪避剩余时间 −1（触发当步的无敌至少覆盖整步）。

状态至少包含：位置 `(x,y)`、体力 `stamina`、蓄力 `charge`、
闪避剩余时间 `dodgeRemaining`，以及累计的碰撞/闪避计数。

## 输入文件格式

```json
{
  "name": "late-dodge-changes-collision",
  "totalSteps": 12,
  "rollbackWindow": 8,
  "events": [
    {
      "targetStep": 9,
      "arriveStep": 11,
      "player": 1,
      "input": { "action": "dodge", "dir": "up" },
      "label": "迟到的闪避"
    }
  ]
}
```

- `targetStep`：按键在逻辑上属于哪一步；`arriveStep`：主机第几步才收到。
- `action`：`none | move | charge | dodge`；`dir`：`left | right | up | down | none`。
- 主机每步只使用已确认输入，缺失时用固定预测（无按键 `none`）补位。

## 回滚与拒收语义

迟到输入到达时（`rollback.ts`）：

- **与预测一致**：预测命中，无需改动。
- **与预测不符且目标步仍在保存窗口内**：恢复目标步开头的快照，
  用真实输入重跑目标步到当前步；旧帧标记 `superseded` 仅用于展示。
- **超出保存窗口**（`tooLate`）：明确拒绝，**不会被悄悄当成当前步按键**。
- 同一玩家同一步：
  - 内容完全相同的再次投递 → `duplicate`，幂等，状态不变；
  - 内容矛盾 → `conflict`，保留先到者，后到者被拒。
- 目标步超出 `totalSteps` → `outOfRange`。

记账不会重复：碰撞/闪避计数只存在于 `GameState` 内，重跑从旧快照重新
执行纯函数，被否决的预测帧不再参与权威状态。

## 正确性判据

1. `compareWithOffline`：回滚运行的**逐帧哈希**与离线运行
   （第一步前即知全部有效输入）完全一致。
2. `compareArrivalOrders`：同一批有效输入在不同到达顺序下最终哈希相同
   （重排只改变同刻事件的处理次序，不改变任何事件的有效性）。
3. 每个状态带 FNV-1a 哈希，`traces/*.trace.json` 是确定性记录，可跨机器对比。

## 预置用例

| 场景 | 说明 |
| --- | --- |
| `late-dodge.json` | **核心用例**：预测中第 9 步两人碰撞（双方扣体力、清蓄力），迟到的闪避让修正后 P1 无敌免伤；另含一条重复投递。 |
| `duplicate.json` | 同一闪避投递三次，只触发一次，最终态与干净运行相同。 |
| `conflict.json` | 同玩家同一步的闪避与蓄力矛盾，后到者被明确拒绝。 |
| `too-late.json` | 超出保存窗口与超出总步数的输入均被拒，窗口内迟到输入仍正常回滚。 |

## 画面

`web/index.html` 只用两枚角色标记（P0 蓝 / P1 橙）和三条状态条
（体力/蓄力/闪避剩余）：

- 红色半透明残影 = 被否决的预测位置，虚线绿环 = 闪避无敌；
- 步号刻度上的红块定位每一次回滚，点击可跳转；
- 侧栏并排显示该步的**预测状态 vs 修正状态**（位置、体力、蓄力、闪避剩余、哈希）。

## 严格类型检查（可选）

运行与测试不需要任何依赖。需要本地严格类型检查时安装一次 TypeScript：

```sh
npm install --no-save typescript@5.6 @types/node@22
npx tsc --noEmit -p tsconfig.json
```

源码只使用可被 Node 原生擦除的 TypeScript 语法（不含 enum、namespace、
参数属性等不可擦除构造），`npm run build` 用内置
`module.stripTypeScriptTypes` 生成浏览器产物。

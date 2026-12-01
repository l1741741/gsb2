# 仓桥起重机 · 俯视回合练习（crane-yard）

用 TypeScript 实现的仓桥/轨道起重机俯视回合制练习：两条轨道上各有一台吊车（1 号机 A 蓝、2 号机 B 橙），
把不同尺寸的箱子（1×1、2×1、1×3 大件）移到指定坑位。纯离散规则引擎 + Canvas 2D 渲染 + 原生 DOM 面板，
**零运行时第三方依赖**；内置两张本地关卡，各带一条已被测试逐条验证的通关动作日志。

## 运行

```sh
cd crane-yard
npm install            # 仅 devDependencies：typescript、@types/node
npm test               # tsc 类型检查 + node:test 全部 36 个引擎/回放/渲染测试
npm run build          # 编译 src -> build/（浏览器 ES Module，导入路径自动改写为 .js）
npm run demo           # 构建后用 python3 在 http://localhost:4176 静态托管，打开 /index.html
npm run test:browser   # 可选：构建并启动无头 Chromium 跑 CDP 浏览器冒烟（26 项检查 + 截图）
```

也可以直接 `npm run build` 后用任意静态服务器托管本目录（例如 `python3 -m http.server 4176`）。

> 浏览器冒烟在受限沙箱中需要 Chromium 的 `--single-process`（脚本已自动处理）；
> 若本机没有 Chrome/Playwright Chromium，该脚本会跳过并提示，不影响 `npm test`。

## 操作

- 鼠标：点击画布上的吊车或右侧「1 号机 / 2 号机」切换；悬停指令按钮查看**预览幽灵与冲突原因**；
  点击指令直接执行；「执行预览指令」按钮可提交当前预览。
- 键盘：`1`/`2` 选车；`←`/`→` 移动；`↑`/`↓` 升降；`G` 挂钩；`R` 落放；`H` 交接；
  方向/动作键第一次按下为预览、再次按下或 `Enter` 执行；`Esc` 清除预览；`Ctrl/⌘+Z` 撤销。
- 回放面板：播放/暂停、逐帧、拖动进度条、导出/导入回放 JSON、载入文本；
  右上角「内置通关回放」或通关浮层「回放我的对局」可观看确定性重放。

## 规则如何对应需求

| 需求 | 实现 |
| --- | --- |
| 每回合可移动、升降或交接；不同高度箱子不能互相穿过；吊车不能凭空交换越过 | 指令集 `move/raise/lower/grab/release/handover` + 双机同步指令。箱子按**三维层叠**判定：足迹相交且竖直层区间相交才冲突，升高一层即可从上方越过（L1 路障教学点）。吊车沿轨道轴保持 `xA <= xB`，同列对齐允许（交接/双机对位），越列交换返回 `CRANE_CROSS` 并高亮 |
| 双机共同托举大件要同步，单机指令不能把一端留在空中 | `heavy` 大件带两个 `mounts` 吊装端；仅一端挂钩是 `grounded + end grip` 待耦合态，此时单机移动/升降返回 `HEAVY_NEEDS_PAIR`；双端挂钩后 `status='coupled'`，一切单机移动/升降/落放返回 `HEAVY_SOLO_COMMAND` 且状态不变；只有 `syncMove/syncRaise/syncLower/syncRelease` 能操作，双机始终同列、等高 |
| 放下后检查承托面和邻接物，不能半个箱子漂在坑上 | `release/syncRelease` 先做体积重叠检查（`RELEASE_OVERLAP`），再做逐格承托检查 `checkSupport`：每格必须在同一高程有地形顶面（地面 z=0 / 坑底 z=-1）或下方已落地箱顶；跨地面+坑口的 2×1 箱子在 z=0 落放返回 `RELEASE_UNSUPPORTED`，并列出/高亮缺承托的格子 |
| 预览、冲突原因、撤销、确定性回放；状态不依赖动画 | `previewAction = applyAction` 同一纯函数试算，返回 `{ok, code, reason, cells, state}`；UI 悬停显示绿色幽灵/红色高亮与中文原因。`GameSession` 维护状态快照栈与动作日志，`undo()` 逐回滚。`runReplay(level, actions)` 从初始状态逐条重放产出帧；无时钟/随机/DOM 依赖，同一日志逐帧深相等。渲染层的 220ms 插值只接收 `{prev,t}` 绘制参数 |
| 一关必须交接、一关需双机同移；失败不消耗步数 | 见下方两关与测试 |

失败指令在引擎层不产生新状态、`steps` 不增加、日志/撤销栈不变；`GameSession.dispatch` 仅在 `ok` 时替换状态并入栈。
测试对每类非法指令都断言了 `steps` 不变与状态深相等。

## 两张内置关卡

### 关卡一 · 交接中继（`l1-handover`，参考解 24 步）

- 12×7 棋盘，上轨 y=1（A 起点 x=1, lift=2），下轨 y=5（B 起点 x=10, lift=2）；交接工位 `x=6`（黄黑交接桥）。
- `pebble` 1×1 小箱在 A 脚边 (1,1)，目标坑 `pit-small` 在 (0,1)：A 降钩→抓→左移入坑→降到底→落放（5 步）。
- `relay` 2×1 交接长箱在 (2,1)，目标坑 `pit-relay` 在**下轨** (8,5)。它只能被上轨的 A 挂钩，
  而 B 的吊钩永远在下轨行；跨轨的唯一途径是 x=6 交接（双机同列、等高 lift=2）。
  沿途 `blocker-a` (4,1) 同高度挡路，A 把长箱升到 z=1 从其上方越过；B 接箱后越过 `blocker-b` (7,5)，
  对准长坑降两次到坑底 z=-1 落放。
- **必要性证据**：内置方案第 19 条是 `handover`，交接前后 `relay.y` 由 1 变为 5；删掉交接重放必然失败。
  引擎中唯一会改写箱子行坐标 `y` 的动作就是 `handover`（有测试对真实关卡状态试算全部非交接动作验证不变量）；
  另有最小同构夹具的 BFS 证明：完整搜索最短解含交接，禁用 `handover` 后状态穷尽无解。

### 关卡二 · 双机大件（`l2-sync-heavy`，参考解 14 步）

- 12×7 棋盘，上轨 y=2、下轨 y=4；金色 `beam` 为 1×3 大件，竖跨两轨，两端 mount 分别在 (3,2) 与 (3,4)，
  A/B 初始都在 x=3、lift=2（箱顶高程 1，需各自降一级再挂钩）。
- 流程：A 降钩、B 降钩、A 挂北端、B 挂南端完成耦合 → `syncRaise` 起吊（z=1）→
  6 次 `syncMove` 到 x=9（第 3 步恰好从低箱 `crate` (6,3) 正上方越过，层不相交）→
  两次 `syncLower` 到坑底 z=-1 → `syncRelease`，三格全部由 `pit-beam` (9,2,1×3) 承托，通关。
- **必要性证据**：BFS 最短解恰好 14 步且含 6 次 `syncMove`；排除 `syncMove` 后 BFS 仅探索 2019 个状态即穷尽、无解。
  测试还断言耦合后 6 种单机指令全部返回 `HEAVY_SOLO_COMMAND`、状态深相等、步数停在 4。

两份参考动作日志在 `src/engine/levels.ts`（`L1_SOLUTION` / `L2_SOLUTION`），
由 `tests/levels.test.ts` 逐条执行验证，并作为 UI「内置通关回放」的日志。

## 代码结构

```
crane-yard/
├── index.html              # 页面骨架（画布 + 侧栏面板 + 回放面板）
├── styles.css              # 深色工业风仪表盘样式
├── package.json / tsconfig*.json
├── src/
│   ├── engine/
│   │   ├── types.ts        # 全部类型与 Action 联合、错误码
│   │   ├── geometry.ts     # 格矩形/层叠碰撞/承托检查/次序/状态键
│   │   ├── levels.ts       # 两张关卡 + 内置通关动作日志
│   │   ├── rules.ts        # createInitialState / applyAction（纯函数）/ 通关判定 / 动作枚举
│   │   ├── session.ts      # GameSession：当前状态、日志、撤销栈
│   │   ├── replay.ts       # runReplay / JSON 序列化解析
│   │   ├── solve.ts        # 确定性 BFS 求解器（测试与必要性证明用）
│   │   └── format.ts       # 动作中文案
│   ├── render/canvas.ts   # Canvas 2D 场景绘制、布局、命中测试、预览幽灵/高亮/插值
│   ├── ui/app.ts           # DOM 接线、快捷键、预览、回放播放器、rAF 动画
│   └── main.ts             # 入口
└── tests/
    ├── engine.test.ts      # 18 个规则测试
    ├── levels.test.ts      # 关卡方案/必要性 BFS/不变量（9 个）
    ├── replay.test.ts      # 确定性与序列化（5 个）
    ├── render.test.ts      # 录制式 Canvas 冒烟（4 个）
    └── browser.smoke.mjs  # CDP 无头浏览器端到端冒烟（26 项检查）
```

## 引擎 API 速览

```ts
import { LEVELS, CANONICAL_SOLUTIONS } from './src/engine/levels.ts';
import { createInitialState, applyAction } from './src/engine/rules.ts';
import { GameSession } from './src/engine/session.ts';
import { runReplay } from './src/engine/replay.ts';
import { solveLevel } from './src/engine/solve.ts';

const level = LEVELS[0];
const state = createInitialState(level);
const result = applyAction(level, state, { kind: 'move', crane: 'A', dx: 1 });
// result.ok === false 时：{ code, reason, cells }，且 state 未被修改、步数未变

const session = new GameSession(level);
session.dispatch(CANONICAL_SOLUTIONS[level.id][0]);
session.undo();                       // 回滚一步
const replay = runReplay(level, CANONICAL_SOLUTIONS[level.id]);
solveLevel(level);                    // BFS 最短解（可 excludeKinds 做机制必要性证明）
```

状态是纯 JSON 数据（`GameState`），可直接 `structuredClone` / 序列化；渲染层与动画永远不回写状态。

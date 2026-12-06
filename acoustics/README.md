# 离线听觉预览与推演工具 (acoustics-preview)

潜行关卡听觉模型的**离线**核查工具：不依赖游戏编辑器，只用 TypeScript 和本地场景表，
推演声音在房间/门洞图上的传播，并给出每一次“听见”的完整依据与可复算报告。

零运行时依赖，仅构建期使用 TypeScript；要求 Node.js 20+。

## 模型规则

1. **场景表**：房间节点带平面坐标，边是门洞。门洞可单向（`oneWay`），可带毫秒刻度的
   开关事件表（`events`）。每条边给出低/高两频段的衰减量与传播用时，所有数值非负，
   响度经衰减后钳制到 0。
2. **传播**：声音在某房间某时刻发出后沿门洞**即时进入下一段**，不在节点等待；
   门状态按声波“进入门的时刻”读取。同一时刻存在多个开关事件时按事件表数组顺序逐条应用，
   数组靠后者胜出。单条路线内同一房间只经过一次（简单路径，路线数有界）。
   同一到达时刻有多条路线时，**每个频段各自取最强信号**，两频段可选中不同路线。
3. **监听员**：按时间线在房间间移动，位置只在信号**实际到达的时刻**读取；
   响度 `>=` 该频段阈值即听见。报告给出频段、响度、来源时间、到达时间和选中路线。
4. **回声合并窗口**：按每名监听员对每个声音的**首次听见时刻**开窗
   `[t0, t0+echoWindow)`；窗内多条可听到达只保留余量（响度−阈值）最大的一条，
   被合并的记录仍在 `suppressed` 中留痕；窗口结束后再次越阈才开启下一窗。
   `echoWindow=0` 表示不合并。
5. **时间轴与导出**：每个声音可查看先后通过的门（进入时刻、到达时刻、进入时响度）、
   关门阻断和监听员位置轨迹；`export` 导出含全部波前与规则说明的 JSON，可逐条手工复算。

## 使用

```sh
npm install --cache "$TMPDIR/npm-cache"   # 仅安装 typescript / @types/node
npm test                                  # 类型检查 + 42 个 node:test 用例

node dist/src/cli.js plan     data/scene-patrol.json            # 简化平面图 + 房间/门/监听员表
node dist/src/cli.js plan     data/scene-patrol.json --at 1500  # 额外显示 t=1500 时各门开闭
node dist/src/cli.js report   data/scene-patrol.json            # 完整推演报告
node dist/src/cli.js timeline data/scene-patrol.json --sound box
node dist/src/cli.js export   data/scene-patrol.json -o replay.json
node dist/src/cli.js validate data/scene-swap.json
```

也可作为库使用：`src/index.ts` 导出 `simulate`、`enumerateSound`、
`evaluateArrivals`、`applyEchoWindows`、`buildTimeline` 与渲染/报告函数。

## 目录

```
src/
  types.ts    输入类型（房间、边、门事件、监听员、声音）
  scene.ts    场景校验、门状态解析、房间图辅助
  engine.ts   波前枚举、同刻按频段选强、回声窗口、时间轴构建
  render.ts   ASCII 平面图与数据表
  report.ts   人类可读报告与复算 JSON 导出
  cli.ts      命令行入口
data/
  scene-patrol.json  近路重门 vs 远路轻门主场景（含边界关门与回声窗演示）
  scene-swap.json    两人位置互换 + 单向通风口场景
tests/              node:test 测试（门时序、边界、合并窗口、单双向门、CLI 等）
```

## 示例场景说明

### scene-patrol.json（近路重门 / 远路轻门）

储藏室 `store` 到休息室 `lounge` 有两条路：

- **近路重门**：store→hall→重门 dHeavy（衰减 35/45）→pantry→lounge
- **远路轻门**：store 直达 lounge 的 dLight（衰减 10/15，用时 60ms）

关键核查点：

- 翻箱子（t=1000，70/60）：岗哨沿**两扇门** store→hall→postA 在 t=1040 听见；
  休息室巡逻员听远路轻门在 t=1060（60/45），近路重门的波前虽也抵达但两频段都更弱。
- 重门在 **t=1500 关闭**，边界敲击同样在 t=1500 于 hall 发声、同毫秒进入重门，
  近路被阻断（报告“关门阻断”区）；把事件表改成同刻 `[{关},{开}]` 则近路放行，
  对应单测验证“同刻按事件表顺序”的规则。
- 走廊拐角脚步（t=2000，25/20）：岗哨 t=2020 可听，而抵达休息室的唯一路线只剩
  low=7/high=0，两频段均低于阈值——即“听不见走廊拐角的脚步”。
- 金属掉落用于回声窗：窗内 t=1270 的较弱到达被 t=1260 的最强记录合并，
  并在“窗内合并”区留痕。

### scene-swap.json（位置互换 + 单向门）

监听员甲、乙在 t=2000/4000 沿走廊互换位置：

- 互换前（t=1000 北房响）：甲在北房原地听见，乙要经两扇门 t=1060 在南房听见。
- 互换后（t=5000 北房响）：乙在北房原地听见，甲 t=5060 在南房听见——结果完全对调。
- 通风口 dVent 是 `north -> duct` 单向门：北房声音可进通风井，反向发声时波前停在井内。

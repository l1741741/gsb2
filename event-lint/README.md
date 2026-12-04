# 动画事件校验工具（animation-event-lint）

本地、确定性、零运行时依赖的 TypeScript 工具。读取**已导出的动画配置**和**播放指令**，
把"命中盒该在哪几帧开、实际在哪几帧开"逐条回放成一份可重看的事件报告，
用来抓变速 / 跳帧导致的重复开盒、循环回绕漏关、混合切换覆盖错乱等问题。

浏览器时间轴和命令行跑的是**同一份引擎、同一份报告结构**：相同输入永远得到相同序列。

## 解决什么问题

动作策划调了攻击动画，命中盒只应在挥到前面的一小段开启，但引擎因为变速或跳帧，
有时把同一段开了两次。本工具把播放过程在"帧坐标"层面完整推演一遍：

- 一次推进跨过多个事件时，按真实边界时刻保留 `enter → fire → exit` 顺序；
- 同一事件在相邻帧 / 同一循环被重复处理时，区分**预期重入（reentry）**与**重复触发（duplicate）**；
- 持续状态在切走、反向、循环回绕时都能可靠结束或恢复，结束仍开启会在报告里暴露；
- 两条动画混合时，事件跟随哪条、何时交接由配置决定，同刻效果次序与帧步大小无关。

## 目录

```
src/
  types.ts      输入/输出类型与语义约定
  crossing.ts   跨边界枚举（确定性的核心：任意帧步 → 固定边界序列）
  lint.ts       配置静态自检（帧范围、组引用、区间重叠、每循环次数）
  engine.ts     模拟器：层运行时、跳转/切换/混合、重入判定、观测对齐
  rechunk.ts    把指令重切成 1 帧小步，验证帧步不变性
  player.ts     报告步进/片段/活跃状态查询（浏览器与 CLI 共用）
  cli.ts        命令行入口
demo/           浏览器时间轴（原生 DOM + Canvas，无框架）
cases/          可复现小案例
tests/          node:test 单元测试
scripts/        批量报告脚本
```

## 核心语义

### 时间模型

- 主时钟以**帧**为单位单调递增；每条动画自带 `fps` 与 `durationFrames`。
- 事件边界是整数帧，区间用左闭右开 `[startFrame, endFrame)`（`endFrame` 允许等于总时长）。
- 播放头内部用**解包坐标** `u = iteration * duration + localFrame`，循环回绕不会让坐标倒退，
  因此"跨循环边界"和"普通跨帧"走同一条枚举逻辑。
- 前向移动取 `u0 < coord <= u1` 的边界（落点算跨过），反向取 `u1 <= coord < u0`。

### 同刻事件的固定次序

边界先按主时钟时刻排；同一时刻再按固定相位 **exit(0) → fire(1) → enter(2)**，
然后是事件定义顺序。混合期跨两层的事件，再按 **old → new** 排（旧动画退出先于新动画进入）。
这套次序纯由配置和几何决定，**不取决于一次 advance 跨了几帧**。

### 跳转 vs 播放

- `advance`：真实播放，枚举跨过的每个边界，通知/进入/退出正常执行。
- `jump`：只对齐状态，**不回放**跨过的事件。落点若在有效区间内，状态按"已开启"对齐，
  并留一条 `classification: "skipped", executed: false` 的记录；被跳过的迭代不参与每循环次数核对。

### 重入（reentry）与重复触发（duplicate）

- **normal**：该迭代第一次经过该边界。
- **reentry**：边界此前已消费过，因反向回穿或新循环而发生真实状态翻转后的再进入。
- **duplicate**：同一条边界在没有状态翻转的情况下被再次处理（典型的"连开两次"），
  引擎会同时产出 `DUP_FIRE` / `DUP_ENTER` 异常。
- **skipped**：跳转对齐或混合期归属另一层，压下不执行的留痕。

### 混合（blend）

每个触发组配置：

- `follow: "old" | "new"`：混合期事件跟随旧动画还是新动画；
- `switchAt: "start" | "end"`：在混合窗口开始（T0）还是结束（T1）交接。

混合窗口内新旧两层的边界被统一收集、按真实主时钟时刻排序后再处理；
T1 作为精确"闹钟"，大步推进时先在 T1 切片再交接，因此同刻的退出/进入次序不会随帧步变化。
混合被 jump/stop 打断时，旧层残留状态以 `skipped` 可靠关闭，绝不泄漏到下一个动作。

## 用法

```sh
npm install
npm test          # 类型检查 + 13 个单元测试

# 单个场景，机器可读 JSON（默认 stdout）
node dist/src/cli.js -i cases/case-a.json
node dist/src/cli.js -i cases/case-c1.json -f text          # 人读表格
node dist/src/cli.js -i cases/case-b.json -o reports/b.json # 写文件
node dist/src/cli.js -i cases/case-c1.json --check-chunk    # 附带帧步不变性校验

# 批量回放全部案例，产出 reports/*.report.json 与 *.txt，并校验不变性
node scripts/run-reports.mjs

# 浏览器时间轴
npm run demo      # 然后打开 http://localhost:4174/demo/
```

浏览器页面可以：加载内置案例或拖入任意 `report.json`、拖动时间轴/单步/自动播放、
填起止帧只看某个片段、查看当前活跃持续状态与近 6 条事件。

## 可复现案例

| 案例 | 覆盖点 |
| --- | --- |
| `case-a.json` | 一次 `advance(12)` 跨过整个命中盒区间 `[8,12)` 与第 10 帧通知，enter/fire/exit 真实顺序保留 |
| `case-b.json` | 循环边界上的区间与第 0 帧通知、反向经过边界、jump 对齐后再进入的重入判定 |
| `case-c1.json` | 混合中途切换：hitbox 随旧动画 T1 交接、trail 随新动画 T0 交接；含一条故意重复的观测日志，被标 duplicate |
| `case-c2.json` | 混合尚未结束被 jump 打断切到第三个动作，旧层残留状态可靠关闭且不回放 |

每个案例都通过 `--check-chunk` 验证：把所有 `advance` 重切成 1 帧小步后，
事件序列与原始大步推进**逐字节一致**。

## 输入结构（摘要）

```jsonc
{
  "masterFps": 30,
  "animations": [
    {
      "id": "attack", "fps": 30, "durationFrames": 20, "loop": false,
      "groups": [
        { "id": "hitbox", "firesPerLoop": 1, "follow": "old", "switchAt": "end",
          "enterAction": "HitboxOn", "exitAction": "HitboxOff" }
      ],
      "events": [
        { "id": "hit_window", "kind": "range", "startFrame": 8, "endFrame": 12, "group": "hitbox" },
        { "id": "whoosh", "kind": "notify", "frame": 10, "group": "sfx", "action": "PlayWhoosh" }
      ]
    }
  ],
  "initial": { "animation": "attack", "frame": 2 },
  "commands": [
    { "t": "advance", "frames": 12 },
    { "t": "rate", "rate": 2 },
    { "t": "jump", "animation": "attack", "frame": 0, "iteration": 3 },
    { "t": "blend", "animation": "heavy", "blendFrames": 10 },
    { "t": "switch", "animation": "dodge" },
    { "t": "stop" }
  ],
  "observations": [ /* 可选：被测引擎自己的事件日志，用于对齐比对 */ ]
}
```

完整字段见 `src/types.ts`。`observations` 提供后，报告的 `observationDiff` 会给出
`matched / missing / duplicate / unexpected`，把引擎实际行为与参考序列逐条对上。

## 退出码

- `0`：回放完成（允许有 warning 级异常）；
- `1`：输入或配置存在 error 级问题，或 `--check-chunk` 发现帧步不变性被破坏；
- `2`：命令行用法或文件错误。

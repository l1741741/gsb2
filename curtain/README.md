# 门帘布料物理本地预览（Curtain Physics Preview）

给横版关卡美术用的本地门帘物理预览：门帘挂点随移动平台（挂架）运动，
碰到箱子/圆桶时自然让开，连接被持续拉长到阈值会断开，并且整套行为
**逐位可复现**。纯 TypeScript、零第三方运行期依赖，浏览器只用 Canvas 2D。

## 需求对应关系

| 需求 | 实现位置 |
| --- | --- |
| 导入门帘结构（结点、连接、固定点、移动挂架、风力时段、圆/矩障碍） | `src/scene.ts` 的 `loadScene` / `buildShortCurtain`；示例 `examples/curtain-scene.json` |
| 每帧绘制结点与当前受力明显的连接 | `src/render.ts` 的 `ClothDebugRenderer`（橙色高亮=受力明显） |
| 播放中移动挂架、松开挂点，看到下落/绕障/重摆 | `demo/app.ts` 的「此刻移动挂架」「此刻松开末端挂点」 |
| 普通播放与卡顿补进同一时间得到相同状态 | `src/replay.ts` 固定步量化；测试 `tests/replay.test.ts` |
| 拉伸达到阈值并持续足够时间后断开，每条只记一次 | `src/engine.ts` 的 `measureLinks` / `breakLink` 与断裂台账 |
| 拖回断裂前再重放只断一次 | `ReplayPlayer.seek` 从零重建 + 引擎 `brokenIds` 台账 |
| 高速挂架靠近箱边不轻易穿到另一侧 | `src/collision.ts` 的 `classifySweep` + 引擎两级扫掠守卫 |
| 无法稳定求解时报告时刻与障碍，不画飞散结果 | `src/events.ts` 的 `StabilityError`；播放器冻结并在画布红条展示 |
| 可重建短帘与固定回放（横移遇障/松开挂点/断裂时长边界） | `src/scenarios.ts` 四套场景；`tests/golden/` 金标准 |
| 对照不同帧率、跳转、单步后的结点与事件 | `tests/replay.test.ts`、`tests/golden.test.ts` |

## 物理模型

- **积分**：Verlet 位置积分，固定步长 `fixedDt`（默认 1/240s）。
- **约束**：位置动力学（PBD）距离约束，默认每步 8 次迭代，按结点质量加权。
- **碰撞**：把结点投影到矩形/圆形障碍外（保留 `nodeRadius` 间隙）。
- **风**：只由「种子 + 时刻」决定的确定性正弦阵风（`src/wind.ts`），无随机数。
- **断裂**：连接拉伸比 ≥ `stretchLimit` 开始累计 `overstretchTime`，
  累计达到 `breakAfter` 当步断裂；拉伸一旦回落到阈值下，计时清零。
  断裂是单向状态并写入事件台账，每条连接至多一条 `break` 事件。

### 防穿透与稳定性守卫

求解分两级，避免高速挂架把帘子拖穿箱体：

1. **挂点前置守卫**（`guardPins`）：挂点由挂架轨道驱动，本步目标确定，
   积分前直接检查「当前位置 → 目标位置」扫掠段。
2. **自由结点求解后守卫**（`guardSolvedState`）：用 PBD 约束与碰撞投影
   之后的真实位置，检查「本步起点 → 最终位置」扫掠段。

扫掠段由 `classifySweep` 分级：

- `tunnel`：两端都在障碍外，但线段内部多点深入障碍（真穿到另一侧）；
  仅沿棱擦过不算。
- `deep`：终点刺入深度超过 `shallowPenetrationLimit`，投影已不可靠。
- `shallow`：轻微刺入，交给碰撞投影正常推开（帘子贴身让开）。
- `clear`：无接触。

出现 `tunnel`/`deep` 或单步位移超 `maxTravelPerStep` 时抛 `StabilityError`，
携带 `time`、`step`、`obstacleId`、`reason`。播放器捕获后冻结，
画布底部红条报告，不会继续绘制发散坐标。

## 确定性保证

引擎不读取时钟、`Math.random` 或任何环境状态：

- 所有推进量化到固定步整数倍，实时播放、卡顿一次性补帧、跳转、单步
  走的是同一条 `advance` 路径；
- `seek` 一律从零重建引擎并重放输入事件，状态只依赖目标时刻，不依赖历史路径；
- 运行中交互（`recordInput`）的事件盖在下一个固定步边界，立即派发与
  日后 seek 重放在同一步生效；
- 金标准 `tests/golden/*.json` 提交在仓库中，物理行为任何变化都会让
  对照测试失败，需要显式 `npm run golden` 更新并人工确认。

## 目录

```
src/        物理引擎、碰撞、风、场景、回放、渲染（纯 TS，无 DOM 依赖的核心）
demo/       浏览器预览（Canvas 2D + 播放控制）
tests/      node:test 测试与金标准
tools/      零依赖构建与金标准生成
examples/   可导入的场景 JSON 示例
dist/       构建产物（git 忽略），浏览器实际加载的内容
```

## 命令

需要 Node.js ≥ 22.6（用到内置 TypeScript 类型擦除，无需安装任何包）。

```sh
npm test     # 38 个 node:test 用例（碰撞/风/场景/引擎/回放/金标准）
npm run build  # 类型擦除生成 dist/（.ts -> .js，扩展名与导入路径一并改写）
npm run golden # 重新生成 tests/golden/ 金标准
npm run demo   # 构建并在 http://localhost:43219/demo/ 起静态服务
```

浏览器打开演示后可：播放/暂停、单步、跳转、变速、模拟 0.4s 卡顿补帧、
在当前时刻移动挂架或松开末端挂点，以及导出回放 JSON。

## 边界与取舍

- 这是给美术调观感的轻量预览，不是完整引擎：没有自碰撞、布料弯曲约束或
  连续碰撞检测（CCD）实体求解；防穿透靠扫掠分级 + 失败上报而非回滚子步。
- PBD 是位置级近似，连接「受力明显」程度用每帧长度残差表达，不是应力张量。
- 断裂计时在固定步网格上累计，因此 `breakAfter` 的有效精度等于 `fixedDt`；
  边界测试正是利用这一点验证「差一步不断、到点才断」。

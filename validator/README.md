# 横版关卡时序校验器（TypeScript）

给关卡作者用的**本地关卡校验器**：用 JSON 描述站台、周期移动台面、定时阻挡区域、入口/出口与角色能力，
在固定步长下做时间扩展的时空可达搜索，输出一条**可按同一套规则重放**的动作序列；
找不到路时区分「可确证没路」与「已到搜索限制」，并标出最后可达的时空位置和实际被挡路段。
附带浏览器回放/调参页面，以及一个「必须在升降台上等够节拍」的完整示例和相位对比实验。

零运行时第三方依赖（仅开发依赖 TypeScript / @types/node）。

## 快速开始

```sh
cd validator
npm install          # 已安装过可跳过
npm test             # tsc 编译 + node:test 23 个用例
npm run validate:wait   # 校验内置示例（相位 0，应有路线）
npm run experiment      # 同一示例：挡板相位 0 vs 4 的 A/B 对比
npm run serve           # 编译并在 http://localhost:4746/web/ 打开浏览器页面
```

CLI 退出码：`0` 找到路线；`2` 确证无路（impossible）；`3` 搜索受限（search-limited）；`1` 配置错误。
可在脚本里用退出码串联。

> 本仓库 `renderer/` 是早先的独立 Canvas 2D 场景基线，与本校验器互不依赖；浏览器页面自己用 Canvas 2D 绘制。

## 需求 6 的示例：升降台 + 伸缩挡板

`examples/wait-lift.json` 是专门设计的对照场景（坐标单位 px，y 向下；`dt=0.05s`，时限 10s）：

- `ground`：入口地面，入口脚底点 `(320, 660)`；
- `lift`：垂直升降台，矩形 `x=430,y=660,w=110,h=24`，三角波 `range=[470,660]`、周期 8s、`phase=4`，
  所以 t=0 恰在低位与地面齐平，t=4s 到高位 `y=470` 与上层通道齐平；
- `ledge`：上层通道 `x=560,y=470,w=560,h=24`，出口在右端 `(1020,432,70,38)`；
- `gate`：伸缩挡板 `(760,250,26,220)`，底面正好落在通道顶面，跳不过去；
  调度周期 8s，默认 `phase=0`、启用窗口 `[0,5)s`（伸出阻挡），即 **t∈[5,8) 收回通行**。

默认相位的校验结果（`npm run validate:wait`）：

```
结论：✅ FOUND —— 找到可重放路线：134 步 / 6.70s 到达出口
动作序列：走 22 步到接缝 → 第 22 步跳跃登上升降台（全程唯一一次跳跃）
        → 走到台右缘 → tick 41–55 在台上原地等待 0.70s 并随台上升
        → 台沿与上层通道对齐后走入通道 → t=5.0s 挡板刚收回时通过 → t=6.7s 到出口
```

只改一个参数——把 `barriers[gate].schedule.phase` 从 `0` 改成 `4`（半个周期）：

```sh
npm run experiment
# 等价于：
node dist/src/cli.js compare examples/wait-lift.json \
  --a 'barriers[gate].schedule.phase=0' \
  --b 'barriers[gate].schedule.phase=4'
```

相位 +4 后，挡板在世界时间上的启用段变成 `[0,1)` 与 `[4,8)`（下一周期 `[12,13)`…），
可通行窗口挪到 `[1,4)` 与 `[9,12)`：

- `[1,4)` 窗口出现时，升降台还没把角色送到能跳上/步入上层的高度（最早约 t=4.0 才到闸门，
  诊断里 gate 的被挡尝试从 **tick 80 / t=4.00** 开始）；
- `[9,12)` 窗口 t=9 才开，角色即使立刻穿过闸门并一路右跑，到时限 t=10（tick 200）最远只到
  `x≈900`，距出口触发区还差约 95px（诊断的最后可达位置）。

搜索在 200 个时间步层内穷尽了声明的时空状态图（约 41.9 万节点、246 万次转移），
结论是 **IMPOSSIBLE（deadline 证明，预算未耗尽）**，不是搜索不足；
gate 累计 2400 次真实被挡尝试，集中在 tick 80–179（t=4.00–8.95 的启用段），
报告给出了按时间均匀采样的具体阻挡线段。浏览器里拖动「挡板相位」滑块到 4，会看到同样的结论变化与红色被挡路段叠加。

## 关卡 JSON 结构

```jsonc
{
  "schemaVersion": 1,
  "id": "wait-lift-gate",
  "name": "……",
  "tick": { "dt": 0.05 },            // 固定时间步长（秒），所有模拟/搜索按此离散
  "timeLimit": 10,                   // 时限（秒），内部换算 maxTicks = round(timeLimit/dt)
  "bounds": { "width": 1200, "height": 720 },
  "character": {
    "width": 26, "height": 34,      // 角色 AABB（左上角 + 宽高，px）
    "moveSpeed": 170,               // 水平最大速度 px/s（每步位移 = moveSpeed*dt）
    "jumpVelocity": 420,            // 起跳初速度大小 px/s（y 向下，起跳为负）
    "gravity": 1600,                // 重力 px/s^2
    "maxFallSpeed": 480             // 下落速度上限 px/s
  },
  "entrance": { "x": 320, "y": 660 }, // 入口脚底点：x=中心，y=支撑面高度
  "exit": { "x": 1020, "y": 432, "w": 70, "h": 38 }, // 出口触发矩形
  "platforms": [
    { "id": "ground", "x": 0, "y": 660, "w": 430, "h": 60 } // 静态矩形台面
    // 周期移动台面：
    // { "id":"lift", "x":430,"y":660,"w":110,"h":24,
    //   "motion": { "axis":"y", "range":[470,660], "period":8, "phase":4, "mode":"pingpong" } }
  ],
  "barriers": [
    { "id": "gate", "x":760,"y":250,"w":26,"h":220,
      "schedule": { "period":8, "phase":0,
        "activeWindows": [ { "start":0, "end":5 } ] } } // 周期内启用（伸出）窗口，半开 [start,end)
  ],
  "search": { "maxNodes": 600000, "cellPx": 4 }        // 可选搜索预算/栅格
}
```

约定与语义：

- **坐标**：与 Canvas 2D 一致，x 向右、y 向下；矩形一律左上角 + `w/h`；时间秒。
- **运动台面**：`axis` 目前支持 `"x"` / `"y"` 水平或垂直矩形台面；`range:[min,max]` 是运动轴左上角坐标极值；
  `period` 为完整往返周期；`phase` 为秒偏移，本地时间 `u = mod(t + phase, period)`。
  - `mode:"sine"`：`t+phase=0` 时位于 `range` 大端（速度为 0 的极端），半周期到小端；
  - `mode:"pingpong"`：三角波，`t+phase=0` 时位于小端；示例用 `phase=period/2` 让升降台 t=0 在低位。
- **挡板**：定时阻挡区域，调度窗口内视为**硬实体墙**；窗口外不存在碰撞。相位滑块改的就是 `schedule.phase`。
- **搜索参数**：`maxNodes` 为时空键去重后的节点预算（默认 200 000）；`cellPx` 是搜索备忘录的位置栅格
  （`0` = 精确定点键，默认；示例用 `4` 加速）。**物理与回放始终在 1/1000 px 定点整数域计算**，
  栅格只影响搜索剪枝/合并；报告里的 `proof.cellPx` 会记录本次穷尽所用栅格。

## 校验规则（搜索与回放共用同一个 `transition`）

1. 全部物理量载入时换算为定点整数（`1px = 1000` 内部单位），平台每 tick 矩形预先计算，
   因此搜索、报告帧、浏览器画面、CLI 重放看到的时序完全一致、逐位可复现。
2. 每个固定步的顺序：**支撑台面随动**（先把角色平移当前支撑台面本步位移，保持贴合）
   → 水平输入位移与 X 轴碰撞推出 → 垂直积分（跳跃脉冲 / 重力 / 下落上限）与 Y 轴
   **扫掠落地 / 顶头**判定 → 启用中挡板的**扫掠穿越检查**。
3. 接触规则一致：AABB 重叠用严格不等号，边/面恰好贴合不算重叠——站在台面上时脚底等于顶面；
   沿台面边缘滑动、贴挡板面站立或擦角通过都不会误判；落地用「上一步脚底在顶面之上/齐平、
   本步穿过顶边」的扫掠穿越，多候选取最高台面；顶头取最先碰到的最低底面。
4. 动作集每步 6 个：水平意图 `dir ∈ {-1,0,+1}` × 跳跃 `jump ∈ {0,1}`；跳跃仅在着地步生效，
   不做二段跳。`dir=0,jump=0` 即原地等待；站在运动台面上时由随动规则携带（上升/下降/水平平移，
   含台面换向）；主动离开包括走向边缘掉落与起跳。
5. 挡板阻挡用角色 AABB 对挡板矩形的 Minkowski 扩张 + 线段开矩形相交：
   只要本步扫掠体在挡板启用的 tick 上**进入挡板内部**（边界接触允许），该动作判为被挡、不生成后继，
   并记录具体线段、挡板 id、tick 与动作。任何被搜索接受的路线，`replay()` 重放都不会撞挡板。
6. 关卡 bounds 四边是不可穿越的边界固体（底边即坠落兜底地面）。

## 搜索结论与诊断

- `found`：时间分层动态规划按 tick 扩张，同一时空键保留**路线质量代价**最小的前驱
  （每步基础代价 1；跳跃 +4、向左回头 +1.5、向右微小奖励，让报告优先给出
  「步行/随动 + 必要跳跃」的可读路线），首次/代价最优命中出口后经代价下界提前停止；
  父链还原动作序列，再用同一 `input` 调 `replay` 生成逐帧数据放进报告。
- `impossible`：节点预算未耗尽且所有时间步层已处理完——
  `proof.kind="exhausted"`（可达层提前穷尽）或 `"deadline"`（走满时限）。
  这是在声明的固定步长/栅格模型内的**确证没路**。
- `search-limited`：达到 `maxNodes`（或配置的 `maxTicks`）预算，`diagnostics.limit` 说明限制类型与数值，
  不能据此断言有无路线；提高预算、调大 `cellPx` 或减小 `dt` 后重试。
- 诊断数据全部来自真实扩张：`blockedGroups` 按挡板汇总被挡次数、tick 范围与时间均匀采样的阻挡线段；
  `lastReachable` 优先选「在挡板前被挡的真实状态」，再补几何上最接近出口的已访问状态
  （带 tick/坐标/支撑/被挡次数/到出口距离）；`reachableSample` 是可达足迹抽样，供浏览器画点。
  不会把「几何上靠近出口但没到过」的位置标成通过。
- 每份报告带 `inputFingerprint`（引擎版本 + 规范化关卡输入含覆盖参数 + 有效搜索预算的 FNV-1a 指纹）。
  浏览器滑块改动后实时重算指纹，与报告指纹不一致即显示「结果已过期」；回放始终播放**报告自带快照**
  对应的帧，不会用新参数偷偷重算。

## CLI

```sh
# 校验（人类可读；加 --trace 输出逐帧表；加 --json 输出完整报告）
node dist/src/cli.js validate examples/wait-lift.json [--set 'barriers[gate].schedule.phase=4'] [--json] [--trace]

# 任意路径覆盖，支持点号与 id 下标，可重复
node dist/src/cli.js validate level.json \
  --set 'platforms[lift].motion.period=10' \
  --set 'search.maxNodes=1000000'

# A/B 对比（--a/--b 可重复，各自一组 --set）
node dist/src/cli.js compare examples/wait-lift.json \
  --a 'barriers[gate].schedule.phase=0' \
  --b 'barriers[gate].schedule.phase=4' [--json]
```

覆盖路径语法：`barriers[gate].schedule.phase`（方括号里是非数字时按 `id` 查找数组元素）、
`platforms[0].motion.period`；值按 `true/false/null/数字/字符串` 推断；覆盖后会重新做结构校验。

## 浏览器页面

`npm run serve` 后打开 <http://localhost:4746/web/>（端口被占用时改 `package.json` 里的端口）：

- 左侧 Canvas 按报告帧绘制：bounds/网格、固定与周期台面、运动行程范围、
  挡板启用斜纹/收回虚线、入口、出口、路线轨迹（已播放段高亮）、当前帧角色与朝向、
  可达足迹点、实际被挡线段（可开关图层）；
- 播放条：⏮/◀/播放暂停/▶|、帧滑块、tick 与时间、0.5/1/2× 倍速；
  下方动作芯片条与当前帧联动，点任意芯片跳到该步；
- 右侧：结论徽章/指纹/摘要/统计/配置警告；**挡板相位、台面周期/相位、时限**滑块拖动后防抖 220ms
  经 Web Worker 重新校验（搜索不卡主线程）；搜索预算与栅格可选；
- 路线与等待段列表、被挡分组（点采样路段跳到对应 tick 并高亮）、最后可达位置；
- 相位对比卡显示加载时基线报告与当前草稿报告的结论/指纹/路线，并可生成完整 A/B 文本说明；
- 「打开本地 JSON」可校验任意符合 schema 的关卡；「重置参数」回到文件原样。

页面必须经 HTTP 访问（ES 模块 + Worker）；不要直接双击 `file://` 打开。

## 代码布局

```
validator/
  examples/wait-lift.json        # 需求 6 对照场景
  src/
    types.ts                     # JSON schema / 解析后表示 / 报告类型
    hash.ts                      # 稳定序列化 + FNV 指纹（Node/浏览器共用）
    schedule.ts                  # 台面周期运动、挡板窗口（纯函数）
    level.ts                     # JSON 解析校验、覆盖参数、定点化与时间序列预计算
    physics.ts                   # 定点步进、碰撞/随动/扫掠挡板、replay
    search.ts                    # 时间分层 DP 时空搜索 + 诊断采集
    diagnostics.ts               # 被挡分组/最后可达/足迹/等待段
    validate.ts                  # 顶层 API：解析→搜索→同输入重放→报告
    report-text.ts               # CLI 中文文本/A-B 对比格式化（浏览器也复用）
    cli.ts                       # validate / compare 命令
    web/
      render.ts                  # Canvas 2D 场景绘制
      worker.ts                  # 校验 Worker
      main.ts                    # 页面状态、滑块、回放、面板
  web/index.html, web/styles.css
  test/                          # node:test（编译到 dist/test 后运行）
```

## 范围与已知取舍

- 台面运动目前只支持单轴（水平或垂直）矩形；挡板是「周期窗口内整体启用」的矩形硬墙，
  未建模伸缩动画过程、可移动挡板、单向平台、斜坡与刚体堆叠。
- 角色是单个 AABB，水平速度由输入即时给定（无加减速曲线），跳跃为固定脉冲、无土狼时间/缓冲；
  这些规则在 `physics.ts` 与本文件中是校验器的**参考语义**，作者应让编辑器/游戏运行时与之一致
  （或把同一套规则移植回编辑器）。
- `cellPx>0` 的栅格去重是搜索备忘录抽象；找到的路线始终经精确定点 `replay` 复验，
  但 `impossible` 证明是相对该栅格模型的；需要最严格结论时把 `search.cellPx` 设为 `0` 并提高 `maxNodes`。

# 游戏手柄输入配置校验器

用 TypeScript 把“动作 / 组合键 / 允许的操作状态”放在一张本地表里，验证两件事：

1. **静态**：哪些不同动作可能同时生效而优先级规则消不了歧；哪些绑定在所有可达状态里都触发不了。
2. **回放**：喂入带时间戳和设备编号的键/轴事件，输出按时间排序的动作触发/释放记录，复现“按住肩键再推摇杆同时触发两个动作”这类设置界面单键检查发现不了的问题。

零运行时依赖，Node.js 22+ 直接运行 TypeScript（类型擦除），`typescript` 仅用于 `tsc --noEmit` 类型检查。

## 快速开始

```sh
npm install          # 只装 typescript / @types/node（devDependencies）
npm test             # 39 个 node:test 用例
npm run typecheck    # 严格模式类型检查
npm run demo         # 冲突配置 vs 修正配置：静态报告 + 5 个回放场景
npm run replay -- fixed configs/sample-events.json
npm run replay -- conflicted --report
```

## 输入模型（src/types.ts）

| 概念 | 说明 |
| --- | --- |
| `ButtonUnit` | 数字键，只有 `code`。 |
| `AxisUnit` | 带方向（±1）和双阈值的轴。方向化轴值 `x = direction * value` 走施密特触发：未激活时 `x >= activateThreshold` 才激活，已激活时 `x <= releaseThreshold` 才松开，两阈值之间为迟滞区，避免临界点抖动。轴值范围 [-1, 1]。 |
| `Binding` | 1..3 个输入单元的组合 → 一个动作，声明所属状态、可选的按下/释放状态转换和子集恢复策略。 |
| `InputConfig` | 初始状态、状态定义（含遮挡列表）、状态机边、全部绑定。 |

同一物理输入（同轴同方向）在所有绑定里必须使用相同阈值，规范化阶段会报错——设备级施密特触发器只有一份状态。

## 引擎语义（src/engine.ts）

### 状态叠加与遮挡

- 状态是一个栈，绑定的转换可以 `push` / `replace` / `pop`。
- 绑定**有资格**的条件：它的某个所属状态仍在栈中（覆盖层是叠加的，未被遮挡的下层动作继续有效），且栈中没有任何一层的 `blockedActions` 挡住它的动作。
- 例：`quickWheel` 遮挡 `moveForward/moveBack` 后，轮盘打开期间摇杆只表示轮盘选择；不遮挡时（冲突配置）移动和轮盘选择会同时触发。
- 绑定可声明 `transition`（按下时）与 `releaseTransition`（释放时），因此“按住 LB 开轮盘、松开 LB 关闭”不需要额外的反向绑定。转换在一轮全设备 reconcile 结束后统一应用，不会产生同一时刻的瞬时伪记录。

### 组合优先与子集恢复

- 组合被全部按住即满足；满足中的**严格超集组合压制子集绑定**。
- 压制结束后子集何时恢复，由 `subsetResume` 决定（全局默认 + 绑定级覆盖）：
  - `immediate`：组合成员松开后，仍按住的子集立即恢复触发；
  - `waitForNewPress`：子集进入锁定，必须等它自己的输入出现新按下才重新武装。
- 子集输入彻底断开时锁会清除，下一次按下正常触发。

### 同动作去重

同一动作的多条绑定（左手/右手两套按法）只产生一个动作实例：任一候选仍按住就维持，全部候选断开才释放一次。

### 多设备

- 每台设备独立维护按键集合、轴触发器、压制记录、锁和激活动作。
- `disconnect` 只释放该设备自己的动作并丢弃其运行时；重连等于干净设备，旧按住状态不残留。其他设备与全局状态栈不受影响。
- 事件时间戳必须单调不减；`replay()` 会先按时间排序（同时间保持输入顺序）。

## 静态分析（src/analyze.ts）

先 BFS 枚举状态机可达的全部状态栈（上限 256 个、深度 10，超限会在报告里注明截断），再产出两类发现：

- **`ambiguous-actions`**：不同动作、共享输入单元、合并后物理上可同时满足、且不存在严格超集关系。完全相同组合标 `equal`，部分重叠标 `partial-overlap`。每条发现附带可达栈和一组可观察复现条件（按住哪些键、轴的激活区间 `[activate, 1]` 与迟滞区间 `(release, activate)`）。
- **`unreachable-binding`**，三种成因：
  - `state-unreachable`：所属状态不可达（含引用未声明状态）；
  - `always-blocked`：每个包含其所属状态的可达栈都有层遮挡该动作；
  - `unsatisfiable-chord`：组合内部矛盾，如同一轴的相反方向。

结构性问题（重复 id、非法阈值、组合超三键等）进入 `schemaErrors`，但不会中断其余分析。

## 两份内置配置（configs/）

| 预埋问题 | conflicted | fixed 的修法 |
| --- | --- | --- |
| 按住 LB 推摇杆双触发 | quickWheel 不遮挡 move*，轮盘选择复用移动轴 | quickWheel 遮挡 move*，同轴只表示轮盘 |
| A 键单键双绑 | explore 下 jump 与 confirmDialog 同组合 | 按状态分流（explore=jump，dialog=确认） |
| inspect / grab 部分重叠 | X+RB 与 X+Y，优先级规则无法消歧 | inspect 改 X+RB+Y，成为 grab 的严格超集 |
| photoMode 不可达 | 绑定未声明的 ghostState | 补全 photoMode 状态与转换 |
| comboA 不可满足 | 同轴相反方向互斥 | 改为两个不同轴 |
| revive 永远被遮挡 | 只属于 dialog，而 dialog 遮挡 revive | 改绑 explore |

`configs/scenarios.ts` 提供五个回放序列：肩键开轮盘、轴阈值来回擦、第二只手柄中途断开、子集恢复、同动作双绑定交替。`scripts/compare.ts` 会并排比较两份配置的结果，并额外对照两种子集恢复策略。

## 目录结构

```
src/        类型、施密特轴、组合关系、规范化、引擎、静态分析
configs/    conflicted.ts / fixed.ts / scenarios.ts / sample-events.json
tests/      node:test 用例（基础输入、状态、优先级、分析、回放、边界）
scripts/    compare.ts 对比演示；replay.ts 通用回放 CLI；format.ts 表格渲染
```

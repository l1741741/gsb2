# gsb2 对白校验工具（dialogue-lint）

一个零运行时依赖的本地 TypeScript 工具，用来在**状态组合**层面校验分支对白图。普通全文搜索只能找静态文本，找不到「站在某个任务状态才会遇到」的断句；本工具把节点展开成「节点 × 可达状态」的积图，按真实可达路径检查问题，并给出能重新走通的最短选择路径。

全部分析在本地完成，不发任何网络请求。

## 它检查什么

1. **断链**：选择指向了不存在的节点。断链不会让整图分析中止，工具会跳过那条坏边、继续分析其余可达部分，并给出走到坏选择的最短路径。
2. **无可用选择（死路）**：节点声明了选择，但在某个可达状态下全部被条件挡住。同一句台词在不同状态下分别报告，状态键不同即视为不同问题。
3. **永远读不到的台词**：从起点在任何可达状态下都到不了的节点。
4. **陷阱状态组**：可以一直打转、且组内任何配置都到不了正常结尾的状态组。
5. **回访环（允许存在）**：能走到正常结尾的环。工具标注每个出口，并区分：
   - `always`：进环即可用的出口；
   - `gated`：入口状态下被挡住、必须先在环内改变状态才打开的出口。

每个发现都附带**最短选择路径**（逐步的条件求值与值变化），策划可以照着小样本重放。

## 数据模型

图是一个 JSON 文件，结构见 [`graph.schema.json`](./graph.schema.json)，样本见 [`samples/`](./samples)。

- 变量是**有限域**：布尔标记（`true/false`）或有限枚举（字符串值域）。在 `variables` 里声明默认状态 `initial`。
- 选择条件 `when` 是一棵布尔树，叶子是单变量断言（`eq`/`neq`），内部用 `and`/`or`/`not` 组合。
- 选择生效时通过 `effects` **原子**应用一组赋值；同一条选择内不允许对同一变量赋值两次（加载期报错）。
- 节点没有 `choices`（或为空）即正常结尾节点。
- `start` 声明起点。

## 命令行用法

先构建：

```sh
npm install
npm run build      # 产出 dist-cli/（命令行）与 dist-web/（重放页）
npm test           # 编译测试并运行（21 个用例）
```

全量分析（发现问题时退出码为 1，图/参数错误为 2，加 `--json` 输出结构化结果）：

```sh
node dist-cli/src/cli.js analyze samples/mutex-trap.json
node dist-cli/src/cli.js analyze samples/kitchen-sink.json --json
```

逐步重放一条路径，打印每步生效条件与值变化：

```sh
node dist-cli/src/cli.js replay samples/revisit-exit.json \
  --steps "enter ask_rumor buy_wine say_goodbye finish_secret"
```

校验两种同义步骤写法的定位结果是否一致：

```sh
node dist-cli/src/cli.js equiv samples/revisit-exit.json \
  --a "enter, ask_rumor, buy_wine, say_goodbye, finish_secret" \
  --b "street#1 tavern#1 tavern#2 tavern#4 secret_path#1"
```

### 路径步骤的三种同义写法

可混用，逗号/空白/换行分隔，解析后等价：

| 写法 | 含义 |
| --- | --- |
| `choice_id` | 裸选择 id（图内唯一） |
| `node_id:choice_id` | 节点锚点 + 选择 id |
| `node_id#2` | 节点锚点 + 该节点第 N 个选择（1 基） |

无论用哪种写法，重放都会生成与写法无关的**规范化定位指纹**（节点锚点 + 选择 id + 步骤前后规范化状态键）。状态键由变量名排序后拼接，因此同值不同插入顺序的状态得到完全一致的定位。

## 本地重放页

```sh
npm run demo       # 构建并启动 http://localhost:4174/
# 或已构建后：
npm run serve
```

页面功能：

- 加载内置样本或本地 JSON 图文件；
- 逐步走路径，列出每一步**生效的条件**（含实际值 vs 期望值对照）和**值变化预览**；
- 实时展示当前状态、可用/被挡选择、定位指纹、已走步骤；
- 同屏展示该图的完整文本分析报告；
- 「按路径文本重放」与「同义输入顺序一致性比对」两个面板，直接验证定位稳定性。

页面与命令行共用同一套编译后的引擎（`src/`），不重复实现逻辑。

## 内置样本

| 文件 | 场景 | 预期发现 |
| --- | --- | --- |
| `samples/revisit-exit.json` | 回访酒馆，环内刷出 `favor` 后才能走小路离开 | 1 个回访环；`say_goodbye` 是 gated 出口，`force_path` 是 always 出口；无问题 |
| `samples/mutex-trap.json` | 拿钥匙与破封印互斥，`has_key=true 且 door_seal=broken` 永远凑不齐 | 1 个陷阱状态组；结尾 `freedom` 台词不可达；无死路误报 |
| `samples/two-entries-one-stuck.json` | 两个入口汇到同一 `gate` 节点，仅假文书入口卡死 | 1 个死路（精确到假文书状态）；真文书入口正常 |
| `samples/kitchen-sink.json` | 综合故障 | 断链、条件死路、不可达台词各一 |

## 实现概览

- `src/types.ts`：数据模型。
- `src/conditions.ts`：条件求值/解释、规范化状态键、原子赋值、加载期静态校验。
- `src/analyzer.ts`：积图 BFS、可达性、Tarjan 强连通分量、按节点集合归并环/陷阱组、最短路径重建。
- `src/replay.ts`：步骤写法解析与逐步重放引擎。
- `src/report.ts` / `src/cli.ts`：文本报告与命令行。
- `web/`：本地重放页（编译进 `dist-web/`）。
- `tests/`：基于 Node 内置 test runner 的单元/样本测试。

### 规模与限制

状态空间是有限域的笛卡尔积，配置数随变量数**指数增长**。本工具面向策划小样本，积图保存在内存、Tarjan 用递归实现。样本变大时需要改迭代版 Tarjan 并外存化，这不在当前范围内。

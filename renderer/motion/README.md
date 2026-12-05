# 动作过渡校样工具（Motion Transition Proofer）

角色在转弯跑动时要从直跑动作过渡到左转/右转。最典型的伪影是：**切换瞬间同一只脚还踩在地面上，普通混合却已经把这只脚滑开了一截**。本工具是一个零运行时依赖的 TypeScript 校样台：导入文本动作片段，设置任意相位的切换、过渡时长与目标动作，在同一张地面轨迹图上同时回放

- 原始源片段、原始目标片段的根节点与双脚世界轨迹；
- **普通混合**（根/朝向/脚局部偏移交叉淡化后重建世界脚）的结果；
- **保留支撑脚**（以切换前已踩住的脚为硬约束做根补偿）的结果；

并给出锚点、目标落点、双脚约束冲突时间、±180° 接缝与腾空段的诊断。拖时间条与顺播调用同一个纯求值函数，同一时刻必然得到相同轨迹与诊断。

## 快速开始

```sh
cd renderer

npm test            # node --test：既有 Canvas 渲染器测试 + motion/tests 全部 TS 测试（31 项）
npm run typecheck   # tsc --noEmit 严格类型检查（需要 npm install 过 devDependencies）
npm run build:web   # 用 Node 内置类型剥离把 TS 构建到 motion/web/runtime/（零第三方构建依赖）
npm run smoke:ui    # 用桩 DOM + 真实样张冒烟构建产物的引导与首帧渲染（需先 build:web）
npm run verify:web  # build:web + smoke:ui
npm run demo        # 先自动 build:web，再在 renderer 目录起 python 静态服务（端口 4173）
```

然后打开：

- 动作校样台：<http://localhost:4173/motion/web/>
- 既有 Canvas 场景基线：<http://localhost:4173/demo/>

不装任何依赖也能跑测试：Node.js 22.6+（本仓库验证于 v22.23）原生支持剥离 TypeScript 类型，`npm test` 直接执行 `.test.ts`。浏览器使用的是 `npm run build:web` 产出的 `motion/web/runtime/*.js`（已随工作区生成；改动 `motion/src` 或 `motion/web/main.ts` 后重新 build 即可，`npm run demo` 会自动构建）。

## 文本动作片段格式

片段是 UTF-8 行式文本（`.clip.txt` 或任意 `.txt`），`#` 与 `;` 之后为注释，空行忽略。

```text
name = run_straight          # 片段名（也支持 name: x / name x；缺省用文件名）
cycle = 1.0                  # 周期长度（秒）；缺省取最后一个采样时刻
# 采样块：samples ... end，每行 8 个数字，按时间升序
# t(秒) root_x root_y heading_deg footL_x footL_y footR_x footR_y
samples
0.00  0.00 0.00   0.0   -0.10  0.10   0.10 -0.10
...
1.00  1.20 0.00   0.0   -0.10  0.10   0.10 -0.10
end
# 着地区间：contact <L|R> <开始秒> <结束秒>（裸 `L 0.8 1.25` 也可以）
contact L 0.80 1.25          # 结束 > cycle：跨越循环边界
contact R 0.30 0.70
contact L 0.90 0.10          # 结束 <= 开始：跨环简写，结束自动 +cycle（→ 1.10）
```

约定与能力：

- 采样行首行 `t=0`、末行 `t=cycle`。末行是“下一周期同一相位”的端点：根坐标承载一个周期的累积位移 `D`，朝向列承载一个周期的无界漂移（原始值仍按 `[-180,180)` 书写），双脚相对偏移回到周期初姿态。
- 相邻采样间隔任意（行间距不必相等）；不同片段可以有不同周期与采样间隔（自带样张分别为 `1.00s/0.05s`、`0.80s/0.08s`、`0.90s/0.10s`）。
- 朝向以角度给出，允许 `179` 与 `-179` 这样的跨接缝原始值；解析时相邻采样按**短方向**展开为连续无界角（`179° → -179°` 解释为 `+2°`，插值连续经过 `±180`，不会走 `-358°` 长路径）。
- 着地区间按周期重复；跨循环的着地（如 `[0.80,1.25]`，cycle=1.0）在循环边界两侧被识别为同一次着地。
- 解析错误带行号（空文本、少于两行、时间非升序、末行与 cycle 不一致、非数字等）。

坐标约定（与 Canvas 2D 一致）：地面平面 `x` 向右、`y` 向下（米）；朝向 `θ` 弧度，`θ=0` 指向 `+x`，增大在屏幕上顺时针。脚的相对偏移 `(a,b)` 为根局部坐标（`a` 沿前向、`b` 沿局部侧向），世界脚位置 = `root + Rot(θ)·(a,b)`，`Rot` 与 `ctx.rotate` 相同。

## 自带直跑转弯样张

`motion/samples/` 下三个片段由 `motion/scripts/generate-samples.mjs` 生成（`npm run samples` 可重新生成，数值确定）：

| 文件 | 角色 | 关键内容 |
|---|---|---|
| `run_straight.clip.txt` | 源（直跑） | T=1.00s、dt=0.05s；根沿 +x 1.20 m/s，每周期位移 1.20m；左脚着地 `[0.80,1.25]` **跨循环边界**，切换相位 φ=0.9 时左脚正是锚点；`[0.25,0.30]`、`[0.70,0.80]` 两段双脚腾空 |
| `turn_seam.clip.txt` | 默认目标（转弯） | T=0.80s、dt=0.08s；朝向原始列 `179.0 → -179.0`（无界展开 179→181，整周期漂移 +126°）；R 脚落点 `(≈-0.42, 0.06)` 与源锚点 `(0.15,-0.10)` 构成**双脚约束冲突** |
| `turn_right.clip.txt` | 对照目标（缓右转） | T=0.90s、dt=0.10s；朝向 `0 → -95°` 无接缝，用于切换目标动作对照 |

默认校样参数（`motion/src/scenario.ts` 的 `DEFAULT_SCENARIO_PARAMS`，UI 与测试共用）：源 `run_straight`、目标 `turn_seam`、源相位 φ=0.90s、目标相位 0、过渡 D=0.80s、切换前保留 0.5s、过渡后保留 1.0s、smoothstep。

该默认场景的诊断结果（测试锁定）：

- 锚点：左脚 L，世界固定点 `(0.150, -0.100)`，源接触实例 `[0.80,1.25]`（跨环），会话生效窗 `t∈[0.40,0.85]`（切换时刻 tSwitch=0.5）。
- 普通混合在锚点窗内的最大滑动约 **0.119 m**（t≈0.84s）；保留支撑脚结果的锚点误差 `< 1e-9 m`。
- 目标落点：右脚 R，片段时刻 0.24s → 会话 `t=0.74s`，世界点 `(-0.420, 0.060)`；普通混合在该时刻偏差约 **0.714 m**。
- 冲突区间约 `t∈[0.74,0.85]`，峰值反推根间距约 **0.71 m**（t≈0.74s）；冲突中主锚点仍精确保持，结果逐帧有限、可重放。
- 接缝事件：`turn_seam` 在 t=0→0.08s 从 179° 到 -179°，短方向增量 +2°。

## 时间线与两种混合

会话时间 `t ∈ [0, lead+D+tail]`，切换发生在 `tSwitch = lead`：

```
|<-- lead=0.5 -->|<------ D=0.8 ------>|<-- tail=1.0 -->|
0               tSwitch=0.5           1.3            2.3
```

- 源片段时间 `uS(t) = φ + (t - tSwitch)`；目标 `uT(t) = tp + (t - tSwitch)`。
- 权重 `w(t)`：切换前 0、切换后 1，可选 smoothstep 或 linear。
- 两条片段在切换点对齐到同一会话世界：根都平移到切换点为原点；目标朝向按整数圈选择最短分支与源对齐（`round((hS0-hT0)/2π)`），之后在**连续无界朝向空间**线性插值，保证混合朝向本身也不跨缝跳变。
- **普通混合**：`root = lerp(RS, RT, w)`、`heading = lerp(hS, hT_aligned, w)`、`footLocal = lerp(lfS, lfT, w)`，再用混合根/朝向重建世界脚。这是引擎中常见的局部姿态交叉淡化，因此被锚定的脚会随混合滑开。
- **保留支撑脚**：每帧收集生效约束（切换瞬间源片段正在着地的脚 → 源锚点，优先级 0；切换后时间窗内最早的目标接触开始 → 目标落点，优先级 10）。以最高优先级约束为主锚，用混合后的局部脚偏移反推根 `R* = P − Rot(h)·local`，使主锚脚精确落在固定着地点；其余脚随 `R*` 与混合局部偏移自然运动。无约束生效时锁定结果与普通混合完全一致（腾空段自然移动）。
- **冲突判定**：当两个不同脚的约束同时生效时，分别反推所需根位置 `R_i = P_i − Rot(h)·local_i`，间距 `Δg` 超过阈值（默认 0.03m）即记为冲突。诊断在密网格上扫描并合并连续区间、细化峰值时间；求解器按优先级确定性地满足源锚点，目标脚的残余误差与红色误差线即冲突的可视化。任何时刻的结果都是纯函数输出，不会因冲突而中断或产生非确定状态。

## 界面与交互

- 左栏：片段导入（自带样张按钮 / 粘贴文本 / 选择 .txt 文件）、源/目标下拉、源相位滑条（含“相位 0 / 50% / 接缝相位 0.90”快捷按钮）、过渡时长、目标相位、混合曲线、支撑脚选择；播放/暂停/回起点、循环、速度；时间条；五个图层开关。
- 主区：地面轨迹 Canvas（自适应包围盒与米制网格；蓝=原始源、橙=原始目标、红=普通混合、绿=保留支撑脚；L 实线/R 虚线；金色菱形=锚点、紫色方块=目标落点；冲突时绘制反推根之间的红色虚线、× 标记与未满足误差线）；时间轴 Canvas（四行双脚接触条带映射到会话时间、过渡窗、金色/紫色约束描边、红色冲突行、刻度与播放头，可点击/拖动寻帧）；诊断卡片（锚点、目标落点、冲突列表与“跳到峰值”、接缝、腾空段）；当前时刻四种结果的坐标/朝向/权重读数表。
- 键盘空格切换播放（焦点在表单控件时除外）。

## 代码结构

```
motion/
  src/
    math.ts       # 向量、角度折回/展开、旋转、缓动、坐标约定
    format.ts     # 文本片段解析与 ClipFormatError（带行号）
    clip.ts       # 周期采样、跨循环根位移累积、接触实例/窗口、腾空段、接缝检测
    session.ts    # ScenarioConfig / MotionSession.frame(t) 纯求值、锁脚求解、diagnose()
    scenario.ts    # 自带样张清单与默认参数（UI 与测试共用）
    trajectory.ts # 地面视图模型、自适应相机、时间轴条带、网格步长
    drawGround.ts # Canvas 2D 地面轨迹绘制（只读模型）
    drawTimeline.ts# Canvas 2D 时间轴绘制与指针换算
  web/
    index.html    # 页面结构与全部控件
    styles.css
    main.ts       # UI 控制器：状态、播放循环、事件、诊断 DOM
    runtime/      # build:web 产物（浏览器 ESM；已生成）
  scripts/
    generate-samples.mjs # 生成 samples/*.clip.txt
    build-web.mjs        # 零依赖 TS 剥离 + 说明符重写 -> web/runtime
    smoke-ui.mjs         # 桩 DOM + 真实样张的构建产物冒烟
  samples/        # 三个自带文本片段
  tests/          # node:test 套件（format / math-clip / session / draw + helpers）
```

核心 API 示例（Node 中可直接跑 TS，或在浏览器中用构建产物）：

```ts
import { parseClipText } from './motion/src/format.ts';
import { buildClipModel } from './motion/src/clip.ts';
import { MotionSession, createScenarioConfig } from './motion/src/session.ts';

const clip = parseClipText(fs.readFileSync('run_straight.clip.txt', 'utf8'), 'run_straight');
const source = buildClipModel(clip);
// target 同理……
const session = new MotionSession(createScenarioConfig(source, target, {
  sourcePhase: 0.9, duration: 0.8, curve: 'smoothstep',
}));
const frame = session.frame(0.78);   // 任意时刻纯求值
console.log(frame.plain.feet.L, frame.locked.feet.L, frame.conflict?.gap);
const diagnosis = session.diagnose(); // 冲突区间 / 滑动量 / 落点核对 / 接缝
```

## 验证

- `npm test`：31 项测试全部通过，覆盖解析（三种样张参数、跨环接触、简写、错误行）、短方向角度展开、跨循环根累积与锚点世界恒定、接触判定、腾空段、默认场景五项需求的端到端断言、确定性/双实例/拖条与顺播同路径、锁脚零误差、冲突区间与峰值、Canvas 录制上下文绘制契约与时间轴换算。
- `npm run typecheck`：strict 模式零错误（含 `noUnusedLocals`）。
- `npm run verify:web`：构建 9 个浏览器模块并用桩 DOM 引导 `main.js`、加载真实样张、断言 5 张诊断卡片、4 行帧表与数千条绘制命令。
- 已用 `python3 -m http.server` 验证页面、CSS、runtime 模块与三个样张文件均以 200 提供。
- 本机沙箱禁止启动真实浏览器（Mach 端口/Launch Services 被 Seatbelt 拒绝），未做像素级浏览器截图；视觉最终确认请在浏览器打开上述 URL，或在仓库外终端执行 `cd renderer && npm run demo` 后访问 <http://localhost:4173/motion/web/>。

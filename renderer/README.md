# Canvas 2D 粒子预览工作台（Particle Studio）

一个零依赖、纯本地的浏览器粒子预览工具，面向特效美术调**喷洒**与**烟尾**：
配置发射器路径、发射速率、初速度范围、寿命和颜色/大小曲线，拖动时间条即可在
**世界坐标**与**局部跟随**两种空间下比对粒子在发射器移动、急转后的留存结果。

核心模拟是与 DOM 无关的纯 ESM 模块，时间轴上的每一帧都是
`collectStates(compiled, t)` 的纯函数结果 —— 与播放速度、暂停次数、帧率和
浏览器刷新快慢无关；向回拖、再跳向前，同一时刻的粒子数量、位置、年龄和
指纹（fingerprint）完全一致。

## 运行

需要 Node.js 20+（测试）和任意现代浏览器。无需安装依赖、无远程资源。

```sh
cd renderer
npm test                 # 23 个 node:test 用例（含确定性 / 上限 / 端点 / 渲染契约）
npm run demo             # 从 renderer 目录起静态服务器（端口 4173）
```

然后打开：

- 粒子工作台：<http://localhost:4173/particles/>
- 原有静态场景基线：<http://localhost:4173/demo/>

如果 4173 被本机其他进程占用（例如另一个任务的服务器），换一个端口即可：

```sh
cd renderer
python3 -m http.server 4181
# 打开 http://127.0.0.1:4181/particles/
```

页面支持 URL 参数便于固定时刻复核：`/particles/?preset=sharp&t=1.9&pause=1`
（`preset` 可选 `sharp|spray|smoke|blank`，`t` 为秒，`pause=1` 打开即暂停）。

## 内置示例

默认加载 **`sharp` 急转对比场景**：一条 3 关键点的 L 形短路径
`(200,500) → (620,500)（t=1.6s 急转）→ (620,190)（t=3.4s）`，
同一位置、同一时间窗发出两组粒子：

| 发射器 | 空间 | 外观 | 参数要点 |
| --- | --- | --- | --- |
| 世界坐标 · 喷洒 `world-spray` | `world` | 青色圆形、`lighter` 叠加、带短拖尾 | 80 个/秒；速度 120–240；寿命 0.8–1.3s；出生继承路径速度 |
| 局部跟随 · 烟尾 `local-smoke` | `local` | 暖橙色圆形、普通透明、随年龄放大 | 22 个/秒；速度 14–42；寿命 2.6–3.8s；半径 7→30、alpha 衰减到 0 |

推荐比对时刻用时间轴下方的快捷标记：`关键点 1.60s`（急转）、拖到
`1.90s`（转弯后 0.3s）或 `2.60s`。在 `1.90s`：世界组中急转前出生的粒子
沿旧水平方向留在转角右侧（速度方向近 +x），急转后出生的粒子沿新朝向
（−y）飞出；局部组整团始终围绕当前发射器并随转角甩动。右上角指纹在反复
拖动到同一时刻时保持不变。

## 功能与需求对应

1. **配置驱动 + 种子**：右侧面板可编辑路径关键点（也可在勾选“编辑路径”后
   直接在画布拖拽编号手柄）、发射方式（持续速率 / 固定时刻一束）、初速度
   区间、喷射方向与展开角、寿命区间、大小曲线、颜色+alpha 曲线、原始图形
   （圆 / 方 / 环）、混合方式；场景种子与每个发射器的种子均可指定，随机数
   来自确定性的 mulberry32 流。配置可导出 / 导入 JSON，并自动存到
   `localStorage`。
2. **两种空间 + 路径转动**：
   - `space: "world"`：粒子在世界坐标中按 `出生点 + 速度·年龄` 运动；
     出生速度方向取发射瞬间发射器朝向，可选叠加当时的路径速度
     （`inheritEmitterVelocity`）。粒子出生后不再受发射器影响。
   - `space: "local"`：粒子在发射器坐标系内运动
     `pLocal(age) = p0 + vLocal·age`，绘制时套用**当前时刻**的发射器变换
     `E(t)`（平移 + 旋转），因此路径急转时整团粒子跟着转动/平移。
   - 路径朝向默认取当前段方向 `atan2(dy,dx)`，在关键点时刻切换到出射段，
     急转产生瞬时航向跳变；关键点也可用 `angle`（弧度，面板里填角度）覆盖。
3. **时间确定性**：编译阶段一次性生成完整粒子台账（发射时刻、固定顺序的
   随机采样、上限裁决）；求值阶段只按 `t` 过滤和插值，不累积状态。测试验证
   乱序拖动 / 反复跳转 / JSON 往返重编译后的快照逐字段一致。
4. **并发上限与固定规则**：`cap` 为同屏存活粒子上限（空 = 不限），
   `capPolicy` 三选一：
   - `drop`：达到上限时丢弃本次新粒子（默认，规则固定为“最新请求丢弃”）；
   - `oldest`：回收存活中出生最早的粒子（同 birth 按序号），其 death 提前到
     回收时刻，新粒子入槽；
   - `random`：用同一Seed流在存活槽位中固定随机选一个淘汰。
   编译缓存以归一化配置的稳定签名为键；改种子 / 路径 / 寿命等任何字段都会
   产生新签名与全新台账，UI 始终使用当前编译结果，旧粒子不可能混入。
5. **导出与口径一致**：导出面板输入任意时刻，可下载
   - **PNG 静态预览**：用离屏 Canvas 以同一 `renderScene` 绘制该时刻；
   - **CSV 粒子状态表**：由同一个 `collectStates(t)` 生成，列含
     ID、发射器、空间、出生/死亡/年龄/归一化年龄、世界坐标、局部坐标、
     仿真空间速度与世界速度、半径、颜色、alpha、回收时刻。
   页面内状态表也来自同一快照（前 60 行预览）。
6. **急转双组示例**：即默认 `sharp` 预设，测试中对该场景断言了转角航向
   跳变、世界组远离子发射器的“留存”距离、局部组与发射器变换的逐点公式、
   急转前后世界速度方向簇，以及反复拖动到 `t=1.9` 的指纹一致。

### 生死端点口径（预览与表格共用）

粒子存活区间为半开区间 **`[birth, death)`**：

- `t === birth`：粒子出现，`age = 0`、曲线取 `at=0` 停靠点；
- `t === death`（自然寿命结束或被上限回收）：粒子**不出现**；
- 时间首尾 `t=0` 与 `t=duration` 同样按此规则求值。

Canvas 绘制、PNG 导出、CSV 行数与页面表格都调用同一个
`collectStates()`，因此端点处“是否出现”的口径完全一致（测试覆盖了
`birth / birth 前一微秒 / death` 三个时刻的集合与 CSV 行数）。

## 代码结构

```
renderer/
  particles/
    index.html        工作台页面（布局、控件、导出栏、状态表）
    styles.css        暗色工具界面样式
    app.js            控制器：配置状态、面板渲染与事件、时间轴/rAF、
                      画布手柄拖拽、PNG/CSV/JSON 导出、localStorage
  src/particle/
    util.js           clamp/lerp/round 等
    rng.js            mulberry32、FNV-1a、stableStringify、指纹
    path.js           emitterAt(path, t)：分段线性位置 + 航向/速度
    curves.js         颜色/大小停靠点线性插值与颜色解析
    config.js          schema、normalizeConfig 防御性归一化、PRESETS
    engine.js         scheduleAttempts / compileScene / createCompileCache /
                      collectStates / particleWorldPosition
    table.js          CSV 列与序列化
    render.js         renderScene(ctx, { config, collection, ... })
  tests/
    particle-engine.test.js   11 项：确定性、乱序拖动、端点、三种上限、
                              缓存失效、急转空间语义、CSV 一致性
    particle-render.test.js   6 项：录制 Canvas 上下文的绘制契约
    renderer.test.js          原有场景图渲染器 6 项
```

设计要点：`engine.js` / `curves.js` / `path.js` / `table.js` 不依赖 DOM，
可直接在 Node 中测试，也可供其他工具复用；`render.js` 只接受 Canvas 2D
上下文和快照，不读时钟、不修改模拟。浏览器播放循环里 `requestAnimationFrame`
只负责推进 `time`（且对单帧步长做了上限钳制），画面永远是当前 `time` 的
纯函数求值。

## 原有 Canvas 场景基线

`src/scene.js` 提供 `group / rectangle / circle / sprite` 场景节点工厂，
`src/renderer.js` 提供 `CanvasRenderer`（按 z-index 排序、局部变换、透明度、
递归绘制），`demo/` 是静态夜色海湾场景。该基线保持不变，原有 6 个测试继续
通过；粒子工作台是与其并列的独立应用，不依赖场景图渲染器。

## 验证记录

- `npm test`：23/23 通过（Node 22）。
- 已用无头 jsdom + `@napi-rs/canvas` 加载真实 `particles/index.html` 并导入
  `app.js` 驱动帧循环：三个时刻（0.2 / 1.9 / 2.6s）均无控制台错误，HUD
  计数/指纹与引擎一致，状态表填充 60 行上限预览，种子修改、时间轴拖动、
  CSV 导出事件链路正常，并生成了真实 Canvas2D 渲染 PNG 人工核对画面。
- 沙箱内无法启动本机 Google Chrome 无头模式（Chromium 单例需要写入
  `/var/folders` 下的达尔文临时目录，被 Seatbelt 拒绝）；请在你自己的终端
  按上面的 `npm run demo` 打开页面做最终视觉确认。

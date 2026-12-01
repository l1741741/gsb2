# 轨道机位预览（Camera Path Preview）

一个**零第三方依赖、可完全离线运行**的三维相机轨道预览工具，用来比较相机沿轨道运动的两个拍摄方案。
面向的痛点：按控制点个数计时时，长短曲线段速度不均、过拐点突然加快；停顿会移动时间轴，
拖回来对不上关键画面；关注点与机位重合、或视线接近世界上方向时，常规 `lookAt` 会让相机瞬间翻转。

## 能力对照需求

| 需求 | 实现 |
| --- | --- |
| 输入本地 JSON（路线 / 关注点 / 停顿 / 总时间），画轨道，场外看机位 | 文件选择 + 拖放加载；Canvas 2D 自研透视三维；场外轨道相机（拖拽旋转 / 滚轮缩放 / 右键平移 / 双击复位 / 双指捏合），另有「机位视角」与「双视口」 |
| 按实际路程计时；停顿前后位置连续；循环接合 / 跳回 | Catmull-Rom / 折线密集采样 + 累计弧长；时间调度器在移动段按弧长匀速、停顿段坐标冻结；`loop.wrap: "join" | "jump"`，join 对闭合轨道做首尾位置与滚转闭合 |
| 重合 / 向上看不翻转，不可靠区段明确提示 | 方向缺口球面桥接 + 扭最小框架传播（平行传输）+ 接合滚转闭合；检出 `coincident` / `up-parallel`，轨道红色高亮、时间图红带、徽章、警告列表（可点击跳转）、导出 `reliability` |
| 拖动 / 暂停 / 继续画面一致；导出指定时刻位置朝向；越界清楚结果 | 所有画面来自纯函数 `model.evaluate(t)`；面板导出 JSON（复制 / 下载）+ CLI；越界抛 `OUT_OF_RANGE`（UI 红框、CLI 退出码 2），可选循环取模 |
| 三个小场景覆盖不等长曲线 / 暂停保持 / 上方向退化；不依赖站外服务 | `scenes/01-unequal-curves.json`（含弧长 A 与控制点计时 B 对照）、`02-pause-hold.json`（三停顿 + join / 开放跳回）、`03-up-degeneracy.json`（塔旁仰拍 + 关注点重合）；全部 JS/CSS/场景内联，无 CDN / 网络请求 |

## 运行

### 方式一：直接打开（无需服务器、无需构建）

`index.html` 引用已构建的经典脚本 `dist/app.bundle.js`（由 `src/` 打包，内置三个场景 JSON）。
在 Finder 中双击 `preview/index.html`，或：

```sh
open preview/index.html        # 会受本任务沙箱限制时，请在你自己的终端执行
```

该方式使用 `file://`，打包产物是普通经典脚本，不涉及 ES Module 的 file:// CORS 限制，也没有任何网络请求。

### 方式二：本地静态服务器（推荐开发 / 自动化）

```sh
cd preview
npm run serve        # python3 -m http.server 45179
# 打开 http://localhost:45179/
```

### 修改源码后重新打包

```sh
npm run build        # node scripts/bundle.mjs && node --check dist/app.bundle.js
npm run builtin      # 若修改了 scenes/*.json，重新生成 src/browser/builtin-scenes.js
```

打包器 `scripts/bundle.mjs` 是约 80 行的零依赖 ESM→经典脚本打包器（按依赖顺序包 IIFE），
不引入 npm 依赖。

## 测试与验证

```sh
npm test             # 18 个 node:test：弧长计时、停顿连续、纯函数一致性、
                     # 接合接缝、退化检测与不翻转、越界/导出、CLI 退出码、投影数学
npm run smoke        # 用 Mock DOM/Canvas 在 Node 中运行 dist 打包产物，
                     # 模拟加载/播放/拖动/切场景/切视口/导出等 29 项交互断言
node scripts/export-pose.mjs scenes/03-up-degeneracy.json --time 6.6
node scripts/export-pose.mjs scenes/03-up-degeneracy.json --time 99   # 退出码 2
node scripts/inspect.mjs                 # 打印三个场景的计时/速度/退化区段/接缝诊断
node scripts/verify-browser.mjs          # 可选：用本机 Chrome/Chromium 跑 CDP 交互与截图
```

## JSON 输入格式

根对象可以是**单个方案**（直接含 `path`），也可以是项目 `{ name, up, ground, plans: [...] }`
——多方案用于对比：UI 中切换主方案、勾选叠加，叠加机位按「相同进度」或「相同秒数」映射。

```jsonc
{
  "name": "山谷绕行对比",
  "up": [0, 1, 0],                 // 世界上方向，默认 Y 轴
  "ground": { "y": 0, "grid": true },
  "plans": [
    {
      "id": "A",                    // 可选，缺省 plan-1
      "name": "方案 A · 弧长匀速",
      "color": "#4dd0e1",
      "duration": 28,               // 走完总秒数，含所有停顿（必填，正数）
      "timingMode": "arc",          // arc（默认，按实际弧长）| control（旧控制点均分，仅对照）
      "loop": { "enabled": true, "wrap": "join" }, // join 接合 | jump 跳回；也可写 true/"join"
      "path": {
        "kind": "catmullrom",       // catmullrom（默认，过控制点）| polyline
        "closed": false,
        "points": [[-16, 1.6, 9], [0, 1.6, 0], [13, 1.6, -8]]
      },
      "pauses": [
        { "at": { "fraction": 0.5 }, "hold": 2.0, "label": "长停顿" }
        // at 还支持：数字=比例；{ "s": 12.5 } 弧长米（仅 arc）；{ "point": 2 } 控制点下标
      ],
      "targets": [
        { "id": "tower", "name": "塔顶", "position": [0, 20, 0], "color": "#ce93d8" }
      ],
      "gaze": [
        { "time": 0, "target": "tower" },                 // target 可为 id / [x,y,z] / {position}
        { "at": { "point": 3 }, "target": { "position": [0.9, 1.6, 0.3] } }
      ],
      "camera": { "fov": 55, "near": 0.1, "far": 2000, "aspect": 1.777 },
      "degeneracy": { "coincideDistance": 0.5, "upAngleDeg": 10 }
    }
  ]
}
```

约定与语义：

- **坐标**：米，Y 向上；所有向量为 `[x, y, z]`。
- **计时模型**：先把曲线按每段 96 步密采样成折线并求累计弧长 `L`；
  停顿按 `at` 解析到路径坐标 `x` 并排序合并；移动总时间 = `duration − Σhold`，
  移动段坐标速度恒为 `L / 移动时间`（arc 模式即物理速度恒定）。
  时间轴是分段区间表，`t → x` 与 `x → t` 都是确定性查表，无累积状态。
- **循环**：`join` 要求闭合轨道（不闭合会给警告），首尾位置重合且朝向做滚转闭合；
  `jump` 是编辑意图上的硬切回起点（开放路线的预期行为）。播放时 UI 的「接合/跳回」
  分段按钮是预览覆盖；**导出始终以 JSON 声明与导出参数为准**。
- **朝向**：凝视关键帧之间对目标点做 smoothstep 插值（关键时刻精确命中）；
  相机基约定 `+X 右、+Y 上、-Z 前`。每 1/60 秒采样一次，用最短弧旋转把上一帧基
  传播到下一视线方向（twist-minimal）；重合缺口用两侧方向球面桥接；
  最后把采样基插值到任意 `t`。退化阈值内的采样标记为不可靠并合并成区段。
- **导出姿态**：`{ schema:"camera-pose/v1", planId, time, position, target,
  orientation:{ forward, right, up, quaternion:[x,y,z,w], eulerDeg:{yaw,pitch,roll} },
  camera, reliability:{ reliable, reasons, targetDistance, upAlignment, inUnreliableInterval }, ... }`。

## 目录结构

```
preview/
├── index.html               # 应用外壳 + 样式 + 控件（加载 dist/app.bundle.js）
├── package.json             # test / serve / build / builtin / smoke / export 脚本
├── scenes/                  # 三个内置场景 JSON（也是 CLI/测试的输入）
│   ├── 01-unequal-curves.json
│   ├── 02-pause-hold.json
│   └── 03-up-degeneracy.json
├── src/
│   ├── core/                # 与 DOM 无关的纯逻辑，Node 测试与浏览器共用
│   │   ├── vec3.js          # 向量 / 四元数 / 欧拉 / Rodrigues / 球面插值
│   │   ├── track.js         # 曲线采样、弧长与控制点双参数化
│   │   ├── schedule.js      # 停顿时间线、t↔x、越界错误
│   │   ├── orientation.js   # 凝视轨道、连续框架、退化区段、朴素 lookAt 对照
│   │   ├── schema.js        # JSON 校验 / 归一化 / 中文路径错误
│   │   ├── model.js         # PlanModel.evaluate(t) 与可靠性判定
│   │   └── export.js        # 姿态导出
│   └── browser/
│       ├── main.js          # 状态、播放时钟、DOM 接线、渲染调度
│       ├── view3d.js        # Canvas 2D 三维投影与场景绘制 / 轨道相机
│       ├── chart.js         # 速度 / 停顿 / 退化时间图与拖动 seek
│       └── builtin-scenes.js # 由 scenes/*.json 生成的内联数据
├── scripts/
│   ├── bundle.mjs           # 零依赖打包器
│   ├── gen-builtin.mjs      # 场景 JSON → 浏览器内联模块
│   ├── export-pose.mjs      # CLI 导出（越界退出码 2）
│   ├── inspect.mjs           # 场景诊断打印
│   ├── verify-dom-smoke.mjs # Mock DOM 打包产物冒烟
│   └── verify-browser.mjs    # 可选 CDP 浏览器交互验证 / 截图
├── tests/                   # node:test（core.test.js / view3d.test.js）
└── dist/app.bundle.js       # 构建产物（已随工作树提供，file:// 可直接运行）
```

## 离线与隐私

应用不请求任何网络地址、不加载外部字体 / 脚本 / 图片；用户 JSON 只在本地读取，
导出通过 Blob 下载或剪贴板，不会上传。

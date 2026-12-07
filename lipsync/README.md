# 口型轨道转换与预览工具（单角色）

把外包按毫秒标注的口型区间转成可按镜头裁剪、按帧导出的本地口型权重轨道，并提供 Canvas 2D 示意脸预览。纯 TypeScript，无运行时第三方依赖（仅开发期依赖 typescript / esbuild / jsdom）。

## 需求对应关系

| 需求 | 实现位置 |
| --- | --- |
| 读入口型区间 + 口型→面部姿势对应表；单角色；缺标签回退指定中性表情并在报告标出 | `src/track.ts`（`buildTrack`，校验 + 回退 + `report.md/json`） |
| 相邻音节过渡宽度可调，短片段允许交叠 | `src/weights.ts`（`envelopeAt` 包络 + 归一化交叉渐变），`options.transitionMs` |
| 闭唇口型最短完全闭合区间，临近强开口音仍保住 | `src/track.ts` 合唇窗（不足 `minClosureMs` 向两侧扩展）+ `src/weights.ts` 窗内锁权重 |
| 多镜头裁剪、重设起点，首尾带源姿势，同源时间权重核对 | `src/shot.ts`（时间映射视图，不复制数据）、`shots.json` 的 head/tail、预览页同源核对表 |
| 按时间跳转、逐帧前后；按帧号导出权重；输出帧率与源标注时间关系；预览与导出同一采样规则 | `src/frames.ts` 唯一采样器 `sampleFrames`，`src/export.ts` 导出结构，`preview/app.ts` |
| 合成轨含闭唇重音/连续极短标记/停顿，切点穿重音内部；两种帧率入口 | `src/demo.ts`、`preview/index.html?fps=24` 与 `?fps=60` |

## 目录结构

```
src/
  types.ts    共享类型（时间单位统一为毫秒）
  time.ts     帧↔毫秒换算、smoothstep、数值工具
  track.ts    轨道构建、标签回退、合唇窗、构建报告
  weights.ts  时间包络、归一化权重、姿势混合
  shot.ts     镜头裁剪与本地↔源时间映射
  frames.ts   唯一逐帧采样器（预览与导出共用）
  export.ts   帧导出 JSON 结构
  face.ts     Canvas 2D 示意脸与权重条
  demo.ts     合成测试轨
  cli.ts      命令行入口
test/         node:test 单元测试（19 个）
preview/      浏览器预览（app.ts 经 esbuild 打成 app.bundle.js）
tools/        打包脚本与 jsdom 预览冒烟测试
data/         运行期生成的轨道、报告与帧 JSON（git 忽略）
```

## 使用

```sh
npm install
npm run build           # tsc 编译到 dist/
npm test                # 编译 + 19 个单元测试
npm run demo-data       # 生成 data/：track、shots、report.md/json、两种帧率帧数据
npm run export-frames   # 按同一采样规则重新导出帧权重到 data/frames/
npm run bundle-preview  # 打包浏览器预览
npm run preview-smoke   # jsdom 驱动真实 bundle 的冒烟测试（无浏览器环境也能跑）
npm run preview         # 静态服务器，端口 4190
npm run all             # 以上全部
```

浏览器打开：

- `http://localhost:4190/preview/index.html?fps=24`
- `http://localhost:4190/preview/index.html?fps=60`

页面内可切换时间轴（完整源轨 / 3 个镜头）、帧率，支持首末帧、逐帧前后、播放/暂停、按本地毫秒跳转（键盘 ← → 与空格同义）。右侧实时显示帧号、本地时间、源轨道时间及其换算关系，并对**同一源时间点**逐 viseme 比对源轨与当前片段的权重差值。

## 关键规则

### 权重与过渡

每个音节是一个 `[start-T, start] 缓入 / [start,end] 平台 / [end,end+T] 缓出` 的 smoothstep 包络，`T = transitionMs`。短片段的包络自然交叠；任一时刻把所有非零包络按 viseme 累加后归一化，权重合计恒为 1。无任何包络的停顿段回退中性表情。

### 闭唇锁

`closed: true` 的口型（M/P）生成合唇窗：片段短于 `minClosureMs` 时以片段中心向两侧补足。窗内闭唇 viseme 权重强制为 1、开口度强制为 0——即使相邻强开口音（如 A）的淡入包络已伸进窗内（见 `test/track.test.ts` 中 t=185 用例）。

### 镜头与时间映射

镜头不复制权重，只保存 `sourceStartMs / sourceEndMs / newStartMs`：

```
sourceMs = sourceStartMs + (localMs - newStartMs)
```

因此同一源时间点上片段与源轨权重逐位相等（测试与预览页都有核对）。裁剪时立即对切点两端采样，存入镜头的 `head` / `tail`，从半句切入时第一帧也有确定姿势。

### 统一帧采样

帧 N 的采样时间固定为 `originMs + N * 1000 / fps`（镜头的 originMs 即重设后的起点），末帧越界钳制到结束时刻。预览逐帧、播放与 `frames-*.json` 导出全部调用同一个 `sampleFrames(owner, fps)`，不存在两套规则。每条导出记录都带 `frame / localMs / sourceMs / dominantViseme / closureLocked / weights`，文件头写明帧率、权重列顺序与采样规则。

## 合成轨设计（src/demo.ts）

- 闭唇重音：`s04 M`、`s05 P`、`s11 M`、`s17 M`，均短于 120ms 最短合唇，且 `s06 A` 紧贴 `s05 P`；
- 连续极短标记：`s07–s10` 为 40–50ms 的 E/O/A/E 连发，80ms 过渡下全程交叠；
- 停顿：520–680ms、1240–1420ms 无标注；
- 回退样例：`s14` 缺标签、`s15` 为表中不存在的 `X`；
- 切点 `shot-cut-through-accent` 从 `s11`（M，合唇窗 1400–1520ms）内部的 1450ms 穿过——两种帧率下首帧均为 M=1 全闭。

## 输入自定义

`cli.js build-demo --input <file.json> --out-dir data` 可读取同结构的外部输入：顶层包含 `characterId / segments / poseTable / options / shots / frameRates`，segments 的 `viseme` 写 `null` 即缺标签。

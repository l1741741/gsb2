# gsb2
gsb2 任务工作仓库

## 子项目

- [`renderer/`](renderer/)：零依赖 Canvas 2D 场景图基线（`group/rectangle/circle/polyline/text/sprite`）。
- [`blackout/`](blackout/)：停电检修练习。俯视方格策略游戏，含引擎、三张原创关卡、离线交互演示与规则测试，渲染复用 `renderer`。

每个子项目目录下的 README 有各自的运行与测试说明；两个项目都只依赖 Node.js 内置能力与浏览器原生 Canvas，无需安装第三方包。

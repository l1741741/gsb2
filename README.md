# gsb2

gsb2 任务工作仓库。

## 任务 45205：影子机关（TypeScript 回合制图块关卡）

交付物在 [`game/`](./game/README.md)：一个纯 TypeScript 确定性回合引擎 + Canvas 2D 界面的
「倒走留影、影子替玩家按住机关」原型，含两关、事件顺序测试、回放、时间轴与每关倒走预算。

```sh
cd game
npm install
npm test        # 编译并运行 30 个 node:test 用例（引擎事件顺序 + 渲染契约）
npm run smoke   # 可选：jsdom UI 接线冒烟
npm start       # 编译并在 http://127.0.0.1:4180 启动游戏
```

也可在仓库根目录使用委托脚本：`npm test` / `npm start`（等价于 `npm --prefix game ...`）。

## 既有基线

- [`renderer/`](./renderer/README.md)：无依赖的 Canvas 2D 场景图渲染基线（JavaScript + node:test），
  是本任务的初始环境快照；`cd renderer && npm test`。

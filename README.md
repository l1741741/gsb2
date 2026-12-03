# gsb2

gsb2 任务工作仓库。

- `renderer/`：独立的 Canvas 2D 场景图渲染基线（零依赖 JS + node:test）。
- `validator/`：TypeScript 横版关卡时序校验器——JSON 关卡描述、固定步长物理、
  升降台随动/等待/离开、定时挡板、时空可达搜索、可重放动作序列、
  浏览器回放与拖参复验、相位对比实验。详见 `validator/README.md`。

```sh
cd validator
npm test
npm run experiment   # 升降台 + 伸缩挡板：相位 0 有路线 / 相位 4 确证无路
npm run serve        # http://localhost:4746/web/
```

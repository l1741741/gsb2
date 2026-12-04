# gsb2

gsb2 任务工作仓库。

## `ink-proof/` — 压感线稿校样页（TypeScript 本地工具）

读取含归一化坐标 / 毫秒时间 / 压力 / 提落笔分段的笔迹文件，回放定位放大后慢转弯
冒尖角等边缘问题，并导出高分辨率透明 PNG 与可重放笔迹数据。

```sh
cd ink-proof
npm install
npm run build
npm start        # http://127.0.0.1:4180/
npm test         # 31 个 node:test 单元/契约测试
npm run check:node  # Skia 真实栅格化像素校验（确定性/自交不加深/跨笔叠加/倍率比例）
npm run smoke:dom   # jsdom 冒烟：真实 app 入口初始化与交互
```

详见 [`ink-proof/README.md`](ink-proof/README.md)（数据格式、架构、验证证据）。

## `renderer/` — 独立 Canvas 2D 场景基线

零依赖 JavaScript 场景图 / 渲染器基线（`node --test` + 静态 demo），见
[`renderer/README.md`](renderer/README.md)。

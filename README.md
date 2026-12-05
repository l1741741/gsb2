# gsb2

gsb2 任务工作仓库。

## 48303 · 动作过渡校样工具（TypeScript）

位于 [`renderer/motion/`](./renderer/motion/README.md)：导入带秒级根位置/朝向/双脚相对位置与着地区间的文本动作片段，校样直跑 → 转弯过渡中的支撑脚滑动问题；同屏对比普通混合与保留支撑脚结果，提供地面轨迹、目标落点/切换锚点检查、±180° 短方向朝向、跨循环根位移累积与双脚约束冲突时间诊断。自带 179°→-179° 接缝、跨循环单脚着地与双脚冲突样张。

```sh
cd renderer
npm test          # 31 项测试（含 motion TypeScript 套件，Node 22 原生剥离类型）
npm run demo      # 构建浏览器运行时并起服务，然后打开 http://localhost:4173/motion/web/
```

既有独立 Canvas 2D 场景基线在 [`renderer/demo/`](./renderer/demo/)（`http://localhost:4173/demo/`）。

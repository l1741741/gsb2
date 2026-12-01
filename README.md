# gsb2

gsb2 任务工作仓库。

## route-lab/ — 四季街区路线色觉对照生成器（任务 45219）

本地、零第三方依赖的矢量路线样张生成器：读取路线几何、受保护颜色与允许的线形/标记组合，
区分共享路段与一点相交，支持昼/夜背景与红/绿/蓝盲/灰度模拟对照，导出 SVG 与冲突清单，
并附共享后分流、极近双线、缩放可辨识性三个本地样例。

```sh
cd route-lab
npm test     # 37 项 node:test
npm run demo # http://127.0.0.1:4180/demo/
npm run check# 批量导出 SVG + 冲突清单到 route-lab/dist/
```

详见 [`route-lab/README.md`](route-lab/README.md)。

## renderer/ — Canvas 2D 场景基线

零依赖的 Canvas 2D 场景图渲染器基线（`npm test` 6 项测试，`npm run demo` 起 4173 端口），
与 route-lab 相互独立。

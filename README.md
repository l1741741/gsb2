# gsb2

gsb2 任务工作仓库。

## 任务 45233：浅浮雕展签 · 离线高度场工作台

位于 [`renderer/`](./renderer/)：输入 16 位高度图与实物宽高，提供独立的相机旋转与灯光方向控制，
计算斜向入射的对象空间自遮挡阴影（阴影不随相机转动），区分负高度 / 图像边缘 / 无数据，
高度比例可调且横向标尺始终校准，并导出同一视角的明暗图、阴影遮罩、参数与自包含对照页。

```sh
cd renderer
npm test      # 19 个单元/冒烟测试
npm run verify# 三组自生成数据（台阶 / 细脊 / 低角度文字）55 项端到端断言 + 证据图
npm run serve # http://localhost:4173/app/ 打开工作台
```

详见 [`renderer/README.md`](./renderer/README.md)。

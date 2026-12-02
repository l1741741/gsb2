# gsb2 任务仓库

任务 45203 交付：**零件线框矢量工具**（`wireframe/`）——从三角面模型生成分层、可编辑的矢量线框示意（实线可见边 / 虚线遮挡边，正交投影 + 逐段遮挡拆分 + SVG 导出）。

## 快速开始

```sh
cd wireframe
npm test        # 11 组共享自检 + node:test 套件
npm run selftest
npm run demo    # http://localhost:4187
```

或在仓库根目录：

```sh
npm test        # 同时运行 wireframe 与 renderer 基线的全部测试
npm run demo    # 以 4187 端口服务 wireframe/
npm run selftest
```

详见 [`wireframe/README.md`](wireframe/README.md)。

`renderer/` 是任务初始快照中的零依赖 Canvas 2D 场景基线（其测试保持通过）。

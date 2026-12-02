# gsb2

gsb2 任务工作仓库（任务 45237：小型铸件涂装面积估算离线查看器）。

## 目录

- `coating/` —— **本任务交付物**：零依赖离线 3D 三角面网格涂装面积估算查看器。
  支持带单位网格（cast-coating-mesh JSON / OBJ / STL）、表面选区泛洪
  （折角 / 分组 / 标注边界停止）、加选减选与原始面反查、非均匀缩放实际面积、
  面积与边界长度统计、非流形边标记、标红 PNG 与可重开选区导出，
  并内置镂空 / 倒角 / 顶点接触 / 缩放实例 / 非流形边 5 个自生成样例与
  已知面积、换视角不变性验证。详见 [`coating/README.md`](coating/README.md)
  与 [`coating/VERIFICATION.md`](coating/VERIFICATION.md)。

  ```sh
  cd coating && npm test && npm run verify
  npm run build   # 生成可 file:// 双击打开的 dist/coating-viewer.html
  npm run serve   # http://localhost:4175/
  ```

- `renderer/` —— 任务开始时已有的独立 Canvas 2D 场景图基线（通用渲染器与测试），
  保持原样；`npm --prefix renderer test` 仍通过。

## 一键验证全部

```sh
npm test              # renderer 基线测试 + coating 24 个测试
npm run verify:coating
```

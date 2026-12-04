# gsb2

gsb2 任务工作仓库。

## 子项目

- [`asset-packer/`](./asset-packer/) — **资源清单检查与打包工具（TypeScript，零运行时依赖）**。
  管理基础包与可选语言包 / 扩展包的资源清单，按显式启用顺序生成实际加载映射，
  检查重复 ID、类型冲突、缺失资源、引用停用包与循环引用（精确到具体引用下标），
  原子产出游戏可读的包目录与 `manifest.json`，并提供两个合法配置的差异查询。
  内含完整样例（基础贴图、新/旧语言贴图、引用贴图的场景，以及一个仅特定组合触发的引用错误）。

  ```sh
  cd asset-packer
  npm test            # 24 个 node:test 用例
  npm run typecheck   # 严格 TypeScript 检查（需先 npm install 安装开发依赖）
  npm run demo        # 端到端演示与断言
  node src/cli.ts check --all
  node src/cli.ts build lang-zh
  node src/cli.ts diff base-only lang-zh
  ```

  详见 [`asset-packer/README.md`](./asset-packer/README.md)。

- [`renderer/`](./renderer/) — 已有的零依赖 Canvas 2D 场景渲染基线（JavaScript + node:test）。

## 根级便捷命令

```sh
npm run test:packer       # 运行 asset-packer 测试
npm run typecheck:packer  # asset-packer 类型检查
npm run demo:packer       # asset-packer 端到端演示
npm run test:renderer     # 运行 renderer 测试
```

# respack — 资源清单检查与打包工具

面向“基础包 + 可选本地语言包”场景的资源清单校验、加载映射解析与打包工具，TypeScript 编写、零运行时第三方依赖。
素材全部由脚本生成（真实可解码的 PNG / WAV 小文件），无需外部资源。

## 概念模型

- **包（pack）**：项目目录下每个含 `manifest.json` 的子目录是一个包。基础包固定叫 `base`，必须存在；其余为可选包。
- **资源条目**：每条资源有全局稳定 **ID**、类型（`texture` / `audio` / `scene`）、包内源文件 `source`，以及 `references` 引用的其它资源 ID。
- **替换与新增**：可选包用同 ID 条目**替换**基础资源（类型必须相同），也可以提供只在本包启用时存在的新 ID。
- **启用顺序**：给定有序启用列表，按“后者覆盖前者”解析；基础包隐式处于最低优先级。顺序不同，加载映射不同。
- **输出**：每个命名配置生成 `dist/<配置名>/`，包含游戏读取的 `manifest.json` 与按 `packs/<提供包>/<源路径>` 摆放的资源文件。资源按提供包分目录，所以不同包里的同名文件不会互相覆盖。

## 目录结构

```
packer/
├── src/
│   ├── types.ts      # 全部公共类型与错误码
│   ├── resolve.ts    # 纯逻辑：加载映射解析 + 全部语义校验（不碰文件系统）
│   ├── project.ts    # 项目加载、manifest 结构校验、源文件存在性/越界检查
│   ├── build.ts      # 确定性构建：暂存目录 + 备份替换的原子发布
│   ├── diff.ts       # 两个合法配置输出清单的差异查询
│   ├── runtime.ts    # 游戏侧读取器：只凭稳定 ID 取字节
│   ├── config.ts     # respack.config.json 读取
│   └── cli.ts        # validate / build / diff 命令行
├── scripts/generate-samples.ts  # 生成样例素材、清单与配置（幂等）
├── tests/            # node:test 测试，25 个用例
└── samples/project/  # 生成产物（git 忽略，可随时重新生成）
```

## 快速开始

```sh
npm install
npm run gen:samples   # 生成样例项目（已配置为 pretest，npm test 会自动生成）
npm run typecheck     # tsc 严格类型检查
npm test              # 全部测试

# CLI（在 packer 目录下）
node --experimental-strip-types src/cli.ts validate samples/project --name with-zh-fr
node --experimental-strip-types src/cli.ts build    samples/project --all
node --experimental-strip-types src/cli.ts diff     samples/project base-only with-zh-fr
# 所有命令都支持 --json 输出机器可读结果
```

要求 Node.js 22+（使用内置 TypeScript 类型擦除，无需构建步骤）。

## 清单格式

```json
{
  "id": "lang-zh",
  "name": "中文语言包",
  "resources": [
    { "id": "tex-button", "type": "texture", "source": "assets/button.png" },
    { "id": "scene-promo", "type": "scene", "source": "scenes/promo.scene.json",
      "references": ["tex-promo", "tex-flag-fr"] }
  ]
}
```

`respack.config.json` 给命名配置指定有序启用列表：

```json
{ "configs": { "with-fr-only": ["lang-fr"], "with-zh-fr": ["lang-zh", "lang-fr"] } }
```

## 校验规则与错误信息

所有错误都点明引发问题的具体包、资源与**哪一条引用**：

| 错误码 | 触发条件 |
| --- | --- |
| `DUPLICATE_ID_IN_PACK` | 同一包内资源 ID 重复（消息含两条声明的下标） |
| `BASE_PACK_MISSING` | 缺少基础包目录/清单 |
| `UNKNOWN_PACK_IN_ORDER` / `DUPLICATE_PACK_IN_ORDER` | 启用列表引用不存在的包 / 同包重复出现 |
| `TYPE_MISMATCH_REPLACEMENT` | 同 ID 替换时类型不同，替换被拒绝并保留先生效条目 |
| `MISSING_REFERENCE` | 引用了任何包都不提供的 ID |
| `REFERENCE_IN_DISABLED_PACK` | 引用的 ID 存在，但提供它的包未启用（消息注明所属包） |
| `CYCLIC_REFERENCE` | 引用成环，消息给出完整环路径，如 `cyc-a -> cyc-b -> cyc-a` |
| `SOURCE_FILE_MISSING` | 生效条目的源文件不存在，或源路径越界（`..` / 绝对路径） |
| `PACK_ID_MISMATCH` / `INVALID_MANIFEST` | 目录名与 manifest.id 不符 / JSON 结构非法 |

存在任何 error 时不产出包。

## 构建保证

- **确定性**：输出条目按 ID 升序、文件按输出路径排序写入；输入（源字节、引用、启用顺序）不变时，重复生成的文件路径与清单次序、字节完全一致（有测试对全部输出做 sha256 比对）。
- **失败不破坏旧包**：先完成全部校验，再写入 `dist/.stage-<配置名>` 暂存目录；发布时把现有输出改名为备份、暂存目录改名就位，失败则回滚。任何校验失败都发生在触碰输出目录之前。
- **ID 与文件位置解耦**：资源移动目录只需更新本包 manifest 的 `source`，ID 不变，引用方清单无需改动（见 `build.test.ts` 的“资源移动目录”用例）。

## 差异查询

`diff A B` 对两个**合法配置**的输出清单逐 ID 分类：`added` / `removed` / `provider-changed`（换了提供包）/ `unchanged`；
换包时再按 sha256 标注 `sameContent`，并汇总 `sameContentIds` —— 即两个配置中仍会加载**同样字节**的资源。

## 样例说明（含一个组合相关的隐藏引用错误）

- `base`：基础贴图 `tex-logo`、`tex-button`，音效 `sfx-click`，以及引用三者的场景 `scene-menu`。
- `lang-zh`：用同名但红色的 `button.png` 替换基础按钮；新增 `tex-promo` 与场景 `scene-promo`。
- `lang-fr`：同名但绿色的 `button.png` 与不同频率的 `click.wav`；新增 `tex-flag-fr`。
- `invalid-cycle`：`cyc-a` 与 `cyc-b` 互相引用，演示循环检测。

`lang-zh` 的 `scene-promo` 引用了只存在于 `lang-fr` 的 `tex-flag-fr`：

- 配置 `broken-zh-without-fr`（仅启用 lang-zh）→ 报 `REFERENCE_IN_DISABLED_PACK`，构建被拒绝；
- 同一项目在 `with-zh-fr`（同时启用 fr）下完全合法；不启用 zh 时该场景根本不加载，也不报错。
  这就是“只有启用某个组合才会出现的引用错误”。

游戏侧用 `PackReader`（`src/runtime.ts`）只凭 ID 取字节：两个配置里都叫 `button.png`，各自读到的是自己提供包目录下的正确字节，测试 `tests/runtime.test.ts` 有断言。

## 需求对照

| 需求 | 实现位置 | 测试 |
| --- | --- | --- |
| 1. 稳定 ID/类型/源文件/引用；基础包必存在；可选包可替换可新增 | `types.ts`, `resolve.ts` | `resolve.test.ts` |
| 2. 有序启用列表生成加载映射；同类型替换、优先级、重复 ID/缺资源/停用包/循环引用均定位到具体引用 | `resolve.ts` | `resolve.test.ts` |
| 3. 同名文件在两配置下拿到正确字节；移动目录不改 ID 则依赖方不动 | `build.ts`, `runtime.ts` | `build.test.ts`, `runtime.test.ts` |
| 4. 输出包目录与清单；确定性重跑；失败保住旧包 | `build.ts` | `build.test.ts`, `cli.test.ts` |
| 5. 差异查询：新增/移除/换提供包/同内容 | `diff.ts` | `diff.test.ts`, `cli.test.ts` |
| 6. 基础贴图、语言贴图、引用贴图的场景样例 + 组合相关引用错误 | `scripts/generate-samples.ts` | 全部测试文件 |

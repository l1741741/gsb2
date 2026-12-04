# @gsb2/asset-packer

项目内的**资源清单检查与打包工具**，用 TypeScript 编写、**零运行时依赖**。
它解决的问题：游戏有一个必装的基础包和若干可选本地语言包 / 扩展包，
同名贴图、音效可能同时存在于基础包与扩展包中；玩家“只装基础包 / 加一个语言包 / 退回旧语言包”
时，打包必须能说清每种启用组合实际读到哪一份字节，并产出游戏可直接读取的包目录与清单。

- 运行：Node.js ≥ 22.18（原生支持直接执行 `.ts`；本仓库在 Node v22.23 验证）
- 类型检查：`npm install` 后 `npm run typecheck`（仅开发依赖 typescript / @types/node）
- 测试：`npm test`（Node 内置 test runner，24 个用例）
- 端到端演示：`npm run demo`（会重新生成样例素材并走完所有故事线与断言）

```bash
cd asset-packer
node src/cli.ts list                     # 查看登记的包与 profile
node src/cli.ts check --all              # 检查全部启用配置
node src/cli.ts resolve lang-zh          # 查看某配置的实际加载映射
node src/cli.ts build lang-zh           # 校验 + 原子打包到 examples/game-assets/dist/lang-zh
node src/cli.ts diff base-only lang-zh  # 两个合法配置的差异
node src/cli.ts verify lang-zh          # 校验已生成包的哈希
```

> CLI 默认项目目录是 `examples/game-assets`；也可用 `--project <目录>`、
> 环境变量 `ASSET_PACKER_PROJECT`，或在含 `asset-project.json` 的目录下直接运行。

---

## 1. 目录结构

```
asset-packer/
├── src/                        # 工具源码（TypeScript，ESM）
│   ├── types.ts                # 全部数据模型
│   ├── diagnostics.ts          # 结构化诊断 + 中文渲染 + ToolError
│   ├── project.ts              # asset-project.json / 包 manifest / profile 加载与结构校验
│   ├── resolve.ts              # 核心：顺序解析、替换、引用校验、停用包归因、环检测
│   ├── build.ts                # 确定性拷贝、游戏 manifest、原子切换、输出校验
│   ├── diff.ts                 # 两个合法配置的差异查询
│   ├── render.ts               # 映射 / 差异的终端文本渲染
│   ├── cli.ts                  # 命令行入口
│   └── index.ts                # 公共库 API
├── scripts/
│   ├── generate-assets.ts      # 确定性生成样例 PNG/WAV（自带 PNG/WAV 编码器，无依赖）
│   └── demo.ts                 # 端到端演示 + 断言（含目录移动、错误全景）
├── test/
│   ├── helpers.ts              # 临时项目夹具
│   ├── resolve.test.ts         # 解析/诊断/打包/差异/原子性/移动 等 17 个用例
│   └── sample-e2e.test.ts      # 针对仓库样例项目的 7 个端到端用例 + CLI 冒烟
└── examples/game-assets/       # 样例资源项目（工具的默认项目）
    ├── asset-project.json      # 包登记表
    ├── profiles/               # 5 份有明确顺序的启用列表
    └── packages/
        ├── base/               # 基础包：BASE 标题贴图、880Hz 点击音、主场景
        ├── lang-zh/            # 新简体中文包：同名 title.png / click.wav 替换 + 中文横幅
        ├── lang-zh-legacy/     # 旧中文包（回退目标）：另一组同名文件 + 旧横幅
        ├── event-2024/         # 活动场景包：scene.event 引用 tex.event-bg
        └── event-art/          # 活动美术包：tex.event-bg（残缺组合里故意不启用）
```

样例素材都是脚本生成的小文件（PNG 约 1.4 KB、WAV 约 4–6 KB），
PNG 内用内置 3×5 位图字体画了 `BASE` / `ZH-CN` / `ZH-OLD` 等可辨识标签，
同名文件的字节与 sha256 互不相同，方便肉眼和脚本双重确认“读到的是哪一份”。

---

## 2. 清单格式

### 2.1 项目登记 `asset-project.json`

```json
{
  "schemaVersion": 1,
  "id": "gsb2-language-pack-demo",
  "basePackage": "base",
  "profilesDir": "profiles",
  "outDir": "dist",
  "packages": {
    "base":        { "manifest": "packages/base/manifest.json" },
    "lang-zh":     { "manifest": "packages/lang-zh/manifest.json" }
  }
}
```

`packages` 的键是**包稳定 ID**，profile 用它引用包；`manifest` 路径相对项目根，
不允许跳出项目根目录。

### 2.2 包清单 `packages/<id>/manifest.json`

```json
{
  "schemaVersion": 1,
  "id": "lang-zh",
  "name": "简体中文语言包（新版）",
  "resources": [
    {
      "id": "tex.title",
      "type": "texture",
      "source": "assets/title.png"
    },
    {
      "id": "tex.banner-zh",
      "type": "texture",
      "source": "assets/banner-zh.png"
    }
  ]
}
```

引用关系声明在**引用方**资源上（场景引用贴图/音效，而不是贴图引用场景）：

```json
{
  "id": "scene.main",
  "type": "scene",
  "source": "assets/scenes/main.scene.json",
  "references": ["tex.title", "sfx.click"]
}
```

- `id`：资源**稳定 ID**，语法 `^[a-z0-9_-]+(\.[a-z0-9_-]+)+$`（至少一个点命名空间）。
  源文件移动目录、改名（在同一资源条目内改 `source`）都不影响依赖方——依赖只认 ID。
- `type`：kebab-case 字符串；工具内置理解 `texture` / `audio` / `scene` / `data`，也允许自定义。
- `source`：相对**包清单所在目录**的路径；禁止绝对路径与 `..` 跳出包目录。
- `references`：该资源引用的其它资源 ID，**顺序保留**，诊断会带上下标。
- 清单内允许额外字段（样例用了 `comment`），工具忽略未知字段。

### 2.3 启用配置 `profiles/<profile>.json`

两种写法都支持：

```json
{ "description": "基础包 + 新中文包", "packages": ["base", "lang-zh"] }
```

或直接是数组 `["base", "lang-zh"]`。

**顺序就是优先级**：列表从低优先级到高优先级排列，同 ID 资源以**最后启用的包**为胜者。
规则约束：

- 基础包必须启用且必须在第一位（`BASE_NOT_ENABLED` / `BASE_NOT_FIRST`）；
- 同一 profile 内包不能重复（`PROFILE_DUPLICATE_PACKAGE`）；
- 启用列表只能引用 `asset-project.json` 登记过的包（`PACKAGE_UNKNOWN`）。

样例的 5 个 profile 对应任务要求的全部处境：

| profile | 启用顺序 | 含义 | 结果 |
|---|---|---|---|
| `base-only` | `base` | 玩家只装基础包 | 合法，3 资源，读 BASE 版标题 |
| `lang-zh` | `base + lang-zh` | 加装新版中文语言包 | 合法，4 资源，title/click 被同名资源替换，新增 `tex.banner-zh` |
| `lang-legacy` | `base + lang-zh-legacy` | 退回旧语言包 | 合法，4 资源，title/click 改由旧包提供，横幅换成 `tex.banner-legacy` |
| `combo-complete` | `base + lang-zh + event-2024 + event-art` | 完整活动组合 | 合法，6 资源，跨包引用可解析 |
| `combo-broken` | `base + lang-zh + event-2024` | **故意保留的错误组合** | 不合法：`scene.event` 的 `references[0] = "tex.event-bg"` 只由未启用的 `event-art` 提供 |

最后一个就是需求第 6 条要求的“只有启用某个组合才会出现的引用错误”：
`event-2024`（场景）与 `event-art`（贴图）是两个包，
只有启用场景包却不启用美术包的组合才触发；补上 `event-art`（`combo-complete`）即合法。

---

## 3. 解析与诊断语义

`resolveProfile(project, profile)` 产出 `ResolvedProfile`：

- `entries`：实际加载映射，**按资源 ID 字典序排序**（保证输出次序确定）；
  每条含胜者包、源路径、确定性输出路径、sha256/size、引用边、以及完整替换链 `candidates`。
- `diagnostics`：一次性收集全部 error/warning（不是遇到第一条就停）。
- `ok`：没有 error 级诊断时为 `true`，只有合法配置允许打包。

关键规则：

1. **替换仅限同类型**：同一 ID 在多个启用包中出现时，若类型不一致报 `TYPE_MISMATCH`，
   诊断列出每个候选的 `包@启用序号=类型(源文件)`。类型一致时按启用顺序取最后一个为胜者，
   映射中标记 `replaced: true` 与替换链。
2. **包内重复 ID**：`DUPLICATE_RESOURCE_ID` 指出 `resources[i]` 与 `resources[j]` 两处。
   （跨包同 ID 不是重复错误，而是第 1 条的替换机制。）
3. **源文件缺失**：启用包中**所有**资源声明的 source 都会检查存在性（不只胜者），
   报 `SOURCE_MISSING` 并带绝对路径。
4. **引用解析**（只校验胜者声明的引用）：
   - 目标 ID 在任一启用包提供 → 正常边；
   - 目标 ID 仅由**未启用包**提供 → `REFERENCE_TO_DISABLED_PACKAGE`，
     消息与结构化字段同时给出引用方资源、`references[下标]`、目标 ID 和提供包；
   - 所有登记包都没有 → `MISSING_REFERENCE`，同样带引用下标。
5. **循环引用**：在已解析引用图上做 DFS，每条回边产生 `CYCLE_REFERENCE`，
   `chain` 是首尾相同的 ID 链路，`referenceIndex` 指向**闭合环的那条引用**。
6. 场景 JSON 若内嵌 `resourceRefs` 且与清单 `references` 不一致，给
   `SCENE_EMBEDDED_REFS_MISMATCH` **警告**（打包以清单为准）。

诊断代码总览：

```
PROJECT_CONFIG_INVALID / PROJECT_PACKAGE_PATH_INVALID
PACKAGE_MANIFEST_READ_FAILED / PACKAGE_MANIFEST_INVALID / PACKAGE_ID_MISMATCH
RESOURCE_ID_INVALID / RESOURCE_TYPE_INVALID / RESOURCE_SOURCE_INVALID
DUPLICATE_RESOURCE_ID
PROFILE_NOT_FOUND / PROFILE_INVALID / PROFILE_DUPLICATE_PACKAGE / PACKAGE_UNKNOWN
BASE_NOT_ENABLED / BASE_NOT_FIRST
SOURCE_MISSING / TYPE_MISMATCH
REFERENCE_ID_INVALID / MISSING_REFERENCE / REFERENCE_TO_DISABLED_PACKAGE / CYCLE_REFERENCE
OUTPUT_PATH_CONFLICT
SCENE_EMBEDDED_REFS_MISMATCH(warning)
```

其中 `OUTPUT_PATH_CONFLICT` 是打包前的输出路径预检：输出路径由资源 ID 按点分段派生，
若较短 ID 的源文件没有扩展名（输出成 `files/a/b` 文件）而更长的点分 ID
（如 `a.b.c`）需要 `files/a/b/...` 目录，就会在检查阶段直接报错并点名两个资源，
避免 `build` 时才出现裸 `EEXIST`。

CLI 对 `check <profile>` / `resolve <profile>` 在有 error 时返回退出码 1；
`check --all` 汇总所有 profile 与包清单诊断；`build-all` 中某个配置失败不影响其它配置打包。

---

## 4. 输出包格式（游戏读取）

`build <profile>` 生成 `<project.outDir>/<profile>/`（样例为 `examples/game-assets/dist/<profile>/`，
该目录被仓库 `.gitignore` 的 `dist/` 规则忽略）：

```
dist/lang-zh/
├── manifest.json              # 游戏侧清单（固定字段顺序，资源按 ID 排序）
└── files/
    ├── scene/main.json        # ID scene.main  -> files/scene/main.json（扩展名取自源文件）
    ├── sfx/click.wav          # ID sfx.click  -> files/sfx/click.wav
    ├── tex/banner-zh.png      # ID tex.banner-zh -> files/tex/banner-zh.png
    └── tex/title.png         # ID tex.title  -> files/tex/title.png
```

`manifest.json`：

```json
{
  "format": "gsb2-asset-package/v1",
  "project": "gsb2-language-pack-demo",
  "profile": "lang-zh",
  "basePackage": "base",
  "packages": [
    { "id": "base", "order": 0, "role": "base" },
    { "id": "lang-zh", "order": 1, "role": "optional" }
  ],
  "resources": [
    {
      "id": "tex.title",
      "type": "texture",
      "path": "files/tex/title.png",
      "sourcePackage": "lang-zh",
      "sha256": "2e9d6f0f…",
      "size": 1448,
      "references": []
    }
  ]
}
```

游戏侧用法就是：读 `manifest.json` → 对每个资源按 `path` 取字节、用 `sha256/size` 校验、
按 `references` 递归加载依赖。**输出路径由资源 ID 与源扩展名确定性派生**，
所以两个配置里即使源文件都叫 `title.png`，在各自的输出目录中也都映射到
`files/tex/title.png`，但哈希指向各自语言包的不同字节——样例测试与 demo 已逐字节验证。

`verify <profile>` 会重新读取 manifest 并核对每个文件的存在性、大小与 sha256；
每次 `build` 成功后 CLI 也会自动做一次同样的校验。

### 确定性与失败保全

- manifest 用固定键顺序 + 固定排序写出，**不含时间戳/随机数**；
  文件路径只依赖 ID 与源扩展名。源内容、引用关系、启用顺序不变时，
  重复生成的文件路径集合与 manifest 字节完全一致（`test/resolve.test.ts` 与 demo 第 4 节验证）。
- 打包先在同卷临时 staging 目录写齐并做哈希自检，再通过
  `旧目录 → 随机备份 → staging → 正式目录` 的 rename 交换；交换失败会把旧包回滚。
- 解析存在 error 时**在创建任何输出之前**直接失败，已有可用包原封不动
  （测试“失败保全已有可用包”对旧输出做了逐文件哈希快照比对）。

---

## 5. 差异查询

`diff <profileA> <profileB> [--json]` 要求两个配置都合法，按资源 ID 求并集，
对每个 ID 输出：

- `added`：仅 B 有（如 `base-only → lang-zh` 时的 `tex.banner-zh`）；
- `removed`：仅 A 有（如 `lang-zh → lang-legacy` 时的 `tex.banner-zh`）；
- `unchanged` 且 `providerChanged=true`：ID 两边都有但**换了提供包**
  （如 `tex.title`：`base → lang-zh`、`lang-zh → lang-zh-legacy`）；
- `sameContent=true`：两边 sha256 相同，即**仍会加载同样内容**
  （样例中 `scene.main` 三个配置字节完全一致；注意它引用的 `tex.title` 已换字节）；
- 另带 `contentChanged` 与 `referencesChanged` 统计/标记。

JSON 输出是稳定结构，可直接接 CI 或玩家配置对比工具。

---

## 6. 作为库使用

```ts
import { loadProject, resolveProfileById, buildPackage, diffProfilesById } from './src/index.ts';

const project = loadProject('/path/to/asset-project');
const resolved = resolveProfileById(project, 'lang-zh');
if (!resolved.ok) {
  console.error(resolved.diagnostics);   // 结构化诊断
  process.exit(1);
}
const result = buildPackage(resolved);   // 原子打包，返回 outDir / files
const report = diffProfilesById(project, 'base-only', 'lang-zh');
```

测试夹具 `test/helpers.ts` 的 `Fixture` 可以在 `$TMPDIR` 下快速搭任意多包项目，
覆盖重复 ID、类型冲突、断引用、环、移动目录等场景。

## 7. 与仓库内 `renderer/` 的关系

`renderer/` 是已有的零依赖 Canvas 2D 场景渲染基线（JS）。本工具产出的
`scene.main` / `scene.event` JSON 节点使用 `textureId` / `soundId` 引用资源 ID，
与 `renderer/src/scene.js` 的 `sprite(...)` 节点概念对应：
游戏加载器可先按本工具 manifest 把 `textureId` 解析到 `path` 字节（图片解码后）
再交给 `CanvasRenderer` 绘制。本次任务不改动 `renderer/`。

## 8. 需求对照

| 需求 | 落地位置 |
|---|---|
| ① 稳定 ID/类型/源文件/引用；基础包必在，可选包替换或新增 | `src/types.ts`、`src/project.ts`、`examples/game-assets/packages/*/manifest.json` |
| ② 有序启用列表→加载映射；同类型替换；重复 ID/缺资源/停用包引用/循环引用并归因到具体引用 | `src/resolve.ts`、`src/diagnostics.ts`、`test/resolve.test.ts`（用例 4–11） |
| ③ 两合法配置同名文件各取正确字节；移目录不改依赖方清单 | `src/build.ts`（ID 派生路径）、`test/resolve.test.ts`（同名字节、移动用例）、demo 第 3/7 节 |
| ④ 输出包目录+manifest；重复生成路径/次序一致；失败保全旧包 | `src/build.ts`、确定性与原子性测试、CLI `build/verify` |
| ⑤ 差异查询：新增/移除/换提供包/仍同内容 | `src/diff.ts`、`src/render.ts`、CLI `diff`、样例 e2e |
| ⑥ 基础贴图+语言贴图+引用贴图的场景样例；仅特定组合出现的引用错误 | `examples/game-assets/`（`base`/`lang-zh`/`lang-zh-legacy`/`base/assets/scenes/main.scene.json`）与 `profiles/combo-broken.json` |

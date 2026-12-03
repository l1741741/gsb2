# lightmap-checker · 离线光照图排布检查器

给关卡美术与技术美术用的**离线 lightmap UV 排布检查器**。输入已经切好面的平面图块 JSON
（局部二维轮廓 + 顶点对应 + 实际尺寸 + 角色材质原 UV），按「每米纹素数」把每个实例
排进指定尺寸/张数的光照图幅，导出**每个实例的图幅编号与每个顶点的新光照 UV**，
并生成可缩放、可定位的 Canvas 预览和可读的密度/输入检查报告。

- 零第三方依赖，Node.js ≥ 20（开发验证用 Node 22）。
- 不做光照烘焙器：只负责排布、UV 导出与检查。
- 原纹理坐标随数据保留、原样导出；角色材质继续读原来的 UV，互不影响。

## 快速开始

```sh
cd lightmap-checker

npm test                 # 运行 36 个单元/端到端测试（node --test）
npm run check            # 用 examples/sample-input.json 生成 out/ 下全部交付物
```

交付物在 `out/`：

| 文件 | 内容 |
| --- | --- |
| `preview.html` | **自包含交互预览**（结果数据已内嵌，双击即可用浏览器打开，无需服务器/网络） |
| `lightmap-uv.json` | 机器可读导出：图幅编号 + 每顶点新 UV + 原始 UV + 密度 |
| `lightmap-uv.csv` | 逐顶点扁平表（带 UTF-8 BOM，Excel/Numbers 可直接打开） |
| `report.md` | 中文检查报告：结论、图幅占用、密度超差定位、未排下原因、输入问题、逐顶点 UV |
| `pack-result.json` | 检查器完整结果（预览数据源） |

想通过本地服务器查看 `web/` 版查看器：

```sh
npm run serve            # 在 lightmap-checker 目录起 http://127.0.0.1:4181
# 打开 http://127.0.0.1:4181/web/ （会读取 ../out/pack-result.json）
# 或 npm run demo：先重新生成，再在 out/ 目录起服务，打开 http://127.0.0.1:4181/preview.html
```

命令行参数：

```sh
node src/cli.js --input examples/sample-input.json --out out
node src/cli.js --strict   # 存在输入错误 / 未排下实例 / 密度超差时退出码 2（可接 CI 把关）
```

预览操作：滚轮缩放（以光标为锚点）、拖拽平移、`+/-/0` 缩放/适配、方向键平移、
点击图块或右侧密度表行定位（自动切图幅并放大）、双击图块聚焦、`Esc` 取消选中；
工具栏可切换「轮廓/顶点」「间隔带」「像素格」。URL  hash 支持直达某块：
`preview.html#focus=inst-gate-entry`。

## 输入格式（lightmap-check-input/v1）

完整可运行样例见 [`examples/sample-input.json`](examples/sample-input.json)
（含斜边图块族、两件同源实例、密度超差小块、容量超限批次和两个错误样例）。

```json
{
  "format": "lightmap-check-input/v1",
  "config": {
    "texelsPerMeter": 64,
    "atlasWidth": 1024,
    "atlasHeight": 1024,
    "maxSheets": 2,
    "paddingTexels": 4,
    "integerAlign": true,
    "allowRotation": true,
    "densityTolerance": 0.05
  },
  "modules": [
    {
      "id": "bevel-wall-wide",
      "name": "宽斜边墙段 3.0×1.5m",
      "sizeMeters": { "width": 3.0, "height": 1.5 },
      "outline": [
        { "vertex": "v0", "p": [0.0, 0.0] },
        { "vertex": "v1", "p": [3.0, 0.0] },
        { "vertex": "v2", "p": [2.55, 1.5] },
        { "vertex": "v3", "p": [0.0, 1.5] }
      ],
      "vertices": [
        { "id": "v0", "uv": [0.0, 0.0] },
        { "id": "v1", "uv": [2.4, 0.0] },
        { "id": "v2", "uv": [2.04, 1.2] },
        { "id": "v3", "uv": [0.0, 1.2] }
      ]
    }
  ],
  "instances": [
    {
      "id": "inst-twin-south",
      "moduleId": "bevel-wall-wide",
      "label": "南墙·宽斜边墙段 A（同源实例 1）",
      "world": { "position": [0.0, 0.0, 0.0], "rotationDeg": 0 }
    },
    {
      "id": "inst-twin-north",
      "moduleId": "bevel-wall-wide",
      "label": "北墙·宽斜边墙段 B（同源实例 2，不同摆放位置）",
      "world": { "position": [0.0, 0.0, -8.4], "rotationDeg": 180 }
    }
  ]
}
```

字段约定：

- `modules[]`：**图块（模块）定义**，可被多个实例引用（重复摆放的同一个模块）。
  - `id`：模块唯一 id；`name`：可读名。
  - `sizeMeters.width/height`：该图块的**实际尺寸（米）**，是密度核算的分母。
  - `outline[]`：有序的局部二维轮廓点列（坐标单位米，支持斜边/八角等任意多边形）。
    每个节点用 `{ "vertex": "<顶点id>", "p": [x, y] }` 给出**轮廓节点 ↔ 网格顶点**
    的对应关系；也接受 `[x, y]` 简写（按序号对应 `vertices`）。
  - `vertices[]`：顶点表，`{ "id": "v0", "uv": [u, v] }`。`uv` 是**角色/材质使用的原始
    纹理坐标**，数值范围任意（可以超出 0–1、可以是平铺值），检查器只原样留档，绝不修改。
- `instances[]`：**摆放实例**。每个实例是一条独立烘焙单元，即使引用同一模块也会各自
  分配图幅位置与新 UV（两件同源实例可分别烘焙）。
  - `id`：实例唯一 id；`moduleId`：引用模块；`label`：显示名。
  - `world`：可选的摆放元数据（`position:[x,y,z]`、`rotationDeg`），仅写入报告/导出
    供追溯，不参与图集排样（光照 UV 基于图块局部平面）。

## 排布与检查规则

1. **密度→纹素尺寸**：内容盒目标尺寸 `round(sizeMeters.w/h × texelsPerMeter)`
   （`integerAlign:false` 时保留浮点）。轮廓到内容盒使用**同一个统一缩放系数 k**
   （x/y 共用），等比例的两块面不会被非等比拉长；声明尺寸与轮廓包围盒不一致时按
   contain 居中并给出 `size-mismatch` 警告，密度检查会体现偏差。
2. **间隔**：`paddingTexels` 是轮廓内容盒之间、内容盒与图幅边缘之间的**最小净距** P
   （样例 P=4）。预览中琥珀色虚线带是每个岛外扩 P 的间隔区，相邻岛的间隔带恰好相接。
3. **旋转**：排样允许 0°/90°（`allowRotation`），选择对当前货架最紧的方向；旋转是对
   全部轮廓顶点施加同一刚体变换（`(x,y)→(h−y,x)` 等，y 向下顺时针），顶点顺序与
   `vertexId` 对应关系不变，导出的 `packRotationDeg` 可追溯。180°/270° 变换在
   `src/geometry.js` 中同样实现并被测试覆盖。
4. **排样算法**：按最大边/面积降序的确定性**最佳适配货架排样**（best-fit shelf），
   跨货架找最紧位置；货架高度固定保证互不重叠。算法是检查/排布基线，不追求最优装箱；
   结果可复现（测试断言两次运行完全一致）。
5. **容量上限**：最多使用 `maxSheets` 张图幅；排不下的实例逐条进入 `unplaced`，
   原因码 `sheet-capacity`（张数容量用尽）或 `too-large-for-atlas`（任何方向都超出
   图幅可用区）。**不会缩放、压缩或丢弃任何图块**；已排下的图幅在预览中完整呈现。
6. **新 UV 约定**：图集像素坐标原点在左上、y 向下；导出的光照 UV 为常见左下原点：
   `u = x / atlasWidth`，`v = 1 − y / atlasHeight`。JSON 另附 `atlasPixel` 与
   `packRotationDeg`，对接烘焙器时可按自身约定换算。

### 密度检查

对每个实例从映射后的轮廓纹素跨度与声明实际尺寸计算实测纹素/米，与目标
`texelsPerMeter` 比较；任一轴向相对偏差超过 `densityTolerance`（默认 ±5%）即判
`fail`，报告给出原因与建议，预览密度表点击行可定位（红色描边 + 自动放大）。
整数对齐下小尺寸图块的取整漂移是最常见的超差来源——样例中的 `trim-bevel-micro`
（0.05 m → 3 纹素，实测 60 t/m，−6.25%）即用于演示该定位能力；处理方式：提高
`texelsPerMeter`、对该模块关闭整数对齐，或按美术规范放宽容差。

### 输入问题代码

| 代码 | 含义 |
| --- | --- |
| `zero-area` / `degenerate-bounds` | 轮廓面积为 0（共线/重复点）或某方向包围盒为 0 |
| `outline-too-few-points` | 有效轮廓节点少于 3 |
| `unresolved-vertex` | 轮廓节点引用的顶点 id 不在 `vertices` 表（对应关系不全） |
| `missing-uv` / `missing-vertex-id` / `duplicate-vertex-id` | 顶点表缺原始 UV / id 缺失或重复 |
| `missing-outline` / `bad-outline-point` / `missing-correspondence` | 轮廓缺失/坐标非法/未给顶点对应 |
| `invalid-size` | `sizeMeters` 缺失或非正数 |
| `unknown-module` / `module-invalid` | 实例引用不存在的模块，或所属模块有错误被阻断 |
| `duplicate-module-id` / `duplicate-instance-id` | id 重复 |
| `size-mismatch` | 声明尺寸与轮廓包围盒偏差 > 2%（警告） |
| `bad-config` / `config-not-integer` | 配置非法或非整数（警告后取整） |

错误级问题对应的模块/实例不参与排样，但会在报告第 7 节与预览侧栏逐条标明原因和建议；
其余合法实例照常产出完整结果。

## 目录结构

```
lightmap-checker/
├── package.json            # npm scripts：check / test / serve / demo
├── examples/
│   └── sample-input.json   # 演示数据（斜边族 + 同源双实例 + 超限 + 坏输入）
├── src/
│   ├── geometry.js         # 面积/包围盒/旋转对应/点在多边形/配色哈希（纯函数）
│   ├── schema.js           # 输入校验、归一化、问题收集、纹素岛与统一比例映射
│   ├── density.js          # 密度核算与超差判定
│   ├── packer.js           # 确定性最佳适配货架排样 + 图幅上限
│   ├── uv.js               # 旋转/平移 → 图集像素 → 新光照 UV（原 UV 原样携带）
│   ├── checker.js         # runCheck 主流程 + lightmap-uv 导出组装
│   ├── report.js          # Markdown 报告 + 逐顶点 CSV
│   ├── preview-html.js     # 自包含 preview.html 组装（内联 CSS/JS + 内嵌数据）
│   └── cli.js              # 命令行入口
├── web/
│   ├── index.html          # 服务器版查看器壳
│   ├── styles.css         # 预览样式
│   └── viewer.js           # Canvas 查看器（相机/网格/命中/交互/侧栏；纯函数可测）
├── test/                   # node --test：几何/校验/排样/导出/CLI/绘制契约，36 项
└── out/                    # 运行 npm run check 后生成的交付物（已随仓库提供一份样例结果）
```

## 接到真实管线

1. 从切面/导出流程生成符合上述 schema 的 JSON（轮廓坐标用米，顶点带原始 UV）。
2. 按项目光照规格设置 `config`（纹素密度、图幅、张数、间隔、容差）。
3. 运行检查，先看 `report.md` 与 `preview.html`：处理错误输入、密度超差与未排下项
   （调参或拆分批次后重跑）。
4. 烘焙器消费 `lightmap-uv.json` / `.csv` 中每个实例的 `sheetNumber` 与
   `vertices[].lightmapUv`；`originalUv` 仅作留档，角色材质仍用其原有 UV 通道。

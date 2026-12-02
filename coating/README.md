# 铸件涂装面积估算器（coating-viewer）

一个**完全离线、零第三方依赖**的本地三角面网格查看与涂装面积估算工具。
针对小型铸件上的镂空、倒角、仅顶点接触的分体等情况：面积统计来自**模型表面的面选区拓扑**，
与观看角度无关，不会像屏幕圈选那样随视角变化。

- 纯原生 JavaScript（ESM）+ Canvas 2D，无 CDN、无构建框架、无网络请求。
- 核心几何/拓扑/选区引擎同时被浏览器与 Node 测试复用。
- Node 20+（开发与验证用）；现代浏览器（Chrome/Edge/Safari/Firefox）即可使用。

## 快速开始

```sh
cd coating

npm test          # 24 个 node:test 测试（含 134 项样例自检断言、DOM 接线冒烟）
npm run verify    # 复算全部已知面积/边界与换视角不变性，生成 VERIFICATION.md
npm run samples   # 由源码生成 samples/*.castmesh.json
npm run build     # 打包单文件离线页面 dist/coating-viewer.html（可双击 file:// 打开）
npm run serve     # 起静态服务器 http://localhost:4175/ （开发方式）
```

两种使用方式：

1. **直接打开单文件**：先 `npm run build`，然后用浏览器打开 `dist/coating-viewer.html`。
   全部样例与代码已内联，`file://` 下也能运行，不需要服务器。
2. **本地服务器**：`npm run serve` 后访问 <http://localhost:4175/>（ESM 源码方式）。

> 仓库自带的 `samples/*.castmesh.json` 是 `npm run samples` 的产物，也可以直接用
> “打开本地网格”载入；`VERIFICATION.md` 是最近一次 `npm run verify` 的证据报告。

## 使用流程

1. 左侧选择内置样例，或点“打开本地网格”载入 `.castmesh.json / .obj / .stl`
   （STL 不带单位，用左下角单位选择器指定 mm/cm/m/in；也可把文件拖进窗口）。
2. 鼠标操作：**左键拖动旋转**、**右键或 Shift+拖动平移**、**滚轮缩放**；
   点击表面三角面即选定起始面。
3. 选择工具：
   - **起始面扩展**：从点击面沿共享边泛洪，结果替换当前选区；
   - **加选扩展 / 减选扩展**：泛洪结果并入选区 / 从选区扣除；
   - **单脸点选**：逐面切换选中。
   - 快捷修饰：点击时按住 **Shift = 加选**，**Alt = 减选**；`R` 重置视角，`C` 清除。
4. 右栏调整停止规则：折角阈值（相邻面法向夹角，0° 仅共面、180° 全连通；
   预设 0/30/60/180°）、是否在**分组边界**、**标注边界**、**非流形边**停止；
   可切换网格线/拓扑标记/标注/选区边界显示。
5. 右栏实时显示：选区面积（模型单位² + m²）、边界长度（模型单位 + m）、
   选中三角面数、**原始面反查**（最近点选面的原始多边形编号/分组/标签，
   以及整个选区对应的去重原始面清单）。
6. 导出：
   - **导出标红预览 PNG**：把当前视角、红色选区与边界标记导出为图片；
   - **导出选区 .sel.json**：包含面清单、规则、相机、统计，并**内嵌完整网格描述符**，
     以后点“导入选区重开”（或直接拖入）即可恢复红色选区与视角；
     若只载入了同指纹网格，也可导入纯面清单（指纹不符会明确报错）。

## 输入格式

### 原生格式 `cast-coating-mesh/1`（推荐，带单位与标注）

```json
{
  "format": "cast-coating-mesh/1",
  "name": "示例铸件",
  "units": "mm",
  "description": "可选说明",
  "positions": [0, 0, 0, 10, 0, 0, 10, 10, 0],
  "indices": [0, 1, 2],
  "sourceFaces": [0],
  "faceLabels": ["top"],
  "transform": { "scale": [1, 0.5, 2], "rotationEulerDeg": [0, 0, 0], "translation": [0, 0, 0] },
  "groups": [{ "id": "top", "name": "顶面", "faces": [0, 1] }],
  "annotationEdges": [[0, 1]]
}
```

- `units` 支持 `mm / cm / m / in`（也接受“毫米/厘米/米/英寸”等别名）。
- 坐标始终以声明单位存储；`transform`（含**非均匀 scale**）在计算面积/边长/折角前
  作用于顶点，因此统计的是实例在真实世界单位下的表面。
- `groups[].faces` 是三角面序号；OBJ 的四边形会扇形三角化，两个三角共享同一
  `sourceFaces` 原始多边形编号，用于反查。
- `annotationEdges` 是作为停止线的网格边（顶点索引对，必须是真实网格边）。
- 多实例：可改用 `geometry` + `instances: [{ id, transform, groups? }]`，
  多个节点共享同一几何但各自有变换与拓扑。

### OBJ / STL

- **OBJ**：解析 `v/f`（支持 1/2/3 分量引用、负索引、多边形扇形三角化）、
  `g/o` 分组、注释中的单位声明（如 `# units: mm` 或 `# 单位：厘米`）；
  `vn/vt/mtl` 等忽略，几何以 `v/f` 为准。重合顶点按极小容差焊接。
- **STL**：ASCII 与二进制（按 84+50×N 长度自洽嗅探）都支持；STL 顶点互不共享，
  加载时按包围盒百万分之一容差焊接以重建边邻接。STL 本身无单位，由界面选择器指定。

## 算法要点（对应任务要求）

- **连通性只认共享边**：边按规范顶点对 `(min,max)` 建键，边→关联面表驱动泛洪。
  两个部件即使共用同一个顶点索引（样例 3），只要没有共享边，边图上就不连通，
  扩展绝不会串件。
- **边分类与标记**：关联面数 1 = 网格边界边（橙）；2 = 流形内部边；
  `≥3` = **非流形边**（品红粗线 + 面板清单，可点击聚焦）。
  另外对每个顶点的“面星”做并查集：通过共享边连接后仍有多个分量的顶点，
  判定为**仅顶点接触**（品红圈标记）。
- **绕向一致化**：泛洪前沿流形边传播三角形绕向，使共享边两侧方向相反，
  保证相邻面法向夹角可信；定向后重建边拓扑（面槽映射始终与当前索引一致）。
- **停止规则**（泛洪逐边判定）：
  - 折角：`angleBetweenDeg(相邻面世界法向) > maxAngleDeg` 即停
    （45° 倒角在阈值 40/44° 停、46/60° 过，见样例 2 场景）；
  - 分组：两面 `faceGroup` 不同即停；
  - 标注：边键属于 `annotationEdges` 即停；
  - 非流形：`stopAtNonManifold`（默认开）时不跨 ≥3 面边。
- **统计**：面积 = 变换后三角形叉积模长一半之和；选区边界 = 遍历选中面的边并计数，
  恰有 1 个选中关联面的边求和（外轮廓、孔洞环、选区切口都计入）。
  同时给出声明单位与 SI（m² / m）。
- **视角无关验证**：自检对每个场景从 32 方位角 × 8 俯仰角共 256 个候选视角，
  用与界面相同的相机投影 + Möller–Trumbore 拾取，对“射线首先命中种子面”的
  视角执行完整管线，断言统计签名全部相同且等于解析值。

## 样例与已知值（摘要，完整表见 `VERIFICATION.md`）

| 样例 | 关键解析值 | 验证场景 |
| --- | --- | --- |
| `hole-casting` 100×60×30 带 30×20 通孔 | 顶面框架 5400 mm² / 边界 420；标注分区 100×20 = 2000 / 240；整体 23400 / 0 | 共面、标注停止、分组停止、89°/91° 折角、全连通 |
| `chamfer-edge` 80×50×24 单条 45° 倒角 c=6 | 顶面 3700/248；顶+倒角+侧面 5024.264… / 300.971…（=284+12√2）；总 14028.264…（=13604+300√2） | 40/44° 停、46/60° 过、分组、全选 |
| `vertex-touch` 10³ 立方体与 8×6×12 长方体仅共一个角点 | A=600、B=432，互不可达；拓扑报告 1 个顶点接触、0 非流形边 | 双向种子、单脸 |
| `scale-instance` 同一 10mm 立方体的标准实例与 (1,0.5,2) 实例 | 缩放实例 +Z 面 10×5=50、周长 30；整体 700；标准 600；合计 1300 | 非均匀缩放实际单位 |
| `nonmanifold-edge` 三叶片共享一条 40mm 边 | 非流形边 1 条（3 面）；叶片 1 = 800/120；三片全选 2165.685… / 228.284… | 默认在 NM 边停 / 允许跨越 |

## 目录结构

```
coating/
├── index.html                 # 三栏工作台页面（样式内联）
├── package.json               # test / verify / samples / build / serve
├── VERIFICATION.md            # npm run verify 生成的证据报告
├── samples/                   # 自生成样例 JSON（generate-samples.mjs 产物）
├── src/
│   ├── core/                  # 纯逻辑，无 DOM，Node 与浏览器共用
│   │   ├── math.js units.js topology.js model.js
│   │   ├── selection.js camera.js picking.js
│   │   ├── loaders.js serialize.js samples.js selfcheck.js
│   └── web/
│       ├── renderer2d.js      # Canvas 2D 投影/着色/边标记
│       └── app.js             # UI 控制器与文件 IO
├── tools/
│   ├── generate-samples.mjs   # 生成 samples/*.json
│   ├── verify.mjs             # 自检 + 磁盘样例复算 + VERIFICATION.md
│   └── build-standalone.mjs   # 零依赖打包 dist/coating-viewer.html
└── tests/                     # node:test（拓扑/选区/加载/相机/单位/自检/DOM 冒烟）
```

原有 `../renderer/` Canvas 2D 场景基线保持不动，其 `npm test` 仍可独立通过。

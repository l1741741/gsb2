# Point Slice Viewer

给修复师用的**本地**彩色扫描点平面切片查看与导出工具。它不把点云网格化，
而是在一个可移动、可调厚度的切片板内看点的平面分布、深度与重叠情况。

- 纯 JavaScript ESM，**零第三方依赖、零网络请求**，同一套代码跑在 Node 和浏览器里。
- Node.js 20+；浏览器为任意支持 Canvas 2D 的现代浏览器。

## 需求对应

| 需求 | 实现位置 |
| --- | --- |
| 1. 导入带位置和颜色的本地点数据，任意移动切片平面及厚度 | `src/importers.js`（CSV / ASCII PLY）、`src/slicer.js` 的 `planeOrigin/planeNormal/planeOffset/thickness`、浏览器面板 |
| 2. 显示平面坐标和深度，重叠处可在「最近点 / 数量积累」间切换 | 每个命中点带 `u/v/depth`；`buildSliceGrid(..., { mode })`，demo 单选切换 |
| 3. 换输入排列后图和报告一致；边界纳入可复核 | 规范化排序 `canonicalize`、FNV-1a 内容哈希（不含源行号与文件名）、三种 `boundaryRule` 并写入报告 |
| 4. 从输出位置反查命中源点；无数据区域不被画成黑点 | `cellAtPixel/cellAtPlanePoint` + `hitRows`；渲染只画非空单元，空单元保持背景色，PPM 同样如此 |
| 5. 自生成斜层点集验证移动平面、厚度变化、重复样本 | `src/synthetic.js` + `scripts/verify.js`（8 项检查） |

## 快速开始

```sh
npm test       # 30 个单元/集成测试
npm run verify # 自生成斜层数据上的 8 项端到端检查
npm run demo   # 静态服务器，打开 http://localhost:4174/demo/
```

浏览器里可以：选择本地 CSV/PLY（或点「载入自生成斜层样例」）、调整法向/原点/
偏移/厚度/单元尺寸/边界规则、切换最近点与数量积累、点击任意单元反查源点、
导出报告 JSON、位图 PPM 和命中 CSV。所有处理都在本机完成，文件不会离开浏览器。

## 命令行

```sh
node scripts/cli.js scan.csv \
  --out slice-output \
  --normal 0.2,0.1,1 --origin 0,0,2 --offset 0.5 \
  --thickness 2 --cell-size 1 \
  --mode accumulate --boundary half-open \
  --pixels-per-cell 4
```

输出两个文件：`<name>.report.json`（含平面参数、边界规则、深度范围、每个单元的
点集与内容哈希）和 `<name>.ppm`（P6 位图，背景色填充，无数据区不会发黑）。

### 输入格式

- CSV：首行表头含 `x,y,z`，颜色列用 `r,g,b` 或 `red,green,blue`；颜色支持
  0..255 或 0..1，缺色时填中性灰。
- PLY：仅支持 ASCII 头（`format ascii 1.0`）；二进制 PLY 会被明确拒绝并提示转换。

## 关键语义（可复核）

### 切片板与边界规则

点到平面的**有符号距离** `d = (p − origin) · normal`（法向自动归一化，正法向一侧为正）。
切片板为 `[−t/2, +t/2]`，三种边界规则：

- `closed`（默认）：`−t/2 ≤ d ≤ t/2`，两个面都纳入；
- `half-open`：`−t/2 ≤ d < t/2`，只纳入下面；
- `open`：`−t/2 < d < t/2`，两个面都排除。

闭/半开面带有 `1e-9` 的固定容差，仅用于吸收斜面上点的浮点噪声（约 1e-16 量级），
开面不享受容差。所用规则与容差都写进报告，结论可复核。

### 排列不变性

导入后先按 `(x,y,z,r,g,b, 原始行号)` 做规范化排序，再分配规范 id（cid）。
报告哈希的载荷只含几何与颜色，不含原始行号和文件名：同一份数据无论怎样重排、
改名，图像逐字节相同、哈希相同（有测试和 `npm run verify` 证明）。

### 两种重叠显示

- **最近点 nearest**：单元颜色取 `|depth|` 最小的点；深度相同按 cid 决胜，结果确定。
- **数量积累 accumulate**：颜色取单元内均值，透明度按计数从 0.35 单调升到 1.0，
  重复扫描样本会让计数增加。报告同时给出 `depthMin/depthMax`。

### 栅格与反查

每个单元是半开区间 `[origin + k·cellSize, origin + (k+1)·cellSize)`（`floor` 分箱）。
渲染时先整体填背景色，再只对非空单元上色——因此无数据区域永远是背景色，
不可能出现黑点。点击图像时，像素 → 单元 → `hitRows` 返回该单元全部命中点的
**原始文件行号**、坐标、颜色、平面坐标与深度，可直接回到源数据核对。

## 目录结构

```
slicer/
  src/
    math.js        向量/平面框架（右手正交系，z 法向时 u=x、v=y）
    slicer.js      规范化、切片选择、边界规则、分箱栅格
    importers.js   CSV 与 ASCII PLY 导入
    render2d.js    Canvas 2D 渲染与像素/平面坐标反查
    report.js      报告、内容哈希、命中表、PPM 导出
    synthetic.js   确定性斜层点集（含精确重复点与层外噪声）
  demo/            浏览器查看器（index.html + main.js）
  scripts/cli.js   命令行导出
  scripts/verify.js 端到端自验证
  tests/           node:test 测试（30 个）
```

# 壁画分幅打印与校核工具（print-tiler）

把一张大型壁画 PNG 拆成多页可打印画面，打印、修剪、粘贴后定位线不错位。
**零第三方依赖、完全本地运行**，图像不离开本机。与仓库内 `renderer/` 一样采用
ESM + `node --test`，Node 20+ 即可运行。

## 它解决什么问题

策展打印的核心约束是「粘起来之后定位线不能错位」。本工具围绕这一点设计：

1. **实物坐标优先**：所有分幅计算都在毫米空间完成，像素只在最后一步按
   统一比例反查，绝不按像素凑页。
2. **取整误差不累积**：每页边界都由「绝对物理坐标 × 唯一比例」独立取整，
   不存在「上一页结果再加一步」的逐页累加。
3. **重叠量全幅一致**：固定网格步长 = 页跨 − 重叠。末页在同一网格上自然截短
   成短边页，因此**每一条缝（含末道缝）的重叠都恰好等于声明值**。
4. **标记零侵入**：修剪线、对位十字、页号、比例尺全部画在内容框外的标记带里；
   工具逐像素校验内容框与源图采样完全一致。

## 目录结构

```
print-tiler/
├── cli.js                 命令行入口（tile / sample）
├── src/
│   ├── geometry.js        毫米分幅网格、统一比例、像素裁剪
│   ├── layout.js          成品尺寸/纸张/可打印区/重叠 → 完整版面
│   ├── raster.js          零依赖 RGBA 栅格与绘制原语
│   ├── font.js            内置 5×7 点阵字体（不依赖系统字体）
│   ├── pages.js           无标记页 / 带标记页渲染 + 墨迹越界校核
│   ├── reassemble.js      数字回拼、重叠配对校核、对位差异
│   ├── png.js             PNG 编解码核心（同步 + 异步入口）
│   ├── node-io.js         Node 适配（zlib、文件读写）
│   ├── browser-io.js      浏览器适配（CompressionStream，本地上传）
│   ├── synthetic.js       带刻度、不整除的合成测试壁画
│   ├── manifest.js        物理尺寸清单（JSON + 文本）
│   └── paper.js           A4/A3/Letter/Legal 纸张预设
├── web/
│   ├── index.html         浏览器界面
│   └── app.js             界面逻辑（复用同一套 src 核心）
└── tests/                 node --test 测试（41 项）
```

## 命令行用法

```sh
# 1) 快速体验：生成一张不整除的带刻度合成图并跑完整流程
node cli.js sample --out output/

# 2) 对真实 PNG 分幅
node cli.js tile mural.png \
  --mural-size 800,500 \      # 成品尺寸 mm（也可只给 --mural-width 或 --mural-height）
  --paper A4 \                # A4 | A3 | LETTER | LEGAL
  --orientation portrait \    # portrait | landscape，同一参数可直接对比
  --printable 200,287 \       # 覆盖打印机实际可打印区 mm
  --overlap 20 \              # 相邻页重叠 mm
  --mark-band 8 \             # 内容框外留给标记的带宽 mm
  --mark-dpi 300 \            # 带标记打印页的渲染 DPI
  --shift-mm 2,1 \            # 对位差异演示注入的物理位移
  --out output/
```

### 输出产物

| 文件 | 用途 |
| --- | --- |
| `pages/plain/P*.png` | 无标记页面，源分辨率，用于数字回拼，重叠区可字节配对 |
| `pages/marked/P*.png` | 实际打印页，含修剪线、对位十字、接缝编号、页号、30mm 比例尺 |
| `reassembly.png` | 无标记数字回拼图，应与原图逐像素一致 |
| `diff-aligned.png` | 零位移对位差异，预检基线，**正常应为全白** |
| `diff-shifted-2x1mm.png` | 注入 2mm/1mm 位移后的差异，展示粘歪了会是什么样 |
| `manifest.json` / `manifest.txt` | 物理尺寸清单：每页壁画坐标、内容框、像素裁剪、接缝、短边标记 |

## 浏览器用法

```sh
npm run demo    # 等价于 python3 -m http.server，从本目录启动
# 打开 http://localhost:4174/web/
```

在页面里选 PNG、调参数、即时预览，再逐页或批量下载。所有处理在浏览器内用
Canvas 无关的自有栅格 + `CompressionStream` 完成，不发起任何网络请求。

## 关键设计与校核点

### 宽高比：只等比收缩，绝不拉伸

- 只给一个成品尺寸时，另一维按图像宽高比推导。
- 两个尺寸都给但比例不符时，取较小比例等比收缩并留白，`manifest.fitMode`
  会标明 `fit-width` / `fit-height`；比例匹配时为 `exact`，原样采用请求尺寸。
- 容差取「一个源像素」的相对量级，真正的比例不符（远超 1px）仍会被检测到。

### 短边页与重叠配对

- 网格步长固定，末页在同一网格上截短，`manifest` 中以 `shortEdge.x/y` 标注。
- `verifyOverlapPairs` 逐接缝、逐像素比较两页渲染缓冲在重叠区的实际颜色；
  通过条件是 **0 个不一致像素**。

### 标记不挡内容

- 所有标记位于内容框外的标记带；角线从框外起笔，文字/十字朝纸边排布。
- `countInkInsideContentBox` 把带标记页内容框的每个像素与源图采样比对，
  CLI 在写出前强制校验，越界即报错中断。

### 打印前预检三件套

1. 数字回拼图（无标记）；
2. 对位差异图（零位移基线 + 位移演示）；
3. 物理尺寸清单（mm 与像素并列，含接缝位置和短边页）。

## 测试

```sh
npm test      # 或 node --test
```

覆盖：分幅网格与固定步长、接缝重叠恒等、统一比例与覆盖完整性、宽高比保持、
横竖纸张、重叠字节配对、标记零侵入（内容框洁净）、硬边距洁净、点阵字体方向、
回拼差异、PNG 同步/异步往返、边界情况（零重叠、单页、自定义可打印区、非法参数）。

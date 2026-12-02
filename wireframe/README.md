# 零件线框矢量工具（Wireframe Vector Tool）

从三角面网格生成**可编辑矢量线框示意**的本地浏览器小工具：实线表示可见边，虚线表示被外壳挡住的部分。零第三方依赖、零构建，核心几何引擎同时被浏览器与 Node 测试共用。

## 运行

```sh
cd wireframe
npm test          # Node 自检 + node:test 套件（11 组断言）
npm run selftest  # 命令行打印自检报告
npm run demo      # 启动静态服务器 http://localhost:4187
```

然后浏览器打开 <http://localhost:4187/>。

> 也可以在仓库根目录运行 `npm test`（同时跑本工具与 `renderer/` 基线测试）和 `npm run demo`（从根目录以 4187 端口服务 `wireframe/`）。
>
> 不建议直接双击 `index.html`（`file://` 下 ES Module 会被浏览器 CORS 策略拦截）；用上面的静态服务器即可，Python 3 自带 `http.server`。

## 功能与题面要求对应

1. **本地网格与相机方向**：支持加载本地 `.obj`（含多边形面扇形三角化、负索引）与 `.stl`（ASCII / 二进制），支持拖拽或选择文件；正交投影，方位角/俯仰角/缩放滑块、六个标准视角预设、画布拖拽旋转、滚轮缩放、自动旋转预览。
2. **三类边区分**：
   - `silhouette-outline` 可见轮廓（网格边界，或相邻面相对视锥跨正反侧的硬边）；
   - `crease-hard-edges` 折边（二面角 ≥ 角度阈值，默认 28°，可调）；
   - `mesh-triangulation` 面内三角分割线（共面/浅二面角边，默认隐藏，可开关并调阈值）。
   每个类别有独立颜色/线宽，Canvas 预览与 SVG 导出使用同一份分段数据和样式。
3. **边的部分遮挡按段拆分**：`src/visibility.js` 对每条边求其投影线段与每个投影三角形的参数区间（半平面裁剪），边深度与三角形深度在区间内关于参数线性，深度差过零处显式求根；所有区间端点与交叉根组成断点，逐段中点判定遮挡。**不使用整条边的平均深度**。空间网格宽相保证性能。
4. **遮挡边开关与 SVG 一致性**：可显示/隐藏遮挡虚线及各图层；导出的 SVG 按 `occluded-hidden / mesh-triangulation / crease-hard-edges / silhouette-outline` 四个命名分组输出 `<line>`（带 `data-edge`、`data-kind`、`data-hidden`），可直接在 Illustrator/Inkscape/Figma 中编辑；坐标全部有限并四舍五入到 0.001，投影退化（边平行视线）的边跳过，不产生 NaN/Infinity 或无效坐标。点击线条可选中整条边并手动隐藏（导出同步），可一键恢复。
5. **自带检查模型与自检**：
   - **阶梯块** `createSteppedBlock()`：三级台阶沿 Z 挤出的闭合流形（16 顶点 / 28 三角 / 42 边），耳切端面 + 条带侧壁，含 18 条共面分割线与 24 条 90° 折边；斜视角下凹入角的硬边出现显著的可见/遮挡分段（局部遮挡）。
   - **带孔件** `createHoledPlate()`：带圆孔的矩形板（160 / 320 / 480），前后孔口环边、孔壁分面、环面径向与剖分共面边；斜视角下后孔缘部分透过孔可见、部分被前环面挡住。
   - 页面底部「自检」面板与 `npm test` 运行同一套 `src/selftest.js` 断言：拓扑/绕序、共面分类、两个模型的局部遮挡、同视角两次计算与 SVG 逐字节一致、SVG 行数与预览分段一致且坐标合法、正视退化计数（阶梯 8 / 带孔 80）、图层开关、OBJ/STL 解析，以及两个合成用例精确验证拆分点（平直墙 t=0.25/0.75 的 V-H-V；倾斜面深度交叉根 t=0.375）。

## 目录

```
wireframe/
  index.html              工具界面
  styles.css
  src/
    math.js               向量与正交相机基元
    mesh.js               焊接/边拓扑/朝向一致化/二面角分类、OBJ/STL 解析、两个自带模型
    visibility.js         精确区间裁剪 + 深度求根 + 逐段遮挡分析（核心）
    drawing.js            编译逻辑矢量分段、样式、SVG 序列化
    canvas.js             Canvas 2D 预览与命中测试
    selftest.js           11 组共享自检断言
    app.js                UI 状态与交互
  tests/
    wireframe.test.js     node:test 入口
    selftest-report.mjs   命令行报告
```

## 技术说明

- 纯 ES Module、零依赖；要求 Node ≥ 20（测试在 Node 22 验证），浏览器需支持 ES Module / Canvas 2D / DOMParser（现代浏览器均可）。
- 坐标空间：引擎先在相机坐标（模型单位）完成遮挡计算，再统一映射到 1200×800 逻辑坐标系；Canvas 按 `contain` 映射并乘 devicePixelRatio，SVG `viewBox="0 0 1200 800"`，因此两者坐标、线宽、虚线参数完全同源。
